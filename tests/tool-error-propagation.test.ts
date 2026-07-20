import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ChatRequest, ChatResponse, Engine } from "../src/engines/types.ts";
import { AgentRunner } from "../src/kernel/agent.ts";
import type { EventPayload, KernelEvent } from "../src/kernel/events.ts";
import { replayDeterministically } from "../src/kernel/replay.ts";
import { RunSession } from "../src/kernel/run.ts";
import { readTraceFile, semanticEvent } from "../src/kernel/trace.ts";
import { defineTool, ToolExecutionError } from "../src/tools/types.ts";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function toolError(events: readonly KernelEvent[]): KernelEvent<EventPayload<"tool.error">> {
  const event = events.find((candidate) => candidate.type === "tool.error");
  if (event === undefined) throw new Error("Expected a tool.error event");
  return event as KernelEvent<EventPayload<"tool.error">>;
}

describe("tool error propagation", () => {
  test("returns validation codes and repair hints to the model without invoking the tool", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-validation-error-");
    const workspace = await temporaryDirectory("gapmeter-validation-workspace-");
    let liveToolCalls = 0;
    const tool = defineTool({
      name: "inspect",
      description: "Inspect one path.",
      sideEffect: "none",
      inputSchema: z.object({ path: z.string() }).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "not reached" };
      },
    });
    let continuation: ChatRequest | undefined;
    let engineCalls = 0;
    const engine: Engine = {
      id: "validation-error-script",
      model: "validation-error-script-1",
      async chat(request): Promise<ChatResponse> {
        engineCalls += 1;
        if (engineCalls === 1) {
          return {
            toolCalls: [{ name: "inspect", argsJson: "{", callId: "invalid-1" }],
            usage: { inputTokens: 2, outputTokens: 1 },
            stopReason: "tool_use",
            raw: { turn: 1 },
          };
        }
        continuation = structuredClone(request);
        return {
          text: "Arguments repaired.",
          usage: { inputTokens: 3, outputTokens: 2 },
          stopReason: "end_turn",
          raw: { turn: 2 },
        };
      },
    };
    const session = await RunSession.create({
      dataDirectory,
      instruction: "Inspect a path.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });

    const result = await new AgentRunner({
      session,
      engine,
      tools: [tool],
      workspace,
      system: "Repair invalid arguments before retrying.",
      instruction: "Inspect a path.",
      maxTurns: 2,
    }).run();
    expect(result).toMatchObject({ status: "completed", turns: 2 });
    expect(liveToolCalls).toBe(0);
    expect(toolError(await readTraceFile(session.writer.path)).payload).toMatchObject({
      code: "INVALID_ARGUMENT_JSON",
      hint: "Return one valid JSON object matching the offered schema.",
    });
    expect(continuation?.messages.at(-1)?.content).toEqual([
      {
        type: "tool_result",
        callId: "invalid-1",
        content: expect.stringContaining(
          "Error [INVALID_ARGUMENT_JSON]: Invalid JSON arguments for inspect:",
        ),
        isError: true,
      },
    ]);
    expect(JSON.stringify(continuation?.messages.at(-1)?.content)).toContain(
      "Hint: Return one valid JSON object matching the offered schema.",
    );
  });

  test("records code, hint, and captured output and preserves them through resume and replay", async () => {
    const sourceData = await temporaryDirectory("gapmeter-tool-error-source-");
    const targetData = await temporaryDirectory("gapmeter-tool-error-replay-");
    const workspace = await temporaryDirectory("gapmeter-tool-error-workspace-");
    const capturedOutput = `exit_code: 2\nstderr:\n${"failure detail ".repeat(180)}`;
    const expectedResult = [
      "Error [COMMAND_FAILED]: command failed",
      `Output:\n${capturedOutput}`,
      "Hint: Inspect the captured output and repair the command.",
    ].join("\n");
    let liveToolCalls = 0;
    const failingTool = defineTool({
      name: "fail_command",
      description: "Fail with deterministic diagnostic details.",
      sideEffect: "none",
      inputSchema: z.object({}).strict(),
      execute: async () => {
        liveToolCalls += 1;
        throw new ToolExecutionError("command failed", {
          failureClass: "semantic",
          code: "COMMAND_FAILED",
          hint: "Inspect the captured output and repair the command.",
          output: capturedOutput,
        });
      },
    });
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    const engine: Engine = {
      id: "tool-error-script",
      model: "tool-error-script-1",
      async chat(request): Promise<ChatResponse> {
        engineCalls += 1;
        requests.push(structuredClone(request));
        if (engineCalls === 1) {
          return {
            toolCalls: [{ name: "fail_command", argsJson: "{}", callId: "failure-1" }],
            usage: { inputTokens: 3, outputTokens: 2 },
            stopReason: "tool_use",
            raw: { turn: 1 },
          };
        }
        return {
          text: "Recovered from the diagnostic.",
          usage: { inputTokens: 5, outputTokens: 3 },
          stopReason: "end_turn",
          raw: { turn: 2 },
        };
      },
    };
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Run the failing command, then recover.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });
    let crashInjected = false;
    session.bus.subscribe("budget.tick", () => {
      if (crashInjected) return;
      crashInjected = true;
      throw new Error("simulated crash after the tool-error turn");
    });

    await expect(new AgentRunner({
      session,
      engine,
      tools: [failingTool],
      workspace,
      system: "Use diagnostics to recover.",
      instruction: "Run the failing command, then recover.",
      maxTurns: 3,
    }).run()).rejects.toThrow("simulated crash after the tool-error turn");
    expect(engineCalls).toBe(1);
    expect(liveToolCalls).toBe(1);

    const recordedError = toolError(await readTraceFile(session.writer.path));
    expect(recordedError.payload).toMatchObject({
      code: "COMMAND_FAILED",
      hint: "Inspect the captured output and repair the command.",
      message: "command failed",
    });
    const storedOutput = recordedError.payload.output;
    if (storedOutput === undefined || typeof storedOutput === "string") {
      throw new Error("Expected captured output to be stored as a blob");
    }
    expect(await session.blobs.getText(storedOutput)).toBe(capturedOutput);

    const resumed = await RunSession.resume(session.writer.path);
    const resumedRun = await new AgentRunner({
      session: resumed,
      engine,
      tools: [failingTool],
      workspace: resumed.workspace,
      system: "Use diagnostics to recover.",
      instruction: "Run the failing command, then recover.",
      maxTurns: 3,
    }).run();
    expect(resumedRun).toMatchObject({ status: "completed", turns: 2 });
    expect(requests[1]?.messages.at(-1)?.content).toEqual([
      { type: "tool_result", callId: "failure-1", content: expectedResult, isError: true },
    ]);

    const sourceEvents = await readTraceFile(session.writer.path);
    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: targetData,
      tools: [failingTool],
    });
    expect(replay.run).toMatchObject({ status: "completed", turns: 2 });
    expect(engineCalls).toBe(2);
    expect(liveToolCalls).toBe(1);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(sourceEvents.map(semanticEvent));
  });

  test("resumes and replays legacy tool errors without optional diagnostic fields", async () => {
    const sourceData = await temporaryDirectory("gapmeter-legacy-tool-error-source-");
    const targetData = await temporaryDirectory("gapmeter-legacy-tool-error-replay-");
    const workspace = await temporaryDirectory("gapmeter-legacy-tool-error-workspace-");
    let liveToolCalls = 0;
    const failingTool = defineTool({
      name: "legacy_failure",
      description: "Produce a failure that will be downgraded to the legacy trace shape.",
      sideEffect: "none",
      inputSchema: z.object({}).strict(),
      execute: async () => {
        liveToolCalls += 1;
        throw new ToolExecutionError("legacy failure", {
          failureClass: "semantic",
          code: "NEW_CODE",
          hint: "A new hint that old traces did not retain.",
          output: "new captured output",
        });
      },
    });
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    const engine: Engine = {
      id: "legacy-error-script",
      model: "legacy-error-script-1",
      async chat(request): Promise<ChatResponse> {
        engineCalls += 1;
        requests.push(structuredClone(request));
        if (engineCalls === 1) {
          return {
            toolCalls: [{ name: "legacy_failure", argsJson: "{}", callId: "legacy-1" }],
            usage: { inputTokens: 2, outputTokens: 1 },
            stopReason: "tool_use",
            raw: { turn: 1 },
          };
        }
        return {
          text: "Handled the legacy failure.",
          usage: { inputTokens: 3, outputTokens: 2 },
          stopReason: "end_turn",
          raw: { turn: 2 },
        };
      },
    };
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Exercise a legacy error trace.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });
    session.bus.subscribe("budget.tick", () => {
      throw new Error("simulated legacy crash boundary");
    });

    await expect(new AgentRunner({
      session,
      engine,
      tools: [failingTool],
      workspace,
      system: "Continue after the failure.",
      instruction: "Exercise a legacy error trace.",
      maxTurns: 3,
    }).run()).rejects.toThrow("simulated legacy crash boundary");

    const lines = (await readFile(session.writer.path, "utf8")).trimEnd().split("\n");
    const legacyLines = lines.map((line) => {
      const event = JSON.parse(line) as { type?: unknown; payload?: Record<string, unknown> };
      if (event.type === "tool.error" && event.payload !== undefined) {
        delete event.payload.code;
        delete event.payload.hint;
        delete event.payload.output;
      }
      return JSON.stringify(event);
    });
    await writeFile(session.writer.path, `${legacyLines.join("\n")}\n`, "utf8");
    expect(toolError(await readTraceFile(session.writer.path)).payload).toEqual({
      callId: "legacy-1",
      ok: false,
      failureClass: "semantic",
      message: "legacy failure",
      retriable: false,
      attempt: 1,
    });

    const resumed = await RunSession.resume(session.writer.path);
    const resumedRun = await new AgentRunner({
      session: resumed,
      engine,
      tools: [failingTool],
      workspace: resumed.workspace,
      system: "Continue after the failure.",
      instruction: "Exercise a legacy error trace.",
      maxTurns: 3,
    }).run();
    expect(resumedRun).toMatchObject({ status: "completed", turns: 2 });
    expect(requests[1]?.messages.at(-1)?.content).toEqual([
      { type: "tool_result", callId: "legacy-1", content: "legacy failure", isError: true },
    ]);

    const sourceEvents = await readTraceFile(session.writer.path);
    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: targetData,
      tools: [failingTool],
    });
    expect(replay.run).toMatchObject({ status: "completed", turns: 2 });
    expect(engineCalls).toBe(2);
    expect(liveToolCalls).toBe(1);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(sourceEvents.map(semanticEvent));
  });
});
