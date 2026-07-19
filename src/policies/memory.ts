import type { Policy, TraceReader } from "./types.ts";

export interface MemoryPolicyContext {
  readonly candidates: readonly unknown[];
}

export interface MemoryPolicyDecision {
  readonly writes: readonly never[];
}

export type MemoryPolicy = Policy<MemoryPolicyContext, MemoryPolicyDecision>;

export class NoopMemoryPolicy implements MemoryPolicy {
  readonly name = "memory.noop";
  readonly version = "0.1.0";

  decide(_ctx: MemoryPolicyContext, _trace: TraceReader): MemoryPolicyDecision {
    return { writes: [] };
  }
}
