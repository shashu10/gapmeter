import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ChatRequest, ChatResponse, Engine, GenParams, Msg } from "../engines/types.ts";
import {
  ATOMIC_TOOL_EXCHANGE_STRATEGY,
  type AgentContextConfig,
} from "./context-assembly.ts";
import {
  CAPABILITY_AWARE_VALIDATION_V20_STRATEGY,
  COMMENT_AWARE_V12_STRATEGY,
  COMMAND_VALIDATION_V7_STRATEGY,
  EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY,
  ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY,
  INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY,
  LEGACY_WORKSPACE_PROGRESS_STRATEGY,
  MATERIAL_DELIVERABLE_V10_STRATEGY,
  PATH_CONSTRAINED_V8_STRATEGY,
  PERIODIC_MATERIAL_V11_STRATEGY,
  POST_DRAFT_REWRITE_V9_STRATEGY,
  REQUESTED_DELIVERABLE_V5_STRATEGY,
  SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY,
  TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY,
  TREE_VERIFIED_V13_STRATEGY,
  VERIFIED_COMPLETION_V6_STRATEGY,
  VALIDATION_EVIDENCE_V4_STRATEGY,
  VALIDATION_RECOVERY_V3_STRATEGY,
  VALIDATION_FINALIZATION_V2_STRATEGY,
  WORKSPACE_PROGRESS_STRATEGY,
  type WorkspaceProgressConfig,
} from "../policies/orchestration.ts";
import { ToolExecutionError, type ToolDefinition } from "../tools/types.ts";
import {
  AgentAbortError,
  AgentRunner,
  SIGNAL_ABORT_REASON,
  type AgentRunResult,
} from "./agent.ts";
import { BlobStore } from "./blob.ts";
import { canonicalJson } from "./canonical.ts";
import type { Checkpoint, CheckpointProvider } from "./checkpoint.ts";
import { StoredContentSchema, type EventPayload, type EventType, type KernelEvent, type StoredContent } from "./events.ts";
import { RunSession } from "./run.ts";
import { semanticEvent, validateTrace } from "./trace.ts";
import { readTraceFile } from "./trace.ts";

export class ReplayDivergenceError extends Error {
  readonly seq: number;

  constructor(seq: number, message: string) {
    super(`Replay diverged at seq ${seq}: ${message}`);
    this.name = "ReplayDivergenceError";
    this.seq = seq;
  }
}

export class ReplayTape {
  readonly #source: readonly KernelEvent[];
  #cursor = 0;

  constructor(source: readonly KernelEvent[]) {
    validateTrace(source);
    if (source.length === 0) throw new ReplayDivergenceError(0, "source trace is empty");
    this.#source = source;
  }

  get cursor(): number {
    return this.#cursor;
  }

  get done(): boolean {
    return this.#cursor === this.#source.length;
  }

  get nextType(): EventType | undefined {
    return this.#source[this.#cursor]?.type;
  }

  peek<T extends EventType>(type: T): KernelEvent<EventPayload<T>> {
    const expected = this.#source[this.#cursor];
    if (!expected) throw new ReplayDivergenceError(this.#cursor, `expected ${type}, but the source trace ended`);
    if (expected.type !== type) {
      throw new ReplayDivergenceError(expected.seq, `expected ${expected.type}, replay requested ${type}`);
    }
    return expected as KernelEvent<EventPayload<T>>;
  }

  observe(actual: KernelEvent): void {
    const expected = this.#source[this.#cursor];
    if (!expected) throw new ReplayDivergenceError(actual.seq, `unexpected ${actual.type} after source trace ended`);

    const expectedJson = canonicalJson(semanticEvent(expected));
    const actualJson = canonicalJson(semanticEvent(actual));
    if (expectedJson !== actualJson) {
      throw new ReplayDivergenceError(
        expected.seq,
        `expected ${expected.type} ${expectedJson}, received ${actual.type} ${actualJson}`,
      );
    }
    this.#cursor += 1;
  }

  assertExhausted(): void {
    const next = this.#source[this.#cursor];
    if (next) throw new ReplayDivergenceError(next.seq, `replay ended before ${next.type}`);
  }
}

async function resolveStoredContent(store: BlobStore, content: StoredContent | undefined): Promise<string | undefined> {
  if (content === undefined || typeof content === "string") return content;
  return store.getText(content);
}

class RecordedEngine implements Engine {
  readonly id: string;
  readonly model: string;
  readonly #tape: ReplayTape;
  readonly #blobs: BlobStore;

