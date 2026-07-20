import type { Policy, TraceReader } from "./types.ts";

export const WORKSPACE_PROGRESS_STRATEGY = "git_tree_finalization_v1" as const;

export interface WorkspaceProgressConfig {
  readonly strategy: typeof WORKSPACE_PROGRESS_STRATEGY;
  readonly completionRequiresWorkspaceChange: boolean;
  readonly draftAfterNoProgressTurns: number;
  readonly draftAtUsdPct: number;
  readonly finalizeAtUsdPct: number;
  readonly reserveTurns: number;
  readonly maxFinalizationInterventions: number;
  readonly draftMaxTokens: number;
  readonly finalizeMaxTokens: number;
}

export interface ProgressToolDescriptor {
  readonly name: string;
  readonly progressRole: "none" | "possible_workspace_write" | "direct_workspace_write";
}

export interface OrchestrationPolicyContext {
  readonly turn: number;
  readonly maxTurns: number;
  readonly runUsd: number;
  readonly maxUsd?: number;
  readonly consecutiveNoProgressTurns: number;
  readonly finalizationInterventions: number;
  readonly workspaceDiffersFromBaseline: boolean;
  readonly baseMaxTokens?: number;
  readonly tools: readonly ProgressToolDescriptor[];
}

export interface OrchestrationPolicyDecision {
  readonly action: "continue" | "halt";
  readonly phase: "work" | "draft_required" | "finalize";
  readonly reason?: "no_progress" | "budget_reserve" | "turn_reserve" | "repeated_no_progress";
  readonly control: string;
  readonly requestMaxTokens?: number;
  readonly offeredToolNames?: readonly string[];
  readonly toolChoice?: "required" | "none" | { readonly name: string };
  readonly rejectTextCompletion: boolean;
  readonly countsAsFinalizationIntervention: boolean;
  readonly haltReason?: string;
}

export type OrchestrationPolicy = Policy<OrchestrationPolicyContext, OrchestrationPolicyDecision>;

export class NoopOrchestrationPolicy implements OrchestrationPolicy {
  readonly name = "orchestration.noop";
  readonly version = "0.1.0";

  decide(ctx: OrchestrationPolicyContext, _trace: TraceReader): OrchestrationPolicyDecision {
    return {
      action: "continue",
      phase: "work",
      control: `Turn ${ctx.turn} of ${ctx.maxTurns}.`,
      rejectTextCompletion: false,
      countsAsFinalizationIntervention: false,
    };
  }
}

function assertRatio(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0 || value > 1) {
    throw new RangeError(`${name} must be in (0, 1]`);
  }
}

