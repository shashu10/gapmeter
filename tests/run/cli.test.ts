import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createProgram } from "../../src/cli.ts";
import {
  LocalRunConfigurationError,
  type LocalRunOptions,
  type LocalRunSummary,
} from "../../src/run/index.ts";

function summary(overrides: Partial<LocalRunSummary> = {}): LocalRunSummary {
  return {
    runId: "01KTEST0000000000000000000",
    status: "completed",
    turns: 2,
    text: "Done",
    engine: "test-engine",
    model: "test-model",
    workspace: "/tmp/workspace",
    workspaceInitialized: true,
    dataDirectory: "/tmp/data",
    tracePath: "/tmp/data/traces/run.jsonl",
    toolCalls: 1,
    inputTokens: 10,
    outputTokens: 4,
    cacheReadTokens: 0,
    costUsd: 0.00002,
    ...overrides,
  };
}

describe("run CLI adapter", () => {
  test("maps Commander usage errors to process exit 2", async () => {
    const cliPath = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, cliPath, "run", "Build Snake"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(exitCode).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("required option");
  });

  test("maps command arguments and prints a human result", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let exitCode = -1;
    let received: LocalRunOptions | undefined;
    const program = createProgram({
      executeRun: async (options) => {
        received = options;
        return summary();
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
      "run",
      "Build",
      "a",
      "Snake",
      "game",
      "--workspace",
      "./snake-game",
      "--init",
      "--engine",
      "test-engine",
      "--max-turns",
      "7",
      "--max-tokens",
      "900",
      "--max-usd",
      "0.5",
      "--allow-network",
      "--system-prompt-fragment",
      "./prompts/terminal-bench.md",
      "--system-prompt-fragment",
      "./prompts/no-git.md",
    ]);

    expect(received).toMatchObject({
      instruction: "Build a Snake game",
      workspace: "./snake-game",
      initializeWorkspace: true,
      engineId: "test-engine",
      maxTurns: 7,
      maxTokens: 900,
      maxUsd: 0.5,
      allowNetwork: true,
      systemPromptFragmentPaths: [
        "./prompts/terminal-bench.md",
        "./prompts/no-git.md",
      ],
    });
    expect(exitCode).toBe(0);
    expect(stdout.join("")).toBe("Done\n");
    expect(stderr.join("")).toContain("completed · 2 turns · 1 tool calls");
    expect(stderr.join("")).toContain("trace /tmp/data/traces/run.jsonl");
  });

  test("emits one JSON object and maps an enforced limit to exit 3", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let exitCode = -1;
    const limited = summary({
      status: "aborted",
      reason: "Run cost cap reached",
      text: undefined,
    });
    const program = createProgram({
      executeRun: async () => limited,
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      setExitCode: (code) => {
        exitCode = code;
      },
    });

    await program.parseAsync([
      "bun",
      "gapmeter",
      "run",
      "Build Snake",
      "--workspace",
      "/tmp/snake",
      "--json",
    ]);

    expect(exitCode).toBe(3);
    expect(JSON.parse(stdout.join(""))).toEqual(limited);
    expect(stderr).toEqual([]);
  });

  test("maps preflight errors to exit 2 without throwing from Commander", async () => {
    const stderr: string[] = [];
    let exitCode = -1;
    const program = createProgram({
      executeRun: async () => {
        throw new LocalRunConfigurationError("Run data directory must be outside the workspace");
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
      "run",
      "Build Snake",
      "--workspace",
      "/tmp/snake",
    ]);

    expect(exitCode).toBe(2);
    expect(stderr.join("")).toContain("Run data directory must be outside the workspace");
  });
});
