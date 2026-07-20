import { afterEach, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createProgram, type ReplayOptions, type ReplaySummary } from "../../src/cli.ts";
import type { ChatRequest, ChatResponse, Engine } from "../../src/engines/types.ts";
import { AgentRunner } from "../../src/kernel/agent.ts";
import { RunSession } from "../../src/kernel/run.ts";
import { readTraceFile, semanticEvent } from "../../src/kernel/trace.ts";
import { toolRegistry } from "../../src/tools/registry.ts";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "gapmeter-replay-cli-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function summary(overrides: Partial<ReplaySummary> = {}): ReplaySummary {
  return {
    runId: "01KREPLAY00000000000000000",
    sourceRunId: "01KSOURCE00000000000000000",
    status: "completed",
    turns: 2,
    text: "Done",
    mode: "deterministic_replay",
    sourceTracePath: "/tmp/source/traces/source.jsonl",
    sourceDataDirectory: "/tmp/source",
    dataDirectory: "/tmp/replay",
    tracePath: "/tmp/replay/traces/replay.jsonl",
    engine: "recorded-engine",
    model: "recorded-model",
    workspace: "/tmp/workspace",
    eventsReplayed: 14,
    toolCalls: 1,
    inputTokens: 12,
    outputTokens: 5,
    cacheReadTokens: 0,
    recordedCostUsd: 0.000022,
    liveProviderCalls: 0,
    liveToolCalls: 0,
    verified: true,
    ...overrides,
  };
}

class ScriptedEngine implements Engine {
  readonly id = "provider-must-not-run-during-replay";
  readonly model = "recorded-model";
  calls = 0;

  async chat(_request: ChatRequest): Promise<ChatResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        toolCalls: [{
          name: "write_file",
          argsJson: JSON.stringify({ path: "must-not-exist.txt", content: "live tool ran\n" }),
          callId: "write-sentinel",
        }],
        usage: { inputTokens: 7, outputTokens: 3 },
        stopReason: "tool_use",
        raw: { fixtureTurn: 1 },
      };
    }
    if (this.calls === 2) {
      return {
        text: "Recorded task complete.",
        usage: { inputTokens: 5, outputTokens: 2 },
        stopReason: "end_turn",
        raw: { fixtureTurn: 2 },
      };
    }
    throw new Error("The source engine received an unexpected request");
  }
}

class FailingEngine implements Engine {
  readonly id = "failing-provider-must-not-run-during-replay";
  readonly model = "recorded-failing-model";
  calls = 0;

  async chat(_request: ChatRequest): Promise<ChatResponse> {
    this.calls += 1;
    throw new Error("Recorded provider failure");
  }
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("replay CLI adapter", () => {
  test("maps explicit source and data paths and emits one JSON summary", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let exitCode = -1;
    let received: ReplayOptions | undefined;
    const expected = summary();
    const program = createProgram({
      executeReplay: async (options) => {
        received = options;
        return expected;
      },
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      setExitCode: (code) => {
        exitCode = code;
      },
    });

    await program.parseAsync([
      "bun",
      "gapmeter",
      "replay",
      "./source-data/traces/source.jsonl",
      "--source-data-dir",
      "./source-data",
      "--data-dir",
      "./replay-data",
      "--json",
    ]);

    expect(received).toEqual({
      sourceTracePath: resolve("./source-data/traces/source.jsonl"),
      sourceDataDirectory: resolve("./source-data"),
      targetDataDirectory: resolve("./replay-data"),
    });
    expect(JSON.parse(stdout.join(""))).toEqual(expected);
    expect(stderr).toEqual([]);
    expect(exitCode).toBe(0);
  });

  test("prints a replay-specific human summary and preserves terminal exit semantics", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let exitCode = -1;
    const program = createProgram({
      executeReplay: async () => summary({
        status: "aborted",
        reason: "Run cost cap reached",
        text: undefined,
      }),
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      setExitCode: (code) => {
        exitCode = code;
      },
    });

    await program.parseAsync([
      "bun",
      "gapmeter",
      "replay",
      "/tmp/source.jsonl",
      "--data-dir",
      "/tmp/replay",
    ]);

    expect(stdout).toEqual([]);
    expect(stderr.join("")).toContain("replay verified · aborted · 2 turns · 1 recorded tool calls");
    expect(stderr.join("")).toContain("$0.000022 recorded");
    expect(stderr.join("")).toContain("0 live provider calls · 0 live tool calls");
    expect(stderr.join("")).toContain("Run cost cap reached");
    expect(exitCode).toBe(3);
  });

  test("maps replay failures to exit 1", async () => {
    const stderr: string[] = [];
    let exitCode = -1;
    const program = createProgram({
      executeReplay: async () => {
        throw new Error("source trace is empty");
      },
      stdout: () => undefined,
      stderr: (text) => stderr.push(text),
      setExitCode: (code) => {
        exitCode = code;
      },
    });

    await program.parseAsync([
      "bun",
      "gapmeter",
      "replay",
      "/tmp/missing.jsonl",
      "--data-dir",
      "/tmp/replay",
    ]);

    expect(stderr.join("")).toBe("gapmeter: source trace is empty\n");
    expect(exitCode).toBe(1);
  });

