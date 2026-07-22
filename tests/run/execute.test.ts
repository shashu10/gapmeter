import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type {
  ChatRequest,
  ChatResponse,
  Engine,
  EngineProfile,
} from "../../src/engines/types.ts";
import { EngineConfigurationError } from "../../src/engines/errors.ts";
import {
  FINAL_RESPONSE_RESERVED_STOP_REASON,
  OUTPUT_LIMIT_REASON,
} from "../../src/kernel/agent.ts";
import type { CheckpointProvider } from "../../src/kernel/checkpoint.ts";
import type { EventPayload, KernelEvent } from "../../src/kernel/events.ts";
import { replayDeterministically } from "../../src/kernel/replay.ts";
import { readTraceFile, semanticEvent } from "../../src/kernel/trace.ts";
import {
  LocalRunConfigurationError,
  LocalRunExecutionError,
  executeLocalRun,
} from "../../src/run/execute.ts";
import { writeFileTool } from "../../src/tools/fs.ts";
import { defineTool } from "../../src/tools/types.ts";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix = "gapmeter-run-execute-"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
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

async function filesUnder(directory: string): Promise<string[]> {
  const files: string[] = [];
  const visit = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  await visit(directory);
  return files.sort();
}

async function git(workspace: string, args: readonly string[]): Promise<string> {
  const process = Bun.spawn(["git", ...args], {
    cwd: workspace,
    env: {
      ...Bun.env,
      GIT_AUTHOR_NAME: "Gapmeter Test",
      GIT_AUTHOR_EMAIL: "gapmeter-test@example.com",
      GIT_COMMITTER_NAME: "Gapmeter Test",
      GIT_COMMITTER_EMAIL: "gapmeter-test@example.com",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) throw new Error(stderr || stdout);
  return stdout.trim();
}

async function createGitWorkspace(root: string, name: string): Promise<string> {
  const workspace = join(root, name);
  await mkdir(workspace);
  await git(workspace, ["init", "--quiet", "-b", "main"]);
  await writeFile(join(workspace, "README.md"), "# Fixture\n", "utf8");
  await git(workspace, ["add", "README.md"]);
  await git(workspace, ["commit", "--quiet", "-m", "fixture"]);
  return realpath(workspace);
}

interface ProfileOptions {
  id?: string;
  auth?: "none" | "bearer";
  apiKeyEnv?: string;
  inputPerMtok?: number;
  outputPerMtok?: number;
  includePricing?: boolean;
}

async function createProfileDirectory(root: string, options: ProfileOptions = {}): Promise<string> {
  const directory = join(root, `profiles-${crypto.randomUUID()}`);
  await mkdir(directory);
  const id = options.id ?? "fixture";
  const auth = options.auth ?? "none";
  const apiKey = options.apiKeyEnv === undefined ? "" : `api_key_env = "${options.apiKeyEnv}"\n`;
  const pricing = options.includePricing === false
    ? []
    : [
        "",
        "[pricing]",
        `input_per_mtok = ${options.inputPerMtok ?? 1}`,
        `output_per_mtok = ${options.outputPerMtok ?? 2}`,
      ];
  await writeFile(
    join(directory, `${id}.toml`),
    [
      `id = "${id}"`,
      `label = "Fixture ${id}"`,
      'provider = "fixture-provider"',
      'adapter = "anthropic"',
      'model = "fixture-model"',
      'base_url = "https://provider.invalid"',
      'endpoint = "/v1/messages"',
      apiKey.trimEnd(),
      `auth = "${auth}"`,
      'api_version = "2023-06-01"',
      "effective_context_tokens = 32000",
      "default_max_tokens = 256",
      "",
      "[defaults]",
      "temperature = 0",
      ...pricing,
      "",
    ].filter((line) => line.length > 0 || line === "").join("\n"),
    "utf8",
  );
  return directory;
}

class ScriptedEngine implements Engine {
  readonly id: string;
  readonly model: string;
  readonly requests: ChatRequest[] = [];
  readonly #steps: readonly (ChatResponse | Error)[];

  constructor(profile: Pick<EngineProfile, "id" | "model">, steps: readonly (ChatResponse | Error)[]) {
    this.id = profile.id;
    this.model = profile.model;
    this.#steps = steps;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(structuredClone(request));
    const step = this.#steps[this.requests.length - 1];
    if (step === undefined) throw new Error("Scripted engine received an unexpected request");
    if (step instanceof Error) throw step;
    return structuredClone(step);
  }
}

function runEnd(events: readonly KernelEvent[]): EventPayload<"run.end"> {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "run.end") return event.payload as EventPayload<"run.end">;
  }
  throw new Error("Trace has no run.end event");
}