  constructor(options: { id: string; model: string; tape: ReplayTape; blobs: BlobStore }) {
    this.id = options.id;
    this.model = options.model;
    this.#tape = options.tape;
    this.#blobs = options.blobs;
  }

  async chat(_request: ChatRequest, _signal?: AbortSignal): Promise<ChatResponse> {
    if (this.#tape.nextType === "model.error") {
      const payload = this.#tape.peek("model.error").payload;
      if (payload.aborted === true) throw new AgentAbortError(payload.message);
      throw new Error(payload.message);
    }
    const event = this.#tape.peek("model.response");
    const payload = event.payload;
    const rawText = payload.raw === undefined ? undefined : await this.#blobs.getText(payload.raw);
    const assistantMessageText = await resolveStoredContent(this.#blobs, payload.assistantMessage);
    return {
      text: await resolveStoredContent(this.#blobs, payload.text),
      toolCalls: payload.toolCalls,
      stopReason: payload.stopReason,
      usage: {
        inputTokens: event.cost?.inputTokens ?? 0,
        outputTokens: event.cost?.outputTokens ?? 0,
        ...(event.cost?.cacheReadTokens === undefined ? {} : { cacheReadTokens: event.cost.cacheReadTokens }),
      },
      raw: rawText === undefined ? null : JSON.parse(rawText),
      ...(assistantMessageText === undefined
        ? {}
        : { assistantMessage: JSON.parse(assistantMessageText) as Msg }),
    };
  }
}

class RecordedCheckpointProvider implements CheckpointProvider {
  readonly runId: string;
  readonly #tape: ReplayTape;

  constructor(runId: string, tape: ReplayTape) {
    this.runId = runId;
    this.#tape = tape;
  }

  async create(eventSeq: number): Promise<Checkpoint> {
    const payload = this.#tape.peek("run.checkpoint").payload;
    if (payload.eventSeq !== eventSeq) {
      throw new ReplayDivergenceError(
        this.#tape.cursor,
        `checkpoint expected eventSeq ${payload.eventSeq}, received ${eventSeq}`,
      );
    }
    return { ...payload };
  }
}

function recordedTools(definitions: readonly ToolDefinition[], tape: ReplayTape, blobs: BlobStore): ToolDefinition[] {
  return definitions.map((definition) => ({
    ...definition,
    execute: async () => {
      if (tape.nextType === "tool.result") {
        const payload = tape.peek("tool.result").payload;
        const output = await resolveStoredContent(blobs, payload.output);
        return { output: output ?? "", metadata: { durationMs: payload.durationMs } };
      }

      if (tape.nextType !== "tool.error") {
        throw new ReplayDivergenceError(tape.cursor, `expected a recorded tool outcome, received ${tape.nextType ?? "end of trace"}`);
      }
      const errorEvent = tape.peek("tool.error");
      const output = await resolveStoredContent(blobs, errorEvent.payload.output);
      throw new ToolExecutionError(errorEvent.payload.message, {
        failureClass: errorEvent.payload.failureClass,
        // v0.1 traces did not record a code. The empty internal sentinel lets
        // AgentRunner reproduce their message-only event and tool result.
        code: errorEvent.payload.code ?? "",
        hint: errorEvent.payload.hint,
        output,
        retriable: errorEvent.payload.retriable,
      });
    },
  }));
}

export interface DeterministicReplayOptions {
  sourceTracePath: string;
  /** Defaults to the parent of the source trace's `traces` directory. */
  sourceDataDirectory?: string;
  targetDataDirectory: string;
  tools: readonly ToolDefinition[];
}

export interface DeterministicReplayResult {
  tracePath: string;
  run: AgentRunResult;
}

function isSignalBoundaryAbort(tape: ReplayTape): boolean {
  if (tape.nextType !== "run.end") return false;
  const payload = tape.peek("run.end").payload;
  return payload.status === "aborted" && payload.reason === SIGNAL_ABORT_REASON;
}

function pathIsWithin(parent: string, candidate: string): boolean {
  const path = relative(parent, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function recordedContextConfig(resolvedConfig: Record<string, unknown>): AgentContextConfig | undefined {
  const value = recordValue(resolvedConfig.context);
  return value?.strategy === ATOMIC_TOOL_EXCHANGE_STRATEGY
    ? value as unknown as AgentContextConfig
    : undefined;
}

function recordedOrchestrationConfig(
  resolvedConfig: Record<string, unknown>,
): WorkspaceProgressConfig | undefined {
  const value = recordValue(resolvedConfig.orchestration);
  return (
    value?.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
    || value?.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
    || value?.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
    || value?.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
    || value?.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
    || value?.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
    || value?.strategy === WORKSPACE_PROGRESS_STRATEGY
    || value?.strategy === TREE_VERIFIED_V13_STRATEGY
    || value?.strategy === COMMENT_AWARE_V12_STRATEGY
    || value?.strategy === PERIODIC_MATERIAL_V11_STRATEGY
    || value?.strategy === MATERIAL_DELIVERABLE_V10_STRATEGY
    || value?.strategy === POST_DRAFT_REWRITE_V9_STRATEGY
    || value?.strategy === PATH_CONSTRAINED_V8_STRATEGY
    || value?.strategy === COMMAND_VALIDATION_V7_STRATEGY
    || value?.strategy === VERIFIED_COMPLETION_V6_STRATEGY
    || value?.strategy === REQUESTED_DELIVERABLE_V5_STRATEGY
    || value?.strategy === VALIDATION_EVIDENCE_V4_STRATEGY
    || value?.strategy === VALIDATION_RECOVERY_V3_STRATEGY
    || value?.strategy === VALIDATION_FINALIZATION_V2_STRATEGY
    || value?.strategy === LEGACY_WORKSPACE_PROGRESS_STRATEGY
  )
    ? value as unknown as WorkspaceProgressConfig
    : undefined;
}

export async function replayDeterministically(options: DeterministicReplayOptions): Promise<DeterministicReplayResult> {
  const source = await readTraceFile(options.sourceTracePath);
  const tape = new ReplayTape(source);
  const start = tape.peek("run.start");
  const sourceDataDirectory = resolve(options.sourceDataDirectory ?? dirname(dirname(options.sourceTracePath)));
  const targetDataDirectory = resolve(options.targetDataDirectory);
  if (pathIsWithin(sourceDataDirectory, targetDataDirectory)) {
    throw new ReplayDivergenceError(0, "target data directory must be outside the retained source data directory");
  }
  const sourceBlobs = new BlobStore(join(sourceDataDirectory, "blobs"));
  const instruction = await resolveStoredContent(sourceBlobs, start.payload.instruction);
  if (instruction === undefined) throw new ReplayDivergenceError(0, "run.start has no instruction");

  const session = await RunSession.create({
    dataDirectory: targetDataDirectory,
    instruction,
    engine: start.payload.engine,
    model: start.payload.model,
    workspace: start.payload.workspace,
    resolvedConfig: start.payload.resolvedConfig,
    toolSchemaVersion: start.payload.toolSchemaVersion,
  });
  const replayStart = (await readTraceFile(session.writer.path))[0];
  if (!replayStart) throw new ReplayDivergenceError(0, "replay trace has no run.start");
  tape.observe(replayStart);
  const replayAbort = new AbortController();
  const armSignalBoundaryAbort = (): void => {
    if (!replayAbort.signal.aborted && isSignalBoundaryAbort(tape)) {
      replayAbort.abort(new AgentAbortError(SIGNAL_ABORT_REASON));
    }
  };
  const emitRecordedLifecycleControls = async (): Promise<void> => {
    while (tape.nextType === "run.pause" || tape.nextType === "run.resume") {
      if (tape.nextType === "run.pause") {
        const payload = tape.peek("run.pause").payload;
        await session.bus.emit({ type: "run.pause", payload: { ...payload } });
      } else {
        const payload = tape.peek("run.resume").payload;
        await session.bus.emit({ type: "run.resume", payload: { ...payload } });
      }
    }
  };
  session.bus.subscribe("*", async (event) => {
    tape.observe(event);
    await emitRecordedLifecycleControls();
    armSignalBoundaryAbort();
  });
  await emitRecordedLifecycleControls();
  armSignalBoundaryAbort();

  const firstRequestEvent = source.find((event) => event.type === "model.request");
  if (!firstRequestEvent && !replayAbort.signal.aborted) {
    throw new ReplayDivergenceError(tape.cursor, "source has no model.request");
  }
  const firstRequest = firstRequestEvent as KernelEvent<EventPayload<"model.request">> | undefined;
  const storedSystem = StoredContentSchema.safeParse(firstRequest?.payload.system);
  const system = storedSystem.success ? (await resolveStoredContent(sourceBlobs, storedSystem.data)) ?? "" : "";
  const engine = new RecordedEngine({ id: start.payload.engine, model: start.payload.model, tape, blobs: sourceBlobs });
  const tools = recordedTools(options.tools, tape, sourceBlobs);
  const recordedTurns = source.filter((event) => event.type === "turn.start").length;
  const recordedLimits = recordValue(start.payload.resolvedConfig.limits);
  const recordedBudgetTick = source.find((event) => event.type === "budget.tick")?.payload;
  const tickCap = typeof recordedBudgetTick === "object"
    && recordedBudgetTick !== null
    && "capUsd" in recordedBudgetTick
    && typeof recordedBudgetTick.capUsd === "number"
    && recordedBudgetTick.capUsd !== Number.MAX_SAFE_INTEGER
    ? recordedBudgetTick.capUsd
    : undefined;
  const recordedBudgetExceeded = source.find((event) => event.type === "budget.exceeded")?.payload;
  const exceededCap = typeof recordedBudgetExceeded === "object"
    && recordedBudgetExceeded !== null
    && "kind" in recordedBudgetExceeded
    && recordedBudgetExceeded.kind === "run_usd"
    && "limit" in recordedBudgetExceeded
    && typeof recordedBudgetExceeded.limit === "number"
    ? recordedBudgetExceeded.limit
    : undefined;
  // A run may crash after recording budget.exceeded but before its first tick.
  const configuredMaxUsd = recordedLimits?.maxUsd;
  const maxUsd = typeof configuredMaxUsd === "number" && Number.isFinite(configuredMaxUsd)
    ? configuredMaxUsd
    : tickCap ?? exceededCap;
  const hasSignalBoundaryAbort = source.some((event) => {
    if (event.type !== "run.end") return false;
    const payload = event.payload as EventPayload<"run.end">;
    return payload.status === "aborted" && payload.reason === SIGNAL_ABORT_REASON;
  });
  const configuredMaxTurns = recordedLimits?.maxTurns;
  const maxTurns = typeof configuredMaxTurns === "number"
    && Number.isInteger(configuredMaxTurns)
    && configuredMaxTurns > 0
    ? configuredMaxTurns
    : Math.max(1, recordedTurns + (hasSignalBoundaryAbort ? 1 : 0));
  const checkpointManager = source.some((event) => event.type === "run.checkpoint")
    ? new RecordedCheckpointProvider(session.id, tape)
    : undefined;
  const context = recordedContextConfig(start.payload.resolvedConfig);
  const orchestration = recordedOrchestrationConfig(start.payload.resolvedConfig);
  const recordedParams = recordValue(start.payload.resolvedConfig.params);
  const allowNetwork = start.payload.resolvedConfig.allowNetwork === true;

  const runner = new AgentRunner({
    session,
    engine,
    tools,
    workspace: start.payload.workspace,
    system,
    instruction,
    params: (recordedParams ?? firstRequest?.payload.params ?? {}) as GenParams,
    maxTurns,
    ...(maxUsd === undefined ? {} : { maxUsd }),
    ...(context === undefined ? {} : { context }),
    ...(orchestration === undefined ? {} : { orchestration }),
    allowNetwork,
    costForResponse: () => tape.peek("model.response").cost ?? {},
    signal: replayAbort.signal,
    shouldEmitBudgetTick: () => tape.nextType === "budget.tick",
    ...(checkpointManager === undefined ? {} : { checkpointManager }),
  });
  const run = await runner.run();
  tape.assertExhausted();
  return { tracePath: session.writer.path, run };
}
