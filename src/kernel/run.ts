import { dirname, join } from "node:path";
import { BlobStore } from "./blob.ts";
import { EventBus } from "./bus.ts";
import { GitCheckpointManager, type Checkpoint, type CheckpointProvider } from "./checkpoint.ts";
import type { EventPayload, EventType, KernelEvent } from "./events.ts";
import { createId } from "./id.ts";
import { readTraceFile, TraceInvariantError, TraceWriter } from "./trace.ts";

export interface RunState {
  status: "new" | "running" | "paused" | "completed" | "failed" | "aborted";
  turns: number;
  lastSeq: number;
  runUsd: number;
}

export interface ResumeRunOptions {
  /** Required when the trace has a Git checkpoint; the original worktree is never overwritten. */
  restoreToNewWorktree?: string;
}

function payloadOf<T extends EventType>(event: KernelEvent): EventPayload<T> {
  return event.payload as EventPayload<T>;
}

function isSafeResumeBoundary(events: readonly KernelEvent[]): boolean {
  let index = events.length - 1;
  while (
    index > 0
    && ["run.pause", "run.resume", "budget.tick"].includes(events[index]?.type ?? "")
  ) index -= 1;
  const boundary = events[index];
  if (!boundary) return false;
  if (boundary.type === "run.start" || boundary.type === "turn.end") return true;
  if (boundary.type !== "run.checkpoint") return false;
  const checkpoint = payloadOf<"run.checkpoint">(boundary);
  return events[checkpoint.eventSeq]?.type === "turn.end";
}

function latestCheckpoint(events: readonly KernelEvent[]): Checkpoint | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "run.checkpoint") return { ...payloadOf<"run.checkpoint">(event) };
  }
  return undefined;
}

function latestKnownWorkspace(events: readonly KernelEvent[], fallback: string): string {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "run.resume") continue;
    const workspace = payloadOf<"run.resume">(event).workspace;
    if (workspace !== undefined) return workspace;
  }
  return fallback;
}

export function foldRun(events: readonly KernelEvent[]): RunState {
  const state: RunState = { status: "new", turns: 0, lastSeq: -1, runUsd: 0 };
  for (const event of events) {
    state.lastSeq = event.seq;
    if (event.type === "run.start" || event.type === "run.resume") state.status = "running";
    if (event.type === "run.pause") state.status = "paused";
    if (event.type === "turn.end") state.turns += 1;
    if (event.type === "budget.tick") {
      state.runUsd = (event.payload as EventPayload<"budget.tick">).runUsd;
    }
    if (event.type === "run.end") {
      state.status = (event.payload as EventPayload<"run.end">).status;
    }
  }
  return state;
}

export class RunSession {
  readonly id: string;
  readonly workspace: string;
  readonly writer: TraceWriter;
  readonly bus: EventBus;
  readonly blobs: BlobStore;

  private constructor(writer: TraceWriter, blobs: BlobStore, workspace: string) {
    this.id = writer.runId;
    this.workspace = workspace;
    this.writer = writer;
    this.bus = new EventBus(writer);
    this.blobs = blobs;
  }

  static async create(options: {
    dataDirectory: string;
    instruction: string;
    engine: string;
    model: string;
    workspace: string;
    resolvedConfig?: Record<string, unknown>;
    toolSchemaVersion?: string;
    runId?: string;
    parentRunId?: string;
  }): Promise<RunSession> {
    const runId = options.runId ?? createId();
    const writer = await TraceWriter.create({
      traceDirectory: join(options.dataDirectory, "traces"),
      runId,
      parentRunId: options.parentRunId,
    });
    const blobs = new BlobStore(join(options.dataDirectory, "blobs"));
    const session = new RunSession(writer, blobs, options.workspace);
    await session.bus.emit({
      type: "run.start",
      payload: {
        instruction: await blobs.storeText(options.instruction),
        engine: options.engine,
        model: options.model,
        workspace: options.workspace,
        resolvedConfig: options.resolvedConfig ?? {},
        toolSchemaVersion: options.toolSchemaVersion ?? "1",
      },
    });
    return session;
  }