function validateConfig(config: WorkspaceProgressConfig): void {
  if (config.strategy !== WORKSPACE_PROGRESS_STRATEGY) {
    throw new TypeError(`Unsupported orchestration strategy: ${String(config.strategy)}`);
  }
  for (const [name, value] of [
    ["draftAfterNoProgressTurns", config.draftAfterNoProgressTurns],
    ["reserveTurns", config.reserveTurns],
    ["maxFinalizationInterventions", config.maxFinalizationInterventions],
  ] as const) {
    if (!Number.isInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
  }
  for (const [name, value] of [
    ["draftMaxTokens", config.draftMaxTokens],
    ["finalizeMaxTokens", config.finalizeMaxTokens],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
  }
  assertRatio("draftAtUsdPct", config.draftAtUsdPct);
  assertRatio("finalizeAtUsdPct", config.finalizeAtUsdPct);
  if (config.draftAtUsdPct > config.finalizeAtUsdPct) {
    throw new RangeError("draftAtUsdPct must not exceed finalizeAtUsdPct");
  }
}

function clampMaxTokens(base: number | undefined, cap: number): number {
  return Math.min(base ?? cap, cap);
}

function spendText(runUsd: number, maxUsd: number | undefined): string {
  if (maxUsd === undefined) return `Spend recorded: $${runUsd.toFixed(6)}.`;
  return `Spend recorded: $${runUsd.toFixed(6)} of $${maxUsd.toFixed(2)}.`;
}

export class WorkspaceProgressOrchestrationPolicy implements OrchestrationPolicy {
  readonly name = "orchestration.workspace_progress";
  readonly version = "0.1.0";
  readonly #config: WorkspaceProgressConfig;

  constructor(config: WorkspaceProgressConfig) {
    validateConfig(config);
    this.#config = { ...config };
  }

  decide(ctx: OrchestrationPolicyContext, _trace: TraceReader): OrchestrationPolicyDecision {
    const remainingTurns = Math.max(0, ctx.maxTurns - ctx.turn + 1);
    const utilization = ctx.maxUsd === undefined || ctx.maxUsd === 0
      ? (ctx.runUsd > 0 ? Number.POSITIVE_INFINITY : 0)
      : ctx.runUsd / ctx.maxUsd;
    const status = [
      `Turn ${ctx.turn} of ${ctx.maxTurns}; ${remainingTurns} request(s) remain including this one.`,
      spendText(ctx.runUsd, ctx.maxUsd),
      `Persistent workspace change from the run baseline: ${ctx.workspaceDiffersFromBaseline ? "yes" : "no"}.`,
    ].join(" ");

    if (
      this.#config.completionRequiresWorkspaceChange
      && !ctx.workspaceDiffersFromBaseline
      && ctx.finalizationInterventions >= this.#config.maxFinalizationInterventions
    ) {
      return {
        action: "halt",
        phase: "finalize",
        reason: "repeated_no_progress",
        control: status,
        rejectTextCompletion: true,
        countsAsFinalizationIntervention: false,
        haltReason: `No persistent workspace change after ${ctx.finalizationInterventions} required finalization attempts`,
      };
    }

    const turnReserve = remainingTurns <= this.#config.reserveTurns;
    const finalBudget = utilization >= this.#config.finalizeAtUsdPct;
    const draftBudget = utilization >= this.#config.draftAtUsdPct;
    const noProgress = ctx.consecutiveNoProgressTurns >= this.#config.draftAfterNoProgressTurns;
    let phase: OrchestrationPolicyDecision["phase"] = "work";
    let reason: OrchestrationPolicyDecision["reason"];
    if (ctx.workspaceDiffersFromBaseline) {
      if (turnReserve || finalBudget) {
        phase = "finalize";
        reason = turnReserve ? "turn_reserve" : "budget_reserve";
      }
    } else if (ctx.finalizationInterventions > 0 || finalBudget || turnReserve) {
      phase = "finalize";
      reason = turnReserve ? "turn_reserve" : finalBudget ? "budget_reserve" : "no_progress";
    } else if (noProgress || draftBudget) {
      phase = "draft_required";
      reason = noProgress ? "no_progress" : "budget_reserve";
    }

    const directWrites = ctx.tools.filter((tool) => tool.progressRole === "direct_workspace_write");
    const workspaceWrites = ctx.tools.filter((tool) => tool.progressRole !== "none");
    const forcedDraft = !ctx.workspaceDiffersFromBaseline && phase !== "work";
    const offered = forcedDraft
      ? (directWrites.length > 0 ? directWrites : workspaceWrites)
      : ctx.tools;
    const preferredWrite = directWrites.find((tool) => tool.name === "write_file") ?? directWrites[0];
    const toolChoice = forcedDraft
      ? (preferredWrite === undefined ? "required" as const : { name: preferredWrite.name })
      : undefined;
    const phaseInstruction = phase === "work"
      ? "Continue the task, but keep required workspace deliverables ahead of optional exploration."
      : forcedDraft
        ? "FINALIZATION REQUIRED: stop scratch-only investigation and create or update the smallest viable requested deliverable in the workspace now. Use the forced write tool for the actual deliverable, not a disposable test file; validation can follow after a persistent draft exists."
        : "FINALIZATION REQUIRED: the workspace has changed. Stop opening new exploratory branches; inspect the required deliverables, run at most one bounded validation, fix critical issues, and finish.";

    return {
      action: "continue",
      phase,
      ...(reason === undefined ? {} : { reason }),
      control: `${status}\n${phaseInstruction}`,
      requestMaxTokens: phase === "work"
        ? ctx.baseMaxTokens
        : clampMaxTokens(
            ctx.baseMaxTokens,
            phase === "draft_required" ? this.#config.draftMaxTokens : this.#config.finalizeMaxTokens,
          ),
      ...(forcedDraft && offered.length > 0 ? { offeredToolNames: offered.map((tool) => tool.name) } : {}),
      ...(toolChoice === undefined ? {} : { toolChoice }),
      rejectTextCompletion: this.#config.completionRequiresWorkspaceChange && !ctx.workspaceDiffersFromBaseline,
      countsAsFinalizationIntervention: forcedDraft,
    };
  }
}
