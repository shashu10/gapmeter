import type { Policy, TraceReader } from "./types.ts";

export interface OrchestrationPolicyContext {
  readonly turn: number;
  readonly stopReason?: string;
}

export interface OrchestrationPolicyDecision {
  /** A no-op delegates stop-condition handling to the kernel loop. */
  readonly action: "defer";
}

export type OrchestrationPolicy = Policy<OrchestrationPolicyContext, OrchestrationPolicyDecision>;

export class NoopOrchestrationPolicy implements OrchestrationPolicy {
  readonly name = "orchestration.noop";
  readonly version = "0.1.0";

  decide(_ctx: OrchestrationPolicyContext, _trace: TraceReader): OrchestrationPolicyDecision {
    return { action: "defer" };
  }
}