  static async resume(tracePath: string, options: ResumeRunOptions = {}): Promise<RunSession> {
    const events = await readTraceFile(tracePath, { repairTornTail: true });
    if (events.length === 0) throw new TraceInvariantError("Cannot resume an empty trace");
    const state = foldRun(events);
    if (["completed", "failed", "aborted"].includes(state.status)) {
      throw new TraceInvariantError(`Cannot resume a terminal ${state.status} run`);
    }
    if (!isSafeResumeBoundary(events)) {
      throw new TraceInvariantError("Cannot safely resume outside a completed turn checkpoint");
    }

    const dataDirectory = dirname(dirname(tracePath));
    const start = events[0] as KernelEvent<EventPayload<"run.start">>;
    const checkpoint = latestCheckpoint(events);
    const hasWorkspaceMutation = events.some(
      (event) => event.type === "tool.call" && event.sideEffect !== "none",
    );
    if (hasWorkspaceMutation && checkpoint === undefined) {
      throw new TraceInvariantError("Cannot resume side effects without an immutable checkpoint");
    }
    let workspace = latestKnownWorkspace(events, start.payload.workspace);
    if (checkpoint !== undefined) {
      const target = options.restoreToNewWorktree;
      if (target === undefined) {
        throw new TraceInvariantError("A checkpointed run must resume in a new worktree");
      }
      const manager = new GitCheckpointManager({ workspace, runId: start.runId, dataDirectory });
      await manager.restoreToNewWorktree(checkpoint, target);
      workspace = target;
    }

    const writer = await TraceWriter.reopen({ path: tracePath });
    const session = new RunSession(writer, new BlobStore(join(dataDirectory, "blobs")), workspace);
    await session.bus.emit({
      type: "run.resume",
      payload: {
        fromSeq: state.lastSeq,
        ...(checkpoint === undefined ? {} : { gitCommit: checkpoint.gitCommit }),
        workspace,
      },
    });
    return session;
  }

  async startTurn(turn: number): Promise<KernelEvent<EventPayload<"turn.start">>> {
    return this.bus.emit({ type: "turn.start", payload: { turn } });
  }

  async endTurn(
    turn: number,
    stopReason: string,
    toolCalls: number,
    progress: Pick<
      EventPayload<"turn.end">,
      | "workspaceChanged"
      | "workspaceDiffersFromBaseline"
      | "consecutiveNoProgressTurns"
      | "consecutiveValidationFailureTurns"
      | "validationDependencyRecoveryTurnsUsed"
      | "emptyCompletionRetriesUsed"
      | "finalizationInterventions"
    > = {},
  ): Promise<KernelEvent<EventPayload<"turn.end">>> {
    return this.bus.emit({ type: "turn.end", payload: { turn, stopReason, toolCalls, ...progress } });
  }

  async pause(reason?: string): Promise<void> {
    const payload: EventPayload<"run.pause"> = reason === undefined ? {} : { reason };
    await this.bus.emit({ type: "run.pause", payload });
    await this.writer.sync();
  }

  async checkpoint(manager: CheckpointProvider, eventSeq = this.writer.nextSeq - 1): Promise<Checkpoint> {
    if (manager.runId !== this.id) throw new TraceInvariantError("Checkpoint manager belongs to a different run");
    await this.writer.sync();
    const checkpoint = await manager.create(eventSeq);
    await this.bus.emit({ type: "run.checkpoint", payload: { ...checkpoint } });
    await this.writer.sync();
    return checkpoint;
  }

  async end(status: "completed" | "failed" | "aborted", reason?: string): Promise<void> {
    const payload: EventPayload<"run.end"> = reason === undefined ? { status } : { status, reason };
    await this.bus.emit({ type: "run.end", payload });
    await this.writer.sync();
  }
}
