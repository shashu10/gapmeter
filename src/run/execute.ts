import { mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EngineRegistry,
  createEngineFromProfile,
  type Engine,
  type EngineFactoryOptions,
  type EngineProfile,
  type FetchLike,
  type GenParams,
} from "../engines/index.ts";
import { AgentRunner, type AgentRunResult } from "../kernel/agent.ts";
import { GitCheckpointManager, type CheckpointProvider } from "../kernel/checkpoint.ts";
import {
  ATOMIC_TOOL_EXCHANGE_STRATEGY,
  type AgentContextConfig,
} from "../kernel/context-assembly.ts";
import type { EventPayload, KernelEvent } from "../kernel/events.ts";
import { RunSession } from "../kernel/run.ts";
import { readTraceFile } from "../kernel/trace.ts";
import {
  CAPABILITY_AWARE_VALIDATION_V20_STRATEGY,
  type WorkspaceProgressConfig,
} from "../policies/orchestration.ts";
import { toolRegistry } from "../tools/registry.ts";
import type { ToolDefinition } from "../tools/types.ts";
import { resolveSystemPrompt } from "./prompt.ts";
import { prepareWorkspace, type PreparedWorkspace } from "./workspace.ts";

export const DEFAULT_ENGINE_ID = "claude-sonnet";
export const DEFAULT_MAX_TURNS = 20;
export const DEFAULT_MAX_USD = 1;
export const DEFAULT_PROFILES_DIRECTORY = fileURLToPath(new URL("../../profiles/", import.meta.url));
export const DEFAULT_CONTEXT_BUDGET_CEILING = 850_000;
export const DEFAULT_CONTEXT_BUDGET_FLOOR = 4_096;

export class LocalRunConfigurationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LocalRunConfigurationError";
  }
}

export class LocalRunExecutionError extends Error {
  readonly runId: string;
  readonly tracePath: string;
  readonly workspace: string;

  constructor(message: string, options: {
    runId: string;
    tracePath: string;
    workspace: string;
    cause?: unknown;
  }) {
    super(message, { cause: options.cause });
    this.name = "LocalRunExecutionError";
    this.runId = options.runId;
    this.tracePath = options.tracePath;
    this.workspace = options.workspace;
  }
}

export interface LocalRunOptions {
  instruction: string;
  workspace: string;
  initializeWorkspace?: boolean;
  engineId?: string;
  profilesDirectory?: string;
  dataDirectory?: string;
  specPath?: string;
  systemPrompt?: string;
  systemPromptFragmentPaths?: readonly string[];
  maxTurns?: number;
  maxTokens?: number;
  maxUsd?: number;
  /** Require at least one persistent workspace change before accepting completion. */
  requireWorkspaceChange?: boolean;
  allowNetwork?: boolean;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  onEvent?: (event: KernelEvent) => void;
}

export interface LocalRunDependencies {
  fetch?: FetchLike;
  engineFactory?: (profile: EngineProfile, options: EngineFactoryOptions) => Engine;
  tools?: readonly ToolDefinition[];
  prepareWorkspace?: typeof prepareWorkspace;
  checkpointFactory?: (options: {
    workspace: string;
    runId: string;
    dataDirectory: string;
  }) => CheckpointProvider;
}

export interface LocalRunSummary extends AgentRunResult {
  engine: string;
  model: string;
  workspace: string;
  workspaceInitialized: boolean;
  dataDirectory: string;
  tracePath: string;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  reason?: string;
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new LocalRunConfigurationError(`${name} must be a positive integer`);
  return value;
}

function nonNegativeFinite(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new LocalRunConfigurationError(`${name} must be a finite non-negative number`);
  }
  return value;
}