async function capturedFailure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected operation to fail");
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("executeLocalRun", () => {
  test("runs a real write tool with immutable checkpoints and replays without live work", async () => {
    const root = await temporaryDirectory();
    const workspace = await createGitWorkspace(root, "workspace");
    const profilesDirectory = await createProfileDirectory(root);
    const dataDirectory = join(root, "run-data");
    const replayDataDirectory = join(root, "replay-data");
    const originalHead = await git(workspace, ["rev-parse", "HEAD"]);
    const originalIndex = await git(workspace, ["diff", "--cached", "--name-only"]);
    let engine: ScriptedEngine | undefined;

    const summary = await executeLocalRun(
      {
        instruction: "Build a tiny snake page.",
        workspace,
        profilesDirectory,
        dataDirectory,
        engineId: "fixture",
        maxTurns: 4,
        maxUsd: 1,
        env: {},
      },
      {
        tools: [writeFileTool],
        engineFactory: (profile) => {
          engine = new ScriptedEngine(profile, [
            {
              toolCalls: [{
                name: "write_file",
                argsJson: JSON.stringify({ path: "index.html", content: "<h1>Snake</h1>\n" }),
                callId: "write-snake",
              }],
              usage: { inputTokens: 100, outputTokens: 20 },
              stopReason: "tool_use",
              raw: { fixtureTurn: 1 },
            },
            {
              text: "Built the tiny snake page.",
              usage: { inputTokens: 50, outputTokens: 10 },
              stopReason: "end_turn",
              raw: { fixtureTurn: 2 },
            },
            {
              text: "Built the tiny snake page.",
              usage: { inputTokens: 20, outputTokens: 5 },
              stopReason: "end_turn",
              raw: { fixtureTurn: 3 },
            },
          ]);
          return engine;
        },
      },
    );

    expect(summary).toMatchObject({
      status: "completed",
      turns: 3,
      text: "Built the tiny snake page.",
      engine: "fixture",
      model: "fixture-model",
      workspace,
      workspaceInitialized: false,
      dataDirectory: await realpath(dataDirectory),
      toolCalls: 1,
      inputTokens: 170,
      outputTokens: 35,
      cacheReadTokens: 0,
    });
    expect(summary.costUsd).toBeCloseTo(0.00024, 10);
    expect(await readFile(join(workspace, "index.html"), "utf8")).toBe("<h1>Snake</h1>\n");
    expect(engine?.requests).toHaveLength(3);
    expect(engine?.requests[0]?.params).toEqual({ maxTokens: 256, temperature: 0 });
    expect(engine?.requests[0]?.tools.map((tool) => tool.name)).toEqual(["write_file"]);

    const events = await readTraceFile(summary.tracePath);
    expect(runEnd(events)).toEqual({ status: "completed" });
    expect(events.filter((event) => event.type === "run.checkpoint")).toHaveLength(6);
    expect(events.filter((event) => event.type === "context.assembled")).toHaveLength(3);
    expect(events.filter((event) => event.type === "budget.tick")).toHaveLength(3);
    expect(events.map((event) => event.type)).toEqual([
      "run.start",
      "run.checkpoint",
      "turn.start",
      "context.assembled",
      "model.request",
      "model.response",
      "run.checkpoint",
      "tool.call",
      "tool.result",
      "run.checkpoint",
      "turn.end",
      "run.checkpoint",
      "budget.tick",
      "turn.start",
      "context.assembled",
      "model.request",
      "model.response",
      "turn.end",
      "run.checkpoint",
      "budget.tick",
      "turn.start",
      "context.assembled",
      "model.request",
      "model.response",
      "turn.end",
      "run.checkpoint",
      "budget.tick",
      "run.end",
    ]);

    const start = events[0] as KernelEvent<EventPayload<"run.start">>;
    expect(start.payload.workspace).toBe(workspace);
    expect(start.payload.resolvedConfig).toMatchObject({
      command: "run",
      engine: { id: "fixture", model: "fixture-model", adapter: "anthropic" },
      params: { maxTokens: 256, temperature: 0 },
      limits: { maxTurns: 4, maxUsd: 1 },
      tools: ["write_file"],
      allowNetwork: false,
      workspaceInitialized: false,
      context: {
        strategy: "atomic_tool_exchange_v1",
        budgetTokens: 32000,
        preserveRecentTurns: 2,
        staleToolResultTurns: 1,
        charsPerToken: 3.6,
      },
      orchestration: {
        strategy: "capability_aware_validation_recovery_v20",
        completionRequiresWorkspaceChange: true,
        draftAfterNoProgressTurns: 2,
        draftAtUsdPct: 0.25,
        finalizeAtUsdPct: 0.7,
        reserveTurns: 3,
        maxFinalizationInterventions: 3,
        draftMaxTokens: 128000,
        finalizeMaxTokens: 128000,
        validationTurnsAfterMutation: 1,
        validationMaxTokens: 128000,
        validationFailureRetries: 2,
        validationEnvironmentBlockLimit: 2,
        validationDependencyRecoveryTurns: 2,
        emptyCompletionRetries: 1,
        finalResponseMaxTokens: 128000,
      },
    });
    for (const event of events) {
      if (event.type !== "run.checkpoint") continue;
      const checkpoint = event.payload as EventPayload<"run.checkpoint">;
      await git(workspace, ["cat-file", "-e", `${checkpoint.gitCommit}^{commit}`]);
      expect(checkpoint.gitTree).toMatch(/^[a-f0-9]{40}$/);
    }
    expect(await git(workspace, ["rev-parse", "HEAD"])).toBe(originalHead);
    expect(await git(workspace, ["diff", "--cached", "--name-only"])).toBe(originalIndex);

    const replay = await replayDeterministically({
      sourceTracePath: summary.tracePath,
      targetDataDirectory: replayDataDirectory,
      tools: [writeFileTool],
    });
    expect(replay.run).toMatchObject({ status: "completed", turns: 3, text: "Built the tiny snake page." });
    expect(engine?.requests).toHaveLength(3);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
    expect(await readFile(join(workspace, "index.html"), "utf8")).toBe("<h1>Snake</h1>\n");
  });

  test("forces a persistent draft after successful workspace probes make no Git tree progress", async () => {
    const root = await temporaryDirectory();
    const workspace = await createGitWorkspace(root, "no-progress-workspace");
    const profilesDirectory = await createProfileDirectory(root);
    const dataDirectory = join(root, "no-progress-data");
    const replayDataDirectory = join(root, "no-progress-replay-data");
    let probeCalls = 0;
    let engine: ScriptedEngine | undefined;
    const probeTool = defineTool({
      name: "workspace_probe",
      description: "Perform a successful workspace-scoped probe without changing files.",
      sideEffect: "workspace",
      progressRole: "possible_workspace_write",
      inputSchema: z.object({}).strict(),
      execute: async () => {
        probeCalls += 1;
        return { output: "Probe completed without changing the workspace.", metadata: { durationMs: 1 } };
      },
    });

    const summary = await executeLocalRun(
      {
        instruction: "Create a file deliverable.txt containing exactly: durable result",
        workspace,
        profilesDirectory,
        dataDirectory,
        engineId: "fixture",
        maxTurns: 8,
        maxTokens: 4096,
        maxUsd: 1,
        env: {},
      },
      {
        tools: [probeTool, writeFileTool],
        engineFactory: (profile) => {
          engine = new ScriptedEngine(profile, [
            {
              toolCalls: [{ name: "workspace_probe", argsJson: "{}", callId: "probe-1" }],
              usage: { inputTokens: 10, outputTokens: 5 },
              stopReason: "tool_use",
              raw: { fixtureTurn: 1 },
            },
            {
              toolCalls: [{ name: "workspace_probe", argsJson: "{}", callId: "probe-2" }],
              usage: { inputTokens: 12, outputTokens: 5 },
              stopReason: "tool_use",
              raw: { fixtureTurn: 2 },
            },
            {
              toolCalls: [{
                name: "write_file",
                argsJson: JSON.stringify({ path: "deliverable.txt", content: "durable result\n" }),
                callId: "forced-draft",
              }],
              usage: { inputTokens: 14, outputTokens: 8 },
              stopReason: "tool_use",
              raw: { fixtureTurn: 3 },
            },
            {
              text: "Created and checked the requested deliverable.",
              usage: { inputTokens: 16, outputTokens: 7 },
              stopReason: "end_turn",
              raw: { fixtureTurn: 4 },
            },
            {
              text: "Created and checked the requested deliverable.",
              usage: { inputTokens: 8, outputTokens: 5 },
              stopReason: "end_turn",
              raw: { fixtureTurn: 5 },
            },
          ]);
          return engine;
        },
      },
    );

    expect(summary).toMatchObject({
      status: "completed",
      turns: 5,
      text: "Created and checked the requested deliverable.",
      toolCalls: 3,
    });
    expect(probeCalls).toBe(2);
    expect(await readFile(join(workspace, "deliverable.txt"), "utf8")).toBe("durable result\n");
    expect(engine?.requests).toHaveLength(5);
    expect(engine?.requests[2]?.tools.map((tool) => tool.name)).toEqual(["write_file"]);
    expect(engine?.requests[2]?.tools[0]?.inputSchema).toMatchObject({
      properties: {
        path: {
          type: "string",
          enum: ["deliverable.txt", "/app/deliverable.txt"],
        },
      },
    });
    expect(engine?.requests[2]?.params).toEqual({
      maxTokens: 4096,
      temperature: 0,
      toolChoice: { name: "write_file" },
    });

    const events = await readTraceFile(summary.tracePath);
    const modelRequests = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect(modelRequests[2]?.payload.orchestration).toMatchObject({
      phase: "draft_required",
      reason: "no_progress",
      workspaceDiffersFromBaseline: false,
      consecutiveNoProgressTurns: 2,
      requestMaxTokens: 4096,
      toolChoice: { name: "write_file" },
    });
    const turns = events
      .filter((event): event is KernelEvent<EventPayload<"turn.end">> => event.type === "turn.end")
      .map((event) => event.payload);
    expect(turns).toEqual([
      {
        turn: 1,
        stopReason: "tool_use",
        toolCalls: 1,
        workspaceChanged: false,
        workspaceDiffersFromBaseline: false,
        consecutiveNoProgressTurns: 1,
        consecutiveValidationFailureTurns: 0,
        consecutiveValidationEnvironmentBlockTurns: 0,
        validationDependencyRecoveryTurnsUsed: 0,
        requiredDeliverablesSatisfied: false,
        satisfiedDeliverablePaths: [],
        affirmativeValidationCompleted: false,
        emptyCompletionRetriesUsed: 0,
        finalizationInterventions: 0,
      },
      {
        turn: 2,
        stopReason: "tool_use",
        toolCalls: 1,
        workspaceChanged: false,
        workspaceDiffersFromBaseline: false,
        consecutiveNoProgressTurns: 2,
        consecutiveValidationFailureTurns: 0,
        consecutiveValidationEnvironmentBlockTurns: 0,
        validationDependencyRecoveryTurnsUsed: 0,
        requiredDeliverablesSatisfied: false,
        satisfiedDeliverablePaths: [],
        affirmativeValidationCompleted: false,
        emptyCompletionRetriesUsed: 0,
        finalizationInterventions: 0,
      },
      {
        turn: 3,
        stopReason: "tool_use",
        toolCalls: 1,
        workspaceChanged: true,
        workspaceDiffersFromBaseline: true,
        consecutiveNoProgressTurns: 0,
        consecutiveValidationFailureTurns: 0,
        consecutiveValidationEnvironmentBlockTurns: 0,
        validationDependencyRecoveryTurnsUsed: 0,
        requiredDeliverablesSatisfied: true,
        satisfiedDeliverablePaths: ["deliverable.txt"],
        affirmativeValidationCompleted: false,
        emptyCompletionRetriesUsed: 0,
        finalizationInterventions: 0,
      },
      {
        turn: 4,
        stopReason: FINAL_RESPONSE_RESERVED_STOP_REASON,
        toolCalls: 0,
        workspaceChanged: false,
        workspaceDiffersFromBaseline: true,
        consecutiveNoProgressTurns: 2,
        consecutiveValidationFailureTurns: 0,
        consecutiveValidationEnvironmentBlockTurns: 0,
        validationDependencyRecoveryTurnsUsed: 0,
        requiredDeliverablesSatisfied: true,
        satisfiedDeliverablePaths: ["deliverable.txt"],
        affirmativeValidationCompleted: false,
        emptyCompletionRetriesUsed: 0,
        finalizationInterventions: 0,
      },
      {
        turn: 5,
        stopReason: "end_turn",
        toolCalls: 0,
        workspaceChanged: false,
        workspaceDiffersFromBaseline: true,
        consecutiveNoProgressTurns: 2,
        consecutiveValidationFailureTurns: 0,
        consecutiveValidationEnvironmentBlockTurns: 0,
        validationDependencyRecoveryTurnsUsed: 0,
        requiredDeliverablesSatisfied: true,
        satisfiedDeliverablePaths: ["deliverable.txt"],
        affirmativeValidationCompleted: false,
        emptyCompletionRetriesUsed: 0,
        finalizationInterventions: 0,
      },
    ]);

    const replay = await replayDeterministically({
      sourceTracePath: summary.tracePath,
      targetDataDirectory: replayDataDirectory,
      tools: [probeTool, writeFileTool],
    });
    expect(replay.run).toMatchObject({
      status: "completed",
      turns: 5,
      text: "Created and checked the requested deliverable.",
    });
    expect(probeCalls).toBe(2);
    expect(engine?.requests).toHaveLength(5);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("rejects a missing API key before creating or initializing the workspace", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace-must-not-exist");
    const dataDirectory = join(root, "data-must-not-exist");
    const profilesDirectory = await createProfileDirectory(root, {
      id: "needs-key",
      auth: "bearer",
      apiKeyEnv: "GAPMETER_TEST_MISSING_API_KEY",
    });

    const failure = await capturedFailure(executeLocalRun({
      instruction: "Do not mutate anything.",
      workspace,
      initializeWorkspace: true,
      profilesDirectory,
      dataDirectory,
      engineId: "needs-key",
      env: {},
    }));

    expect(failure).toBeInstanceOf(EngineConfigurationError);
    expect((failure as Error).message).toContain("GAPMETER_TEST_MISSING_API_KEY");
    expect(await pathExists(workspace)).toBe(false);
    expect(await pathExists(dataDirectory)).toBe(false);
  });

  test("rejects a profile without pricing before workspace or data mutation", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "unpriced-workspace-must-not-exist");
    const dataDirectory = join(root, "unpriced-data-must-not-exist");
    const profilesDirectory = await createProfileDirectory(root, {
      id: "unpriced",
      includePricing: false,
    });
    let engineFactoryCalls = 0;

    const failure = await capturedFailure(executeLocalRun(
      {
        instruction: "Do not start an unpriced run.",
        workspace,
        initializeWorkspace: true,
        profilesDirectory,
        dataDirectory,
        engineId: "unpriced",
        env: {},
      },
      {
        engineFactory: (profile) => {
          engineFactoryCalls += 1;
          return new ScriptedEngine(profile, []);
        },
      },
    ));

    expect(failure).toBeInstanceOf(LocalRunConfigurationError);
    expect((failure as Error).message).toContain("must define pricing");
    expect(engineFactoryCalls).toBe(0);
    expect(await pathExists(workspace)).toBe(false);
    expect(await pathExists(dataDirectory)).toBe(false);
  });

  test("rejects an overlapping data directory before initializing the workspace or calling the provider", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace-must-not-exist");
    const dataDirectory = join(workspace, ".gapmeter");
    const profilesDirectory = await createProfileDirectory(root);
    let modelCalls = 0;

    const failure = await capturedFailure(executeLocalRun(
      {
        instruction: "Do not mutate anything.",
        workspace,
        initializeWorkspace: true,
        profilesDirectory,
        dataDirectory,
        engineId: "fixture",
        env: {},
      },
      {
        engineFactory: (profile) => ({
          id: profile.id,
          model: profile.model,
          async chat() {
            modelCalls += 1;
            throw new Error("provider must not be called");
          },
        }),
      },
    ));

    expect(failure).toBeInstanceOf(LocalRunConfigurationError);
    expect((failure as Error).message).toContain("outside the workspace");
    expect(modelCalls).toBe(0);
    expect(await pathExists(workspace)).toBe(false);
    expect(await pathExists(dataDirectory)).toBe(false);
  });

  test("rejects a data-directory symlink that resolves inside the workspace before trace or provider activity", async () => {
    const root = await temporaryDirectory();
    const workspace = await createGitWorkspace(root, "symlink-workspace");
    const inWorkspaceTarget = join(workspace, ".hidden-run-data");
    const externalLookingDataDirectory = join(root, "external-looking-run-data");
    const profilesDirectory = await createProfileDirectory(root);
    await mkdir(inWorkspaceTarget);
    await symlink(inWorkspaceTarget, externalLookingDataDirectory, "dir");
    let modelCalls = 0;
    const emittedEvents: KernelEvent[] = [];

    const failure = await capturedFailure(executeLocalRun(
      {
        instruction: "Do not start this run.",
        workspace,
        profilesDirectory,
        dataDirectory: externalLookingDataDirectory,
        engineId: "fixture",
        env: {},
        onEvent: (event) => emittedEvents.push(event),
      },
      {
        tools: [],
        engineFactory: (profile) => ({
          id: profile.id,
          model: profile.model,
          async chat() {
            modelCalls += 1;
            return {
              text: "This provider must never run.",
              usage: { inputTokens: 1, outputTokens: 1 },
              stopReason: "end_turn",
              raw: { unexpected: true },
            };
          },
        }),
      },
    ));

    expect(failure).toBeInstanceOf(LocalRunConfigurationError);
    expect((failure as Error).message).toContain("outside");
    expect(modelCalls).toBe(0);
    expect(emittedEvents).toHaveLength(0);
    expect(await readdir(inWorkspaceTarget)).toEqual([]);
  });

  test("never persists or emits the API key used by an authenticated engine", async () => {
    const root = await temporaryDirectory();
    const workspace = await createGitWorkspace(root, "credential-workspace");
    const dataDirectory = join(root, "credential-data");
    const keyEnvironmentName = "GAPMETER_TEST_SENTINEL_API_KEY";
    const sentinelApiKey = "gapmeter-sentinel-secret-7c2970d5";
    const profilesDirectory = await createProfileDirectory(root, {
      id: "authenticated-fixture",
      auth: "bearer",
      apiKeyEnv: keyEnvironmentName,
    });
    const emittedEvents: KernelEvent[] = [];
    let observedAuthorization: string | null = null;
    let providerCalls = 0;

    const summary = await executeLocalRun(
      {
        instruction: "Complete without revealing credentials.",
        workspace,
        profilesDirectory,
        dataDirectory,
        engineId: "authenticated-fixture",
        requireWorkspaceChange: false,
        env: { [keyEnvironmentName]: sentinelApiKey },
        onEvent: (event) => emittedEvents.push(event),
      },
      {
        tools: [],
        fetch: async (_url, init) => {
          providerCalls += 1;
          observedAuthorization = new Headers(init?.headers).get("authorization");
          return Response.json({
            id: "msg_authenticated_fixture",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "Credential-safe completion." }],
            stop_reason: "end_turn",
            usage: { input_tokens: 3, output_tokens: 2 },
          });
        },
      },
    );

    expect(summary).toMatchObject({
      status: "completed",
      engine: "authenticated-fixture",
      text: "Credential-safe completion.",
    });
    expect(providerCalls).toBe(1);
    expect(String(observedAuthorization)).toBe(`Bearer ${sentinelApiKey}`);
    expect(JSON.stringify(summary)).not.toContain(sentinelApiKey);
    expect(JSON.stringify(emittedEvents)).not.toContain(sentinelApiKey);

    const persistedFiles = await filesUnder(dataDirectory);
    expect(persistedFiles.length).toBeGreaterThan(0);
    for (const path of persistedFiles) {
      expect((await readFile(path)).includes(Buffer.from(sentinelApiKey))).toBe(false);
    }
  });

  test("records a provider failure as a terminal failed trace", async () => {
    const root = await temporaryDirectory();
    const workspace = await createGitWorkspace(root, "provider-failure-workspace");
    const profilesDirectory = await createProfileDirectory(root);
    const dataDirectory = join(root, "provider-failure-data");

    const summary = await executeLocalRun(
      {
        instruction: "Fail in a traceable way.",
        workspace,
        profilesDirectory,
        dataDirectory,
        engineId: "fixture",
        env: {},
      },
      {
        tools: [],
        engineFactory: (profile) => new ScriptedEngine(profile, [new Error("fixture provider exploded")]),
      },
    );

    expect(summary).toMatchObject({ status: "failed", turns: 1, reason: "fixture provider exploded" });
    expect(summary.costUsd).toBe(0);
    const events = await readTraceFile(summary.tracePath);
    expect(events.find((event) => event.type === "model.error")?.payload).toMatchObject({
      message: "fixture provider exploded",
      retriable: false,
    });
    expect(events.filter((event) => event.type === "run.checkpoint")).toHaveLength(2);
    expect(events.filter((event) => event.type === "budget.tick")).toHaveLength(1);
    expect(runEnd(events)).toEqual({ status: "failed", reason: "fixture provider exploded" });
  });

  test("terminalizes the trace when checkpoint creation crashes the harness", async () => {
    const root = await temporaryDirectory();
    const workspace = await createGitWorkspace(root, "checkpoint-failure-workspace");
    const profilesDirectory = await createProfileDirectory(root);
    const dataDirectory = join(root, "checkpoint-failure-data");

    const failure = await capturedFailure(executeLocalRun(
      {
        instruction: "Complete, then fail checkpointing.",
        workspace,
        profilesDirectory,
        dataDirectory,
        engineId: "fixture",
        requireWorkspaceChange: false,
        env: {},
      },
      {
        tools: [],
        engineFactory: (profile) => new ScriptedEngine(profile, [{
          text: "Model completed before the harness failure.",
          usage: { inputTokens: 2, outputTokens: 2 },
          stopReason: "end_turn",
          raw: { fixture: true },
        }]),
        checkpointFactory: ({ runId }): CheckpointProvider => ({
          runId,
          async create() {
            throw new Error("fixture checkpoint exploded");
          },
        }),
      },
    ));

    expect(failure).toBeInstanceOf(LocalRunExecutionError);
    const runFailure = failure as LocalRunExecutionError;
    expect(runFailure.message).toContain("fixture checkpoint exploded");
    const events = await readTraceFile(runFailure.tracePath);
    expect(events.some((event) => event.type === "model.response")).toBe(true);
    expect(events.some((event) => event.type === "run.checkpoint")).toBe(false);
    expect(runEnd(events)).toEqual({
      status: "failed",
      reason: "Harness failure: fixture checkpoint exploded",
    });
  });

  test("treats a provider max-token stop as an aborted, costed run", async () => {
    const root = await temporaryDirectory();
    const workspace = await createGitWorkspace(root, "max-token-workspace");
    const profilesDirectory = await createProfileDirectory(root);
    const dataDirectory = join(root, "max-token-data");
    let engine: ScriptedEngine | undefined;

    const summary = await executeLocalRun(
      {
        instruction: "Produce a deliberately truncated answer.",
        workspace,
        profilesDirectory,
        dataDirectory,
        engineId: "fixture",
        maxTokens: 7,
        env: {},
      },
      {
        tools: [],
        engineFactory: (profile) => {
          engine = new ScriptedEngine(profile, [{
            text: "unfinished",
            usage: { inputTokens: 10, outputTokens: 7 },
            stopReason: "max_tokens",
            raw: { fixture: true },
          }]);
          return engine;
        },
      },
    );

    expect(engine?.requests[0]?.params.maxTokens).toBe(7);
    expect(summary).toMatchObject({
      status: "aborted",
      turns: 1,
      text: "unfinished",
      reason: OUTPUT_LIMIT_REASON,
      inputTokens: 10,
      outputTokens: 7,
    });
    expect(summary.costUsd).toBeCloseTo(0.000024, 10);
    const events = await readTraceFile(summary.tracePath);
    expect(events.find((event) => event.type === "turn.end")?.payload).toMatchObject({ stopReason: "max_tokens" });
    expect(runEnd(events)).toEqual({ status: "aborted", reason: OUTPUT_LIMIT_REASON });
  });

  test("halts on the run cost cap before executing a requested workspace tool", async () => {
    const root = await temporaryDirectory();
    const workspace = await createGitWorkspace(root, "cost-limit-workspace");
    const profilesDirectory = await createProfileDirectory(root);
    const dataDirectory = join(root, "cost-limit-data");

    const summary = await executeLocalRun(
      {
        instruction: "Try to write an over-budget file.",
        workspace,
        profilesDirectory,
        dataDirectory,
        engineId: "fixture",
        maxUsd: 0,
        env: {},
      },
      {
        tools: [writeFileTool],
        engineFactory: (profile) => new ScriptedEngine(profile, [{
          toolCalls: [{
            name: "write_file",
            argsJson: JSON.stringify({ path: "must-not-exist.txt", content: "over budget\n" }),
            callId: "over-budget-write",
          }],
          usage: { inputTokens: 100, outputTokens: 20 },
          stopReason: "tool_use",
          raw: { fixture: true },
        }]),
      },
    );

    expect(summary).toMatchObject({ status: "aborted", turns: 1, toolCalls: 0 });
    expect(summary.costUsd).toBeCloseTo(0.00014, 10);
    expect(summary.reason).toContain("exceeded the $0.00 cap");
    expect(await pathExists(join(workspace, "must-not-exist.txt"))).toBe(false);
    const events = await readTraceFile(summary.tracePath);
    expect(events.some((event) => event.type === "tool.call")).toBe(false);
    expect(events.find((event) => event.type === "budget.tick")?.payload).toMatchObject({
      turnUsd: 0.00014,
      runUsd: 0.00014,
      capUsd: 0,
    });
    expect(events.find((event) => event.type === "budget.exceeded")?.payload).toMatchObject({
      kind: "run_usd",
      limit: 0,
      observed: 0.00014,
    });
    expect(runEnd(events)).toMatchObject({ status: "aborted" });
  });
});
