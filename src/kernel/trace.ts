import { appendFile, mkdir, open, readFile, truncate } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createId } from "./id.ts";
import {
  SCHEMA_VERSION,
  parseEventPayload,
  parseKernelEvent,
  type Cost,
  type EventPayload,
  type EventType,
  type KernelEvent,
  type SideEffect,
} from "./events.ts";

export class TraceInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceInvariantError";
  }
}

export interface AppendEvent<T extends EventType> {
  type: T;
  payload: EventPayload<T>;
  cost?: Cost;
  sideEffect?: SideEffect;
}

export interface ReadTraceOptions {
  repairTornTail?: boolean;
}

export function semanticEvent(event: KernelEvent): Pick<KernelEvent, "seq" | "type" | "payload" | "cost" | "sideEffect"> {
  const projection: Pick<KernelEvent, "seq" | "type" | "payload" | "cost" | "sideEffect"> = {
    seq: event.seq,
    type: event.type,
    payload: event.payload,
    sideEffect: event.sideEffect,
  };
  if (event.cost !== undefined) projection.cost = event.cost;
  return projection;
}

export function validateTrace(events: readonly KernelEvent[]): void {
  if (events.length === 0) return;
  const runId = events[0]?.runId;
  const parentRunId = events[0]?.parentRunId;
  let ended = false;

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event) throw new TraceInvariantError(`Missing event at index ${index}`);
    if (event.seq !== index) throw new TraceInvariantError(`Expected seq ${index}, received ${event.seq}`);
    if (event.runId !== runId) throw new TraceInvariantError("A trace cannot contain mixed run IDs");
    if (event.parentRunId !== parentRunId) throw new TraceInvariantError("A trace cannot contain mixed parent run IDs");
    if (index === 0 && event.type !== "run.start") throw new TraceInvariantError("The first event must be run.start");
    if (index > 0 && event.type === "run.start") throw new TraceInvariantError("A trace can contain only one run.start");
    if (ended) throw new TraceInvariantError("No events may follow run.end");
    if (event.type === "run.end") ended = true;
  }
}

export async function readTraceFile(path: string, options: ReadTraceOptions = {}): Promise<KernelEvent[]> {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(path));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }

  const finalNewline = bytes.lastIndexOf(0x0a);
  const hasTornTail = bytes.byteLength > 0 && finalNewline !== bytes.byteLength - 1;
  const committed = hasTornTail ? bytes.slice(0, finalNewline + 1) : bytes;

  if (hasTornTail && options.repairTornTail) {
    await truncate(path, committed.byteLength);
  }

  const text = new TextDecoder().decode(committed);
  const events = text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line, index) => {
      try {
        return parseKernelEvent(JSON.parse(line));
      } catch (error) {
        throw new TraceInvariantError(`Invalid trace line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

  validateTrace(events);
  return events;
}

export class TraceWriter {
  readonly path: string;
  readonly runId: string;
  readonly parentRunId?: string;
  readonly #clock: () => Date;
  #nextSeq: number;
  #ended: boolean;
  #appendFailure?: Error;
  #tail: Promise<void> = Promise.resolve();

  private constructor(options: {
    path: string;
    runId: string;
    parentRunId?: string;
    clock?: () => Date;
    nextSeq: number;
    ended: boolean;
  }) {
    this.path = options.path;
    this.runId = options.runId;
    this.parentRunId = options.parentRunId;
    this.#clock = options.clock ?? (() => new Date());
    this.#nextSeq = options.nextSeq;
    this.#ended = options.ended;
  }

  static async create(options: {
    traceDirectory: string;
    runId: string;
    parentRunId?: string;
    clock?: () => Date;
  }): Promise<TraceWriter> {
    const path = join(options.traceDirectory, `${options.runId}.jsonl`);
    await mkdir(dirname(path), { recursive: true });
    const handle = await open(path, "wx");
    await handle.close();
    return new TraceWriter({ ...options, path, nextSeq: 0, ended: false });
  }

  static async reopen(options: { path: string; clock?: () => Date; repairTornTail?: boolean }): Promise<TraceWriter> {
    const events = await readTraceFile(options.path, { repairTornTail: options.repairTornTail ?? true });
    if (events.length === 0) throw new TraceInvariantError("Cannot reopen an empty trace without a run ID");
    const first = events[0];
    if (!first) throw new TraceInvariantError("Trace has no first event");
    return new TraceWriter({
      path: options.path,
      runId: first.runId,
      parentRunId: first.parentRunId,
      clock: options.clock,
      nextSeq: events.length,
      ended: events.at(-1)?.type === "run.end",
    });
  }

  get nextSeq(): number {
    return this.#nextSeq;
  }

  get ended(): boolean {
    return this.#ended;
  }

  append<T extends EventType>(input: AppendEvent<T>): Promise<KernelEvent<EventPayload<T>>> {
    const operation = this.#tail.then(async () => {
      if (this.#appendFailure !== undefined) {
        throw new TraceInvariantError(`Trace writer requires reopen after append failure: ${this.#appendFailure.message}`);
      }
      if (this.#ended) throw new TraceInvariantError("Cannot append after run.end");
      if (this.#nextSeq === 0 && input.type !== "run.start") throw new TraceInvariantError("The first event must be run.start");
      if (this.#nextSeq > 0 && input.type === "run.start") throw new TraceInvariantError("run.start already exists");

      const payload = parseEventPayload(input.type, input.payload);
      const event: KernelEvent<EventPayload<T>> = {
        schemaVersion: SCHEMA_VERSION,
        id: createId(),
        runId: this.runId,
        seq: this.#nextSeq,
        ts: this.#clock().toISOString(),
        type: input.type,
        payload,
        sideEffect: input.sideEffect ?? "none",
      };
      if (this.parentRunId !== undefined) event.parentRunId = this.parentRunId;
      if (input.cost !== undefined) event.cost = input.cost;

      try {
        await appendFile(this.path, `${JSON.stringify(event)}\n`, "utf8");
      } catch (error) {
        this.#appendFailure = error instanceof Error ? error : new Error(String(error));
        throw error;
      }
      this.#nextSeq += 1;
      if (input.type === "run.end") this.#ended = true;
      return event;
    });

    this.#tail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async sync(): Promise<void> {
    await this.#tail;
    if (this.#appendFailure !== undefined) {
      throw new TraceInvariantError(`Trace writer requires reopen after append failure: ${this.#appendFailure.message}`);
    }
    const handle = await open(this.path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
