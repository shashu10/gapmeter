import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ChatRequest, ChatResponse, Engine } from "../src/engines/types.ts";
import { AgentRunner } from "../src/kernel/agent.ts";
import { GitCheckpointManager } from "../src/kernel/checkpoint.ts";
import { replayDeterministically } from "../src/kernel/replay.ts";
import { RunSession } from "../src/kernel/run.ts";
import { readTraceFile, semanticEvent } from "../src/kernel/trace.ts";
import { defineTool } from "../src/tools/types.ts";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function git(workspace: string, args: string[]): Promise<string> {
  const process = Bun.spawn(["git", ...args], {
    cwd: workspace,
    env: {
      ...Bun.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trim();
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

class ScriptedEngine implements Engine {
  readonly id = "scripted";
  readonly model = "scripted-1";
  calls = 0;

  async chat(_request: ChatRequest): Promise<ChatResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        toolCalls: [
          { name: "read_file", argsJson: '{"path":"note.txt"}', callId: "call-1" },
          { name: "read_file", argsJson: '{"path":"note.txt"}', callId: "call-2" },
        ],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { scriptedTurn: 1 },
      };
    }
    return {
      text: "The note says hello.",
      usage: { inputTokens: 20, outputTokens: 6, cacheReadTokens: 5 },
      stopReason: "end_turn",
      raw: { scriptedTurn: 2 },
    };
  }
}

describe("agent loop deterministic replay", () => {
  test("re-runs orchestration with recorded responses and zero live engine/tool calls", async () => {
    const sourceData = await temporaryDirectory("gapmeter-agent-source-");
    const targetData = await temporaryDirectory("gapmeter-agent-target-");
    const workspace = await temporaryDirectory("gapmeter-agent-workspace-");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "note.txt"), "hello\n", "utf8");

    let liveToolCalls = 0;
    const readTool = defineTool({
      name: "read_file",
      description: "Read a small UTF-8 file.",
      sideEffect: "none",
      inputSchema: z.object({ path: z.string() }).strict(),
      execute: async (input, context) => {
        liveToolCalls += 1;
        return { output: await readFile(join(context.workspace, input.path), "utf8") };
      },
    });
    const engine = new ScriptedEngine();
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Read note.txt and report its content.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });
    const runner = new AgentRunner({
      session,
      engine,
      tools: [readTool],
      workspace,
      system: "Use the offered tool, then answer concisely.",
      instruction: "Read note.txt and report its content.",
      params: { maxTokens: 128 },
      maxTurns: 3,
    });

    const sourceResult = await runner.run();
    expect(sourceResult).toMatchObject({ status: "completed", turns: 2, text: "The note says hello." });
    expect(engine.calls).toBe(2);
    expect(liveToolCalls).toBe(2);

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: targetData,
      tools: [readTool],
    });
    expect(replay.run).toMatchObject({ status: "completed", turns: 2, text: "The note says hello." });
    expect(engine.calls).toBe(2);
    expect(liveToolCalls).toBe(2);

    const sourceEvents = await readTraceFile(session.writer.path);
    const replayEvents = await readTraceFile(replay.tracePath);
    expect(replayEvents.map(semanticEvent)).toEqual(sourceEvents.map(semanticEvent));
  });

  test("replays recorded model failures without invoking the failing engine", async () => {
    const sourceData = await temporaryDirectory("gapmeter-error-source-");
    const targetData = await temporaryDirectory("gapmeter-error-target-");
    const workspace = await temporaryDirectory("gapmeter-error-workspace-");
    let liveCalls = 0;
    const failingEngine: Engine = {
      id: "failing",
      model: "failing-1",
      async chat() {
        liveCalls += 1;
        throw new Error("recorded provider failure");
      },
    };
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Fail predictably.",
      engine: failingEngine.id,
      model: failingEngine.model,
      workspace,
    });
    const sourceRun = await new AgentRunner({
      session,
      engine: failingEngine,
      tools: [],
      workspace,
      system: "Test failures.",
      instruction: "Fail predictably.",
      maxTurns: 1,
    }).run();
    expect(sourceRun.status).toBe("failed");
    expect(liveCalls).toBe(1);

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: targetData,
      tools: [],
    });
    expect(replay.run.status).toBe("failed");
    expect(liveCalls).toBe(1);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(
      (await readTraceFile(session.writer.path)).map(semanticEvent),
    );
  });

  test("replays checkpointed workspace tools without touching Git or the workspace", async () => {
    const sourceData = await temporaryDirectory("gapmeter-checkpoint-source-");
    const targetData = await temporaryDirectory("gapmeter-checkpoint-target-");
    const workspace = await temporaryDirectory("gapmeter-checkpoint-workspace-");
    await git(workspace, ["init", "-b", "main"]);
    await writeFile(join(workspace, "initial.txt"), "initial\n", "utf8");
    await git(workspace, ["add", "initial.txt"]);
    await git(workspace, ["commit", "-m", "initial"]);

    let liveToolCalls = 0;
    const writeTool = defineTool({
      name: "write_file",
      description: "Write one file.",
      sideEffect: "workspace",
      inputSchema: z.object({ path: z.string(), content: z.string() }).strict(),
      execute: async (input, context) => {
        liveToolCalls += 1;
        await writeFile(join(context.workspace, input.path), input.content, "utf8");
        return { output: "written", metadata: { durationMs: 2 } };
      },
    });
    const engine: Engine = {
      id: "checkpoint-script",
      model: "checkpoint-script-1",
      calls: 0,
      async chat() {
        this.calls = (this.calls as number) + 1;
        return this.calls === 1
          ? {
              toolCalls: [
                { name: "write_file", argsJson: '{"path":"answer.txt","content":"done\\n"}', callId: "write-1" },
                { name: "write_file", argsJson: '{"path":"answer.txt","content":"done\\n"}', callId: "write-2" },
              ],
              usage: { inputTokens: 4, outputTokens: 2 },
              stopReason: "tool_use",
              raw: { turn: 1 },
            }
          : {
              text: "Done.",
              usage: { inputTokens: 6, outputTokens: 2 },
              stopReason: "end_turn",
              raw: { turn: 2 },
            };
      },
    } as Engine & { calls: number };
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Write answer.txt.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });
    const checkpointManager = new GitCheckpointManager({ workspace, runId: session.id, dataDirectory: sourceData });
    const sourceRun = await new AgentRunner({
      session,
      engine,
      tools: [writeTool],
      workspace,
      system: "Use the write tool.",
      instruction: "Write answer.txt.",
      checkpointManager,
      maxTurns: 2,
    }).run();
    expect(sourceRun.status).toBe("completed");
    expect(liveToolCalls).toBe(1);
    expect(await readFile(join(workspace, "answer.txt"), "utf8")).toBe("done\n");

    const sourceEvents = await readTraceFile(session.writer.path);
    expect(sourceEvents.filter((event) => event.type === "run.checkpoint")).toHaveLength(4);
    expect(sourceEvents.filter((event) => event.type === "tool.recovery")).toHaveLength(1);
    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: targetData,
      tools: [writeTool],
    });
    expect(replay.run.status).toBe("completed");
    expect(liveToolCalls).toBe(1);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(sourceEvents.map(semanticEvent));
  });

  test("records and replays an in-flight model cancellation as aborted", async () => {
    const sourceData = await temporaryDirectory("gapmeter-abort-source-");
    const targetData = await temporaryDirectory("gapmeter-abort-target-");
    const workspace = await temporaryDirectory("gapmeter-abort-workspace-");
    const controller = new AbortController();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let liveCalls = 0;
    const engine: Engine = {
      id: "abort-script",
      model: "abort-script-1",
      async chat(_request, signal) {
        liveCalls += 1;
        markStarted();
        return new Promise<ChatResponse>((_resolve, reject) => {
          const abort = () => reject(signal?.reason ?? new Error("Model request aborted"));
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        });
      },
    };
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Wait for cancellation.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });
    const running = new AgentRunner({
      session,
      engine,
      tools: [],
      workspace,
      system: "Wait.",
      instruction: "Wait for cancellation.",
      signal: controller.signal,
      maxTurns: 1,
    }).run();
    await started;
    controller.abort(new Error("operator requested stop"));

    const sourceRun = await running;
    expect(sourceRun.status).toBe("aborted");
    expect(liveCalls).toBe(1);
    const sourceEvents = await readTraceFile(session.writer.path);
    expect(sourceEvents.find((event) => event.type === "model.error")?.payload).toMatchObject({
      message: "operator requested stop",
      aborted: true,
    });

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: targetData,
      tools: [],
    });
    expect(replay.run.status).toBe("aborted");
    expect(liveCalls).toBe(1);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(sourceEvents.map(semanticEvent));
  });

  test("replays a signal that was already aborted before turn one", async () => {
    const sourceData = await temporaryDirectory("gapmeter-pre-abort-source-");
    const targetData = await temporaryDirectory("gapmeter-pre-abort-target-");
    const workspace = await temporaryDirectory("gapmeter-pre-abort-workspace-");
    const controller = new AbortController();
    controller.abort(new Error("already stopped"));
    let liveCalls = 0;
    const engine: Engine = {
      id: "pre-abort-script",
      model: "pre-abort-script-1",
      async chat() {
        liveCalls += 1;
        throw new Error("must not be called");
      },
    };
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Do not start.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });
    const sourceRun = await new AgentRunner({
      session,
      engine,
      tools: [],
      workspace,
      system: "Stop.",
      instruction: "Do not start.",
      signal: controller.signal,
    }).run();
    expect(sourceRun).toMatchObject({ status: "aborted", turns: 0 });
    expect(liveCalls).toBe(0);

    const sourceEvents = await readTraceFile(session.writer.path);
    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: targetData,
      tools: [],
    });
    expect(replay.run).toMatchObject({ status: "aborted", turns: 0 });
    expect(liveCalls).toBe(0);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(sourceEvents.map(semanticEvent));
  });

  test("replays a signal observed at the boundary after a tool turn", async () => {
    const sourceData = await temporaryDirectory("gapmeter-boundary-abort-source-");
    const targetData = await temporaryDirectory("gapmeter-boundary-abort-target-");
    const workspace = await temporaryDirectory("gapmeter-boundary-abort-workspace-");
    const controller = new AbortController();
    let liveToolCalls = 0;
    const stoppingTool = defineTool({
      name: "stop_run",
      description: "Request a stop.",
      sideEffect: "none",
      inputSchema: z.object({}).strict(),
      execute: async () => {
        liveToolCalls += 1;
        controller.abort(new Error("stop after this turn"));
        return { output: "stop requested", metadata: { durationMs: 1 } };
      },
    });
    let liveEngineCalls = 0;
    const engine: Engine = {
      id: "boundary-abort-script",
      model: "boundary-abort-script-1",
      async chat() {
        liveEngineCalls += 1;
        return {
          toolCalls: [{ name: "stop_run", argsJson: "{}", callId: "stop-1" }],
          usage: { inputTokens: 2, outputTokens: 1 },
          stopReason: "tool_use",
          raw: { turn: 1 },
        };
      },
    };
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Stop after one tool turn.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });
    const sourceRun = await new AgentRunner({
      session,
      engine,
      tools: [stoppingTool],
      workspace,
      system: "Use the tool once.",
      instruction: "Stop after one tool turn.",
      signal: controller.signal,
      maxTurns: 3,
    }).run();
    expect(sourceRun).toMatchObject({ status: "aborted", turns: 1 });
    expect(liveEngineCalls).toBe(1);
    expect(liveToolCalls).toBe(1);

    const sourceEvents = await readTraceFile(session.writer.path);
    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: targetData,
      tools: [stoppingTool],
    });
    expect(replay.run).toMatchObject({ status: "aborted", turns: 1 });
    expect(liveEngineCalls).toBe(1);
    expect(liveToolCalls).toBe(1);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(sourceEvents.map(semanticEvent));
  });

  test("preserves cumulative cost across a safe resume boundary", async () => {
    const sourceData = await temporaryDirectory("gapmeter-budget-resume-source-");
    const targetData = await temporaryDirectory("gapmeter-budget-resume-replay-");
    const workspace = await temporaryDirectory("gapmeter-budget-resume-workspace-");
    let liveToolCalls = 0;
    const inspectTool = defineTool({
      name: "inspect",
      description: "Return one deterministic observation.",
      sideEffect: "none",
      inputSchema: z.object({}).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "observation", metadata: { durationMs: 1 } };
      },
    });
    let liveEngineCalls = 0;
    const engine: Engine = {
      id: "budget-resume-script",
      model: "budget-resume-script-1",
      async chat() {
        liveEngineCalls += 1;
        if (liveEngineCalls === 1) {
          return {
            toolCalls: [{ name: "inspect", argsJson: "{}", callId: "inspect-1" }],
            usage: { inputTokens: 4, outputTokens: 2 },
            stopReason: "tool_use",
            raw: { turn: 1 },
          };
        }
        return {
          text: "This answer crosses the cumulative cap.",
          usage: { inputTokens: 5, outputTokens: 3 },
          stopReason: "end_turn",
          raw: { turn: 2 },
        };
      },
    };
    const responseCost = (response: ChatResponse) => ({
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      usd: 0.5,
    });
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Inspect once, then answer.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });
    let crashInjected = false;
    session.bus.subscribe("budget.tick", () => {
      if (crashInjected) return;
      crashInjected = true;
      throw new Error("simulated crash after durable budget accounting");
    });

    await expect(new AgentRunner({
      session,
      engine,
      tools: [inspectTool],
      workspace,
      system: "Inspect, then answer.",
      instruction: "Inspect once, then answer.",
      maxTurns: 3,
      maxUsd: 0.75,
      costForResponse: responseCost,
    }).run()).rejects.toThrow("simulated crash after durable budget accounting");
    expect(liveEngineCalls).toBe(1);
    expect(liveToolCalls).toBe(1);
    const crashedEvents = await readTraceFile(session.writer.path);
    expect(crashedEvents.at(-1)?.type).toBe("budget.tick");
    expect(crashedEvents.at(-1)?.payload).toMatchObject({ turnUsd: 0.5, runUsd: 0.5, capUsd: 0.75 });

    const resumed = await RunSession.resume(session.writer.path);
    const resumedRun = await new AgentRunner({
      session: resumed,
      engine,
      tools: [inspectTool],
      workspace: resumed.workspace,
      system: "Inspect, then answer.",
      instruction: "Inspect once, then answer.",
      maxTurns: 3,
      maxUsd: 0.75,
      costForResponse: responseCost,
    }).run();
    expect(resumedRun).toMatchObject({ status: "aborted", turns: 2 });
    expect(liveEngineCalls).toBe(2);
    expect(liveToolCalls).toBe(1);

    const sourceEvents = await readTraceFile(session.writer.path);
    const budgetTicks = sourceEvents.filter((event) => event.type === "budget.tick");
    expect(budgetTicks.map((event) => event.payload)).toEqual([
      { turnUsd: 0.5, runUsd: 0.5, capUsd: 0.75, byTool: {} },
      { turnUsd: 0.5, runUsd: 1, capUsd: 0.75, byTool: {} },
    ]);
    expect(sourceEvents.find((event) => event.type === "budget.exceeded")?.payload).toEqual({
      kind: "run_usd",
      limit: 0.75,
      observed: 1,
    });
    expect(sourceEvents.at(-1)?.payload).toEqual({
      status: "aborted",
      reason: "Run cost $1.000000 exceeded the $0.75 cap",
    });

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: targetData,
      tools: [inspectTool],
    });
    expect(replay.run).toMatchObject({ status: "aborted", turns: 2 });
    expect(liveEngineCalls).toBe(2);
    expect(liveToolCalls).toBe(1);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(sourceEvents.map(semanticEvent));
  });

  test("restores a safe checkpoint, rebuilds conversation state, and replays the resume boundary", async () => {
    const sourceData = await temporaryDirectory("gapmeter-resume-source-");
    const targetData = await temporaryDirectory("gapmeter-resume-replay-");
    const workspace = await temporaryDirectory("gapmeter-resume-workspace-");
    const resumedWorkspace = join(await temporaryDirectory("gapmeter-resume-parent-"), "restored");
    await git(workspace, ["init", "-b", "main"]);
    await writeFile(join(workspace, "initial.txt"), "initial\n", "utf8");
    await git(workspace, ["add", "initial.txt"]);
    await git(workspace, ["commit", "-m", "initial"]);

    let liveToolCalls = 0;
    const writeTool = defineTool({
      name: "write_file",
      description: "Write one file.",
      sideEffect: "workspace",
      inputSchema: z.object({ path: z.string(), content: z.string() }).strict(),
      execute: async (input, context) => {
        liveToolCalls += 1;
        await writeFile(join(context.workspace, input.path), input.content, "utf8");
        return { output: "written", metadata: { durationMs: 3 } };
      },
    });
    let engineCalls = 0;
    let resumedMessages: ChatRequest["messages"] | undefined;
    const engine: Engine = {
      id: "resume-script",
      model: "resume-script-1",
      async chat(request) {
        engineCalls += 1;
        if (engineCalls === 1) {
          return {
            toolCalls: [{ name: "write_file", argsJson: '{"path":"answer.txt","content":"persisted\\n"}', callId: "write-1" }],
            usage: { inputTokens: 4, outputTokens: 2 },
            stopReason: "tool_use",
            raw: { turn: 1 },
          };
        }
        resumedMessages = structuredClone(request.messages);
        return {
          text: "Resumed successfully.",
          usage: { inputTokens: 7, outputTokens: 3 },
          stopReason: "end_turn",
          raw: { turn: 2 },
        };
      },
    };
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Write and report.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });
    const firstManager = new GitCheckpointManager({ workspace, runId: session.id, dataDirectory: sourceData });
    let checkpoints = 0;
    session.bus.subscribe("run.checkpoint", () => {
      checkpoints += 1;
      if (checkpoints === 3) throw new Error("simulated process crash");
    });

    await expect(new AgentRunner({
      session,
      engine,
      tools: [writeTool],
      workspace,
      system: "Use the tool, then report.",
      instruction: "Write and report.",
      checkpointManager: firstManager,
      maxTurns: 3,
    }).run()).rejects.toThrow("simulated process crash");
    expect(engineCalls).toBe(1);
    expect(liveToolCalls).toBe(1);

    const resumed = await RunSession.resume(session.writer.path, { restoreToNewWorktree: resumedWorkspace });
    expect(resumed.workspace).toBe(resumedWorkspace);
    expect(await readFile(join(resumedWorkspace, "answer.txt"), "utf8")).toBe("persisted\n");
    const resumedManager = new GitCheckpointManager({
      workspace: resumedWorkspace,
      runId: resumed.id,
      dataDirectory: sourceData,
    });
    const resumedRun = await new AgentRunner({
      session: resumed,
      engine,
      tools: [writeTool],
      workspace: resumed.workspace,
      system: "Use the tool, then report.",
      instruction: "Write and report.",
      checkpointManager: resumedManager,
      maxTurns: 3,
    }).run();
    expect(resumedRun).toMatchObject({ status: "completed", turns: 2, text: "Resumed successfully." });
    expect(engineCalls).toBe(2);
    expect(liveToolCalls).toBe(1);
    expect(resumedMessages).toHaveLength(3);
    expect(resumedMessages?.[2]?.content).toEqual([
      { type: "tool_result", callId: "write-1", content: "written" },
    ]);

    const sourceEvents = await readTraceFile(session.writer.path);
    expect(sourceEvents.some((event) => event.type === "run.resume")).toBe(true);
    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: targetData,
      tools: [writeTool],
    });
    expect(replay.run).toMatchObject({ status: "completed", turns: 2 });
    expect(engineCalls).toBe(2);
    expect(liveToolCalls).toBe(1);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(sourceEvents.map(semanticEvent));
  });

  test("finishes a terminal turn after a crash between its checkpoint and run.end", async () => {
    const sourceData = await temporaryDirectory("gapmeter-terminal-resume-source-");
    const targetData = await temporaryDirectory("gapmeter-terminal-resume-replay-");
    const workspace = await temporaryDirectory("gapmeter-terminal-resume-workspace-");
    const resumedWorkspace = join(await temporaryDirectory("gapmeter-terminal-resume-parent-"), "restored");
    await git(workspace, ["init", "-b", "main"]);
    await writeFile(join(workspace, "initial.txt"), "initial\n", "utf8");
    await git(workspace, ["add", "initial.txt"]);
    await git(workspace, ["commit", "-m", "initial"]);

    let liveCalls = 0;
    const engine: Engine = {
      id: "terminal-resume-script",
      model: "terminal-resume-script-1",
      async chat() {
        liveCalls += 1;
        return {
          text: "Already complete.",
          usage: { inputTokens: 2, outputTokens: 2 },
          stopReason: "end_turn",
          raw: { complete: true },
        };
      },
    };
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Complete once.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });
    const manager = new GitCheckpointManager({ workspace, runId: session.id, dataDirectory: sourceData });
    session.bus.subscribe("run.checkpoint", () => {
      throw new Error("crash before run.end");
    });
    await expect(new AgentRunner({
      session,
      engine,
      tools: [],
      workspace,
      system: "Complete.",
      instruction: "Complete once.",
      checkpointManager: manager,
      maxTurns: 2,
    }).run()).rejects.toThrow("crash before run.end");
    expect(liveCalls).toBe(1);

    const resumed = await RunSession.resume(session.writer.path, { restoreToNewWorktree: resumedWorkspace });
    const result = await new AgentRunner({
      session: resumed,
      engine,
      tools: [],
      workspace: resumed.workspace,
      system: "Complete.",
      instruction: "Complete once.",
      maxTurns: 2,
    }).run();
    expect(result).toMatchObject({ status: "completed", turns: 1, text: "Already complete." });
    expect(liveCalls).toBe(1);

    const sourceEvents = await readTraceFile(session.writer.path);
    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: targetData,
      tools: [],
    });
    expect(replay.run).toMatchObject({ status: "completed", turns: 1, text: "Already complete." });
    expect(liveCalls).toBe(1);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(sourceEvents.map(semanticEvent));
  });
});
