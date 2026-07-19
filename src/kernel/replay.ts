import { canonicalJson } from "./canonical.ts";
import type { EventPayload, EventType, KernelEvent } from "./events.ts";
import { semanticEvent, validateTrace } from "./trace.ts";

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
