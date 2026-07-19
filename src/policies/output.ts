import type { Policy, TraceReader } from "./types.ts";

export interface OutputPolicyContext {
  readonly output: string;
}

export interface OutputPolicyDecision {
  readonly output: string;
}

export type OutputPolicy = Policy<OutputPolicyContext, OutputPolicyDecision>;

export class NoopOutputPolicy implements OutputPolicy {
  readonly name = "output.noop";
  readonly version = "0.1.0";

  decide(ctx: OutputPolicyContext, _trace: TraceReader): OutputPolicyDecision {
    return { output: ctx.output };
  }
}
