import type { Policy, TraceReader } from "./types.ts";

export interface GenerationPolicyContext {
  readonly params: Readonly<Record<string, unknown>>;
}

export interface GenerationPolicyDecision {
  readonly params: Readonly<Record<string, unknown>>;
}

export type GenerationPolicy = Policy<GenerationPolicyContext, GenerationPolicyDecision>;

export class NoopGenerationPolicy implements GenerationPolicy {
  readonly name = "generation.noop";
  readonly version = "0.1.0";

  decide(ctx: GenerationPolicyContext, _trace: TraceReader): GenerationPolicyDecision {
    return { params: ctx.params };
  }
}
