import type { KernelEvent } from "../kernel/events.ts";

/**
 * The deliberately small trace surface exposed to policies.
 *
 * Policies receive a reader instead of a mutable event collection so callers
 * can back it with an in-memory trace or an append-only trace file.
 */
export interface TraceReader {
  read(): readonly KernelEvent[] | Promise<readonly KernelEvent[]>;
}

export const EMPTY_TRACE_READER: TraceReader = Object.freeze({
  read: () => [],
});

export interface Policy<Ctx, Out> {
  readonly name: string;
  readonly version: string;
  decide(ctx: Ctx, trace: TraceReader): Out | Promise<Out>;
}

/** A reusable no-op for policy surfaces that only need to pass data through. */
export class NoopPolicy<Ctx, Out> implements Policy<Ctx, Out> {
  readonly name: string;
  readonly version: string;
  readonly #decide: (ctx: Ctx) => Out;

  constructor(name: string, decide: (ctx: Ctx) => Out, version = "0.1.0") {
    this.name = name;
    this.version = version;
    this.#decide = decide;
  }

  decide(ctx: Ctx, _trace: TraceReader): Out {
    return this.#decide(ctx);
  }
}