  test("replays a tool trace without calling a provider or touching the workspace", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    const sourceData = join(root, "source-data");
    const replayData = join(root, "replay-data");
    const sentinel = join(workspace, "must-not-exist.txt");
    await mkdir(workspace);

    let sourceToolCalls = 0;
    const sourceTools = toolRegistry.definitions().map((definition) => ({
      ...definition,
      execute: async () => {
        if (definition.name !== "write_file") throw new Error(`Unexpected source tool: ${definition.name}`);
        sourceToolCalls += 1;
        return { output: "Recorded write result", metadata: { durationMs: 1 } };
      },
    }));
    const engine = new ScriptedEngine();
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Exercise one recorded write.",
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: { command: "run", fixture: true },
    });
    const sourceResult = await new AgentRunner({
      session,
      engine,
      tools: sourceTools,
      workspace,
      system: "Fixture system prompt",
      instruction: "Exercise one recorded write.",
      params: { maxTokens: 64 },
      maxTurns: 3,
    }).run();
    expect(sourceResult.status).toBe("completed");
    expect(engine.calls).toBe(2);
    expect(sourceToolCalls).toBe(1);
    expect(await pathExists(sentinel)).toBe(false);

    const retainedTraceFiles = await readdir(join(sourceData, "traces"));
    const overlappingErrors: string[] = [];
    let overlappingExitCode = -1;
    const overlappingProgram = createProgram({
      stdout: () => undefined,
      stderr: (text) => overlappingErrors.push(text),
      setExitCode: (code) => {
        overlappingExitCode = code;
      },
    });
    await overlappingProgram.parseAsync([
      "bun",
      "gapmeter",
      "replay",
      session.writer.path,
      "--data-dir",
      sourceData,
      "--json",
    ]);
    expect(overlappingExitCode).toBe(1);
    expect(overlappingErrors.join("")).toContain("outside the retained source data directory");
    expect(await readdir(join(sourceData, "traces"))).toEqual(retainedTraceFiles);

    const stdout: string[] = [];
    const stderr: string[] = [];
    let exitCode = -1;
    const program = createProgram({
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    await program.parseAsync([
      "bun",
      "gapmeter",
      "replay",
      session.writer.path,
      "--data-dir",
      replayData,
      "--json",
    ]);

    expect(exitCode).toBe(0);
    expect(stderr).toEqual([]);
    const replay = JSON.parse(stdout.join("")) as ReplaySummary;
    expect(replay).toMatchObject({
      sourceRunId: session.id,
      status: "completed",
      turns: 2,
      text: "Recorded task complete.",
      mode: "deterministic_replay",
      sourceTracePath: session.writer.path,
      sourceDataDirectory: sourceData,
      dataDirectory: replayData,
      engine: engine.id,
      model: engine.model,
      workspace,
      toolCalls: 1,
      inputTokens: 12,
      outputTokens: 5,
      liveProviderCalls: 0,
      liveToolCalls: 0,
      verified: true,
    });
    expect(replay.tracePath).not.toBe(session.writer.path);
    expect(engine.calls).toBe(2);
    expect(sourceToolCalls).toBe(1);
    expect(await pathExists(sentinel)).toBe(false);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(
      (await readTraceFile(session.writer.path)).map(semanticEvent),
    );

    const detachedDirectory = join(root, "detached-trace");
    const detachedTrace = join(detachedDirectory, "source.jsonl");
    await mkdir(detachedDirectory);
    await copyFile(session.writer.path, detachedTrace);
    const detachedStdout: string[] = [];
    let detachedExitCode = -1;
    const detachedProgram = createProgram({
      stdout: (text) => detachedStdout.push(text),
      stderr: () => undefined,
      setExitCode: (code) => {
        detachedExitCode = code;
      },
    });
    await detachedProgram.parseAsync([
      "bun",
      "gapmeter",
      "replay",
      detachedTrace,
      "--source-data-dir",
      sourceData,
      "--data-dir",
      join(root, "detached-replay-data"),
      "--json",
    ]);
    const detachedReplay = JSON.parse(detachedStdout.join("")) as ReplaySummary;
    expect(detachedExitCode).toBe(0);
    expect(detachedReplay.sourceTracePath).toBe(detachedTrace);
    expect(detachedReplay.sourceDataDirectory).toBe(sourceData);
    expect(detachedReplay.verified).toBe(true);
    expect(engine.calls).toBe(2);
    expect(sourceToolCalls).toBe(1);
    expect(await pathExists(sentinel)).toBe(false);
  });

  test("verifies a recorded failed run, preserves failed status, and returns exit 1", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    const sourceData = join(root, "failed-source-data");
    const replayData = join(root, "failed-replay-data");
    await mkdir(workspace);

    const engine = new FailingEngine();
    const session = await RunSession.create({
      dataDirectory: sourceData,
      instruction: "Record a provider failure.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });
    const sourceResult = await new AgentRunner({
      session,
      engine,
      tools: toolRegistry.definitions(),
      workspace,
      system: "Fixture system prompt",
      instruction: "Record a provider failure.",
      maxTurns: 1,
    }).run();
    expect(sourceResult).toMatchObject({ status: "failed", turns: 1 });
    expect(engine.calls).toBe(1);

    const stdout: string[] = [];
    const stderr: string[] = [];
    let exitCode = -1;
    const program = createProgram({
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    await program.parseAsync([
      "bun",
      "gapmeter",
      "replay",
      session.writer.path,
      "--data-dir",
      replayData,
      "--json",
    ]);

    const replay = JSON.parse(stdout.join("")) as ReplaySummary;
    expect(replay).toMatchObject({
      status: "failed",
      turns: 1,
      reason: "Recorded provider failure",
      verified: true,
      liveProviderCalls: 0,
      liveToolCalls: 0,
    });
    expect(stderr).toEqual([]);
    expect(exitCode).toBe(1);
    expect(engine.calls).toBe(1);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(
      (await readTraceFile(session.writer.path)).map(semanticEvent),
    );
  });
});