function pathIsWithin(parent: string, candidate: string): boolean {
  const path = relative(parent, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function isMissingPath(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === "ENOENT";
}

/** Resolve existing symlink ancestors without requiring the final path to exist. */
async function canonicalProspectivePath(path: string): Promise<string> {
  let existing = resolve(path);
  const missingSegments: string[] = [];

  for (;;) {
    try {
      const canonical = await realpath(existing);
      return resolve(canonical, ...missingSegments.reverse());
    } catch (error) {
      if (!isMissingPath(error)) {
        throw new LocalRunConfigurationError(`Could not resolve path boundary: ${path}`, { cause: error });
      }
      const parent = dirname(existing);
      if (parent === existing) {
        throw new LocalRunConfigurationError(`Could not resolve path boundary: ${path}`, { cause: error });
      }
      missingSegments.push(basename(existing));
      existing = parent;
    }
  }
}

async function validateExistingDataDirectory(path: string): Promise<void> {
  try {
    if (!(await stat(path)).isDirectory()) {
      throw new LocalRunConfigurationError(`Run data path is not a directory: ${path}`);
    }
  } catch (error) {
    if (isMissingPath(error)) return;
    if (error instanceof LocalRunConfigurationError) throw error;
    throw new LocalRunConfigurationError(`Could not inspect run data directory: ${path}`, { cause: error });
  }
}

export function defaultDataDirectory(
  env: Record<string, string | undefined> = process.env,
  userHome = homedir(),
): string {
  const explicit = env.GAPMETER_DATA_DIR;
  if (explicit !== undefined && explicit.length > 0) return resolve(explicit);
  const stateRoot = env.XDG_STATE_HOME !== undefined && env.XDG_STATE_HOME.length > 0
    ? env.XDG_STATE_HOME
    : join(userHome, ".local", "state");
  return resolve(stateRoot, "gapmeter");
}

function resolvedParams(profile: EngineProfile, maxTokens: number | undefined): GenParams {
  const defaults = profile.defaults;
  return {
    ...defaults,
    maxTokens: maxTokens ?? defaults.maxTokens ?? profile.defaultMaxTokens,
    ...(defaults.extra === undefined ? {} : { extra: { ...defaults.extra } }),
  };
}

export function resolvedContextConfig(
  profile: EngineProfile,
  maxTurns: number,
  maxUsd: number,
): AgentContextConfig {
  const effectiveLimit = positiveInteger("effectiveContextTokens", profile.effectiveContextTokens);
  const floor = Math.min(DEFAULT_CONTEXT_BUDGET_FLOOR, effectiveLimit);
  const ceiling = Math.min(DEFAULT_CONTEXT_BUDGET_CEILING, effectiveLimit);
  const affordablePerTurn = profile.pricing === undefined || profile.pricing.inputPerMtok <= 0
    ? ceiling
    : Math.floor((maxUsd * 1_000_000 / maxTurns / profile.pricing.inputPerMtok) * 0.65);
  const budgetTokens = Math.max(floor, Math.min(ceiling, affordablePerTurn));
  return {
    strategy: ATOMIC_TOOL_EXCHANGE_STRATEGY,
    budgetTokens,
    preserveRecentTurns: 2,
    staleToolResultTurns: 1,
    charsPerToken: profile.charsPerToken,
  };
}

export function resolvedWorkspaceProgressConfig(): WorkspaceProgressConfig {
  return {
    strategy: CAPABILITY_AWARE_VALIDATION_V20_STRATEGY,
    completionRequiresWorkspaceChange: true,
    draftAfterNoProgressTurns: 2,
    draftAtUsdPct: 0.25,
    finalizeAtUsdPct: 0.7,
    reserveTurns: 3,
    maxFinalizationInterventions: 3,
    draftMaxTokens: 128_000,
    finalizeMaxTokens: 128_000,
    validationTurnsAfterMutation: 1,
    validationMaxTokens: 128_000,
    validationFailureRetries: 2,
    validationEnvironmentBlockLimit: 2,
    validationDependencyRecoveryTurns: 2,
    emptyCompletionRetries: 1,
    finalResponseMaxTokens: 128_000,
  };
}

function notify(listener: LocalRunOptions["onEvent"], event: KernelEvent | undefined): void {
  if (listener === undefined || event === undefined) return;
  try {
    listener(event);
  } catch {
    // Progress rendering must never change the run's semantics.
  }
}

function summarize(options: {
  result: AgentRunResult;
  profile: EngineProfile;
  workspace: PreparedWorkspace;
  dataDirectory: string;
  tracePath: string;
  events: readonly KernelEvent[];
}): LocalRunSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let costUsd = 0;
  let toolCalls = 0;
  let reason: string | undefined;

  for (const event of options.events) {
    inputTokens += event.cost?.inputTokens ?? 0;
    outputTokens += event.cost?.outputTokens ?? 0;
    cacheReadTokens += event.cost?.cacheReadTokens ?? 0;
    costUsd += event.cost?.usd ?? 0;
    if (event.type === "tool.call") toolCalls += 1;
    if (event.type === "run.end") reason = (event.payload as EventPayload<"run.end">).reason;
  }

  return {
    ...options.result,
    engine: options.profile.id,
    model: options.profile.model,
    workspace: options.workspace.workspace,
    workspaceInitialized: options.workspace.initialized,
    dataDirectory: options.dataDirectory,
    tracePath: options.tracePath,
    toolCalls,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    costUsd,
    ...(reason === undefined ? {} : { reason }),
  };
}

export async function executeLocalRun(
  input: LocalRunOptions,
  dependencies: LocalRunDependencies = {},
): Promise<LocalRunSummary> {
  const instruction = input.instruction.trim();
  if (instruction.length === 0) throw new LocalRunConfigurationError("instruction must not be empty");
  const engineId = input.engineId ?? DEFAULT_ENGINE_ID;
  const maxTurns = positiveInteger("maxTurns", input.maxTurns ?? DEFAULT_MAX_TURNS);
  const maxTokens = input.maxTokens === undefined ? undefined : positiveInteger("maxTokens", input.maxTokens);
  const maxUsd = nonNegativeFinite("maxUsd", input.maxUsd ?? DEFAULT_MAX_USD);
  const env = input.env ?? process.env;
  const profilesDirectory = resolve(input.profilesDirectory ?? DEFAULT_PROFILES_DIRECTORY);
  let dataDirectory = resolve(input.dataDirectory ?? defaultDataDirectory(env));
  const requestedWorkspace = resolve(input.workspace);

  // Resolve the model, credentials, prompt, and data boundary before creating
  // or initializing a workspace.
  const registry = await EngineRegistry.fromDirectory(profilesDirectory);
  const profile = registry.getProfile(engineId);
  if (profile.pricing === undefined) {
    throw new LocalRunConfigurationError(
      `Engine profile ${profile.id} must define pricing before a USD run limit can be enforced`,
    );
  }
  const prompt = await resolveSystemPrompt({
    engineId,
    specPath: input.specPath,
    systemPrompt: input.systemPrompt,
    systemPromptFragmentPaths: input.systemPromptFragmentPaths,
    allowNetwork: input.allowNetwork ?? false,
  });
  const params = resolvedParams(profile, maxTokens);
  const factoryOptions: EngineFactoryOptions = { env, fetch: dependencies.fetch };
  const engine = dependencies.engineFactory === undefined
    ? createEngineFromProfile(profile, factoryOptions)
    : dependencies.engineFactory(profile, factoryOptions);

  const [prospectiveWorkspace, prospectiveDataDirectory] = await Promise.all([
    canonicalProspectivePath(requestedWorkspace),
    canonicalProspectivePath(dataDirectory),
    validateExistingDataDirectory(dataDirectory),
  ]);
  if (pathIsWithin(prospectiveWorkspace, prospectiveDataDirectory)) {
    throw new LocalRunConfigurationError("Run data directory must be outside the workspace");
  }
  const workspace = await (dependencies.prepareWorkspace ?? prepareWorkspace)(requestedWorkspace, {
    initialize: input.initializeWorkspace ?? false,
  });
  if (pathIsWithin(workspace.workspace, prospectiveDataDirectory)) {
    throw new LocalRunConfigurationError("Run data directory must be outside the resolved workspace");
  }
  try {
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
    dataDirectory = await realpath(dataDirectory);
    if (pathIsWithin(workspace.workspace, dataDirectory)) {
      throw new LocalRunConfigurationError("Run data directory must be outside the resolved workspace");
    }
  } catch (error) {
    if (error instanceof LocalRunConfigurationError) throw error;
    throw new LocalRunConfigurationError(`Could not prepare run data directory: ${dataDirectory}`, { cause: error });
  }

  const tools = dependencies.tools ?? toolRegistry.definitions();
  const context = resolvedContextConfig(profile, maxTurns, maxUsd);
  const orchestration = input.requireWorkspaceChange === false
    ? undefined
    : resolvedWorkspaceProgressConfig();
  const resolvedConfig: Record<string, unknown> = {
    command: "run",
    engine: { id: profile.id, model: profile.model, adapter: profile.adapter },
    params,
    limits: { maxTurns, maxUsd },
    tools: tools.map((tool) => tool.name),
    allowNetwork: input.allowNetwork ?? false,
    workspaceInitialized: workspace.initialized,
    effectiveContextTokens: profile.effectiveContextTokens,
    context,
    ...(orchestration === undefined ? {} : { orchestration }),
    pricing: profile.pricing ?? null,
    prompt: {
      source: prompt.source,
      systemHash: prompt.systemHash,
      ...(prompt.specPath === undefined ? {} : { specPath: prompt.specPath }),
      ...(prompt.specHash === undefined ? {} : { specHash: prompt.specHash }),
      ...(prompt.renditionHash === undefined ? {} : { renditionHash: prompt.renditionHash }),
      fragments: prompt.fragments,
    },
  };
  const session = await RunSession.create({
    dataDirectory,
    instruction,
    engine: profile.id,
    model: profile.model,
    workspace: workspace.workspace,
    resolvedConfig,
  });
  notify(input.onEvent, (await readTraceFile(session.writer.path))[0]);
  const unsubscribe = session.bus.subscribe("*", (event) => notify(input.onEvent, event));

  let result: AgentRunResult;
  try {
    const checkpointFactory = dependencies.checkpointFactory
      ?? ((options) => new GitCheckpointManager(options));
    const checkpointManager = checkpointFactory({
      workspace: session.workspace,
      runId: session.id,
      dataDirectory,
    });
    result = await new AgentRunner({
      session,
      engine,
      tools,
      workspace: session.workspace,
      system: prompt.content,
      instruction,
      params,
      pricing: profile.pricing,
      maxTurns,
      maxUsd,
      context,
      ...(orchestration === undefined ? {} : { orchestration }),
      allowNetwork: input.allowNetwork ?? false,
      checkpointManager,
      signal: input.signal,
    }).run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!session.writer.ended) {
      await session.end("failed", `Harness failure: ${message}`).catch(() => undefined);
    }
    throw new LocalRunExecutionError(`Run ${session.id} failed: ${message}`, {
      runId: session.id,
      tracePath: session.writer.path,
      workspace: session.workspace,
      cause: error,
    });
  } finally {
    unsubscribe();
  }

  const events = await readTraceFile(session.writer.path);
  return summarize({ result, profile, workspace, dataDirectory, tracePath: session.writer.path, events });
}
