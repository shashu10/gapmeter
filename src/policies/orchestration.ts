import type { Policy, TraceReader } from "./types.ts";

export const LEGACY_WORKSPACE_PROGRESS_STRATEGY = "git_tree_finalization_v1" as const;
export const VALIDATION_FINALIZATION_V2_STRATEGY = "git_tree_validation_finalization_v2" as const;
export const WORKSPACE_PROGRESS_STRATEGY = "git_tree_validation_recovery_finalization_v3" as const;

export type WorkspaceProgressStrategy =
  | typeof LEGACY_WORKSPACE_PROGRESS_STRATEGY
  | typeof VALIDATION_FINALIZATION_V2_STRATEGY
  | typeof WORKSPACE_PROGRESS_STRATEGY;

export interface WorkspaceProgressConfig {
  readonly strategy: WorkspaceProgressStrategy;
  readonly completionRequiresWorkspaceChange: boolean;
  readonly draftAfterNoProgressTurns: number;
  readonly draftAtUsdPct: number;
  readonly finalizeAtUsdPct: number;
  readonly reserveTurns: number;
  readonly maxFinalizationInterventions: number;
  readonly draftMaxTokens: number;
  readonly finalizeMaxTokens: number;
  /** v2/v3: bounded successful validation requests permitted after the latest mutation. */
  readonly validationTurnsAfterMutation?: number;
  /** v2/v3: output cap for the reserved response-only request. */
  readonly finalResponseMaxTokens?: number;
  /** v3 only: output cap for validation and validation-repair requests. */
  readonly validationMaxTokens?: number;
  /** v3 only: retries allowed after the first all-error validation tool turn. */
  readonly validationFailureRetries?: number;
  /** v3 only: retries allowed after an empty reserved completion response. */
  readonly emptyCompletionRetries?: number;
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
  readonly consecutiveValidationFailureTurns: number;
  readonly emptyCompletionRetriesUsed?: number;
  readonly finalizationInterventions: number;
  readonly workspaceDiffersFromBaseline: boolean;
  readonly baseMaxTokens?: number;
  readonly tools: readonly ProgressToolDescriptor[];
}

export interface OrchestrationPolicyDecision {
  readonly action: "continue" | "halt";
  readonly phase: "work" | "draft_required" | "validate" | "finalize" | "final_response";
  readonly reason?:
    | "no_progress"
    | "budget_reserve"
    | "turn_reserve"
    | "repeated_no_progress"
    | "post_mutation_validation"
    | "validation_failure_retry"
    | "validation_failure_exhausted"
    | "validation_complete"
    | "final_response_reserve";
  readonly control: string;
  readonly requestMaxTokens?: number;
  readonly offeredToolNames?: readonly string[];
  readonly toolChoice?: "required" | "none" | { readonly name: string };
  /** Present for v2/v3 decisions; omitted by v1 to preserve legacy replay. */
  readonly toolMode?: "auto" | "direct_write_required" | "validation_required" | "none";
  /** Present for v2 decisions; validation requests still available after the latest mutation. */
  readonly validationTurnsRemaining?: number;
  /** Present for v2 decisions; true exactly when this is the response-only request. */
  readonly finalResponseReserved?: boolean;
  /** Present for v2 decisions; routes a tool-free draft response through the reserved completion request. */
  readonly deferTextCompletionToFinalResponse?: boolean;
  /** v3: failed tool-only validation turns do not consume the success allowance. */
  readonly preserveValidationOnToolFailure?: boolean;
  /** v3: never dispatch tool calls from a provider response truncated at max_tokens. */
  readonly rejectTruncatedToolCalls?: boolean;
  /** v3: remaining bounded repair requests after an all-error validation turn. */
  readonly validationFailureRetriesRemaining?: number;
  /** v3: remaining bounded retries after an empty reserved completion. */
  readonly emptyCompletionRetriesRemaining?: number;
  /** v3: a response-only completion must contain non-whitespace text. */
  readonly requireNonEmptyTextCompletion?: boolean;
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
  if (
    config.strategy !== LEGACY_WORKSPACE_PROGRESS_STRATEGY
    && config.strategy !== VALIDATION_FINALIZATION_V2_STRATEGY
    && config.strategy !== WORKSPACE_PROGRESS_STRATEGY
  ) {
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
  if (
    config.strategy === VALIDATION_FINALIZATION_V2_STRATEGY
    || config.strategy === WORKSPACE_PROGRESS_STRATEGY
  ) {
    if (
      typeof config.validationTurnsAfterMutation !== "number"
      || !Number.isInteger(config.validationTurnsAfterMutation)
      || config.validationTurnsAfterMutation < 0
    ) {
      throw new RangeError("validationTurnsAfterMutation must be a non-negative integer for v2/v3");
    }
    if (
      typeof config.finalResponseMaxTokens !== "number"
      || !Number.isInteger(config.finalResponseMaxTokens)
      || config.finalResponseMaxTokens < 1
    ) {
      throw new RangeError("finalResponseMaxTokens must be a positive integer for v2/v3");
    }
  }
  if (config.strategy === WORKSPACE_PROGRESS_STRATEGY) {
    if (
      typeof config.validationMaxTokens !== "number"
      || !Number.isInteger(config.validationMaxTokens)
      || config.validationMaxTokens < 1
    ) {
      throw new RangeError("validationMaxTokens must be a positive integer for v3");
    }
    if (
      typeof config.validationFailureRetries !== "number"
      || !Number.isInteger(config.validationFailureRetries)
      || config.validationFailureRetries < 0
    ) {
      throw new RangeError("validationFailureRetries must be a non-negative integer for v3");
    }
    if (
      config.emptyCompletionRetries !== undefined
      && (
        !Number.isInteger(config.emptyCompletionRetries)
        || config.emptyCompletionRetries < 0
      )
    ) {
      throw new RangeError("emptyCompletionRetries must be a non-negative integer for v3");
    }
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
    if (this.#config.strategy === LEGACY_WORKSPACE_PROGRESS_STRATEGY) {
      return this.#decideLegacy(ctx);
    }
    if (this.#config.strategy === VALIDATION_FINALIZATION_V2_STRATEGY) {
      return this.#decideV2(ctx);
    }
    return this.#decideV3(ctx);
  }

  #decideLegacy(ctx: OrchestrationPolicyContext): OrchestrationPolicyDecision {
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

  #decideV2(ctx: OrchestrationPolicyContext): OrchestrationPolicyDecision {
    const validationAllowance = this.#config.validationTurnsAfterMutation!;
    const finalResponseMaxTokens = this.#config.finalResponseMaxTokens!;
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
        toolMode: "none",
        validationTurnsRemaining: validationAllowance,
        finalResponseReserved: false,
        rejectTextCompletion: true,
        countsAsFinalizationIntervention: false,
        haltReason: `No persistent workspace change after ${ctx.finalizationInterventions} required finalization attempts`,
      };
    }

    if (ctx.workspaceDiffersFromBaseline) {
      const validationTurnsRemaining = Math.max(
        0,
        validationAllowance - ctx.consecutiveNoProgressTurns,
      );
      if (remainingTurns === 1 || ctx.consecutiveNoProgressTurns > validationAllowance) {
        return {
          action: "continue",
          phase: "final_response",
          reason: "final_response_reserve",
          control: `${status}\nFINAL RESPONSE REQUIRED: tools are disabled. Give a concise completion response summarizing the result and any bounded validation performed; do not begin or propose new work.`,
          requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, finalResponseMaxTokens),
          offeredToolNames: [],
          toolChoice: "none",
          toolMode: "none",
          validationTurnsRemaining,
          finalResponseReserved: true,
          deferTextCompletionToFinalResponse: false,
          rejectTextCompletion: false,
          countsAsFinalizationIntervention: false,
        };
      }

      if (ctx.consecutiveNoProgressTurns < validationAllowance) {
        return {
          action: "continue",
          phase: "validate",
          reason: "post_mutation_validation",
          control: `${status}\nVALIDATION REQUIRED: run one bounded validation or inspect the changed deliverable, fix any critical issue you find, and avoid opening new exploratory branches.`,
          requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, this.#config.finalizeMaxTokens),
          toolMode: "auto",
          validationTurnsRemaining,
          finalResponseReserved: false,
          deferTextCompletionToFinalResponse: true,
          rejectTextCompletion: false,
          countsAsFinalizationIntervention: false,
        };
      }

      return {
        action: "continue",
        phase: "finalize",
        reason: "validation_complete",
        control: `${status}\nFINALIZATION REQUIRED: the validation allowance is complete. Apply only a known critical correction if needed, then finish; do not begin new exploratory validation.`,
        requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, this.#config.finalizeMaxTokens),
        toolMode: "auto",
        validationTurnsRemaining,
        finalResponseReserved: false,
        deferTextCompletionToFinalResponse: true,
        rejectTextCompletion: false,
        countsAsFinalizationIntervention: false,
      };
    }

    const turnReserve = remainingTurns === 1 || remainingTurns <= this.#config.reserveTurns;
    const finalBudget = utilization >= this.#config.finalizeAtUsdPct;
    const draftBudget = utilization >= this.#config.draftAtUsdPct;
    const noProgress = ctx.consecutiveNoProgressTurns >= this.#config.draftAfterNoProgressTurns;
    let phase: OrchestrationPolicyDecision["phase"] = "work";
    let reason: OrchestrationPolicyDecision["reason"];
    if (ctx.finalizationInterventions > 0 || finalBudget || turnReserve) {
      phase = "finalize";
      reason = turnReserve ? "turn_reserve" : finalBudget ? "budget_reserve" : "no_progress";
    } else if (noProgress || draftBudget) {
      phase = "draft_required";
      reason = noProgress ? "no_progress" : "budget_reserve";
    }

    const directWrites = ctx.tools.filter((tool) => tool.progressRole === "direct_workspace_write");
    const workspaceWrites = ctx.tools.filter((tool) => tool.progressRole !== "none");
    const forcedDraft = phase !== "work";
    const offered = forcedDraft
      ? (directWrites.length > 0 ? directWrites : workspaceWrites)
      : ctx.tools;
    const preferredWrite = directWrites.find((tool) => tool.name === "write_file") ?? directWrites[0];
    const toolChoice = forcedDraft
      ? (preferredWrite === undefined ? "required" as const : { name: preferredWrite.name })
      : undefined;
    const phaseInstruction = phase === "work"
      ? "Continue the task, but keep required workspace deliverables ahead of optional exploration."
      : "FINALIZATION REQUIRED: stop scratch-only investigation and create or update the smallest viable requested deliverable in the workspace now. Use the forced write tool for the actual deliverable, not a disposable test file; validation can follow after a persistent draft exists.";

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
      toolMode: forcedDraft ? "direct_write_required" : "auto",
      validationTurnsRemaining: validationAllowance,
      finalResponseReserved: false,
      deferTextCompletionToFinalResponse: false,
      rejectTextCompletion: this.#config.completionRequiresWorkspaceChange,
      countsAsFinalizationIntervention: forcedDraft,
    };
  }

  #decideV3(ctx: OrchestrationPolicyContext): OrchestrationPolicyDecision {
    const validationAllowance = this.#config.validationTurnsAfterMutation!;
    const validationFailureRetries = this.#config.validationFailureRetries!;
    const validationMaxTokens = this.#config.validationMaxTokens!;
    const finalResponseMaxTokens = this.#config.finalResponseMaxTokens!;
    const remainingTurns = Math.max(0, ctx.maxTurns - ctx.turn + 1);
    const validationTurnsRemaining = Math.max(
      0,
      validationAllowance - ctx.consecutiveNoProgressTurns,
    );
    const validationFailureRetriesRemaining = ctx.consecutiveValidationFailureTurns === 0
      ? validationFailureRetries
      : Math.max(0, validationFailureRetries - ctx.consecutiveValidationFailureTurns + 1);
    const emptyCompletionRetriesRemaining = this.#config.emptyCompletionRetries === undefined
      ? undefined
      : Math.max(
          0,
          this.#config.emptyCompletionRetries - (ctx.emptyCompletionRetriesUsed ?? 0),
        );
    const recoveryFields = {
      preserveValidationOnToolFailure: true,
      rejectTruncatedToolCalls: true,
      validationFailureRetriesRemaining,
      ...(emptyCompletionRetriesRemaining === undefined
        ? {}
        : { emptyCompletionRetriesRemaining }),
      requireNonEmptyTextCompletion: false,
    } as const;

    // Before the first persistent mutation, v3 retains v2's exact draft forcing
    // and only adds the recorded recovery contract used by AgentRunner.
    if (!ctx.workspaceDiffersFromBaseline) {
      return { ...this.#decideV2(ctx), ...recoveryFields };
    }

    const status = [
      `Turn ${ctx.turn} of ${ctx.maxTurns}; ${remainingTurns} request(s) remain including this one.`,
      spendText(ctx.runUsd, ctx.maxUsd),
      "Persistent workspace change from the run baseline: yes.",
      `Consecutive validation tool failures: ${ctx.consecutiveValidationFailureTurns}.`,
    ].join(" ");

    if (ctx.consecutiveValidationFailureTurns > validationFailureRetries) {
      return {
        action: "halt",
        phase: "validate",
        reason: "validation_failure_exhausted",
        control: status,
        toolMode: "none",
        validationTurnsRemaining,
        finalResponseReserved: false,
        deferTextCompletionToFinalResponse: false,
        ...recoveryFields,
        rejectTextCompletion: true,
        countsAsFinalizationIntervention: false,
        haltReason: `Validation produced no successful tool result for ${ctx.consecutiveValidationFailureTurns} consecutive turns`,
      };
    }

    if (ctx.consecutiveValidationFailureTurns > 0) {
      if (remainingTurns <= 1 || ctx.tools.length === 0) {
        return {
          action: "halt",
          phase: "validate",
          reason: "validation_failure_exhausted",
          control: status,
          toolMode: "none",
          validationTurnsRemaining,
          finalResponseReserved: false,
          deferTextCompletionToFinalResponse: false,
          ...recoveryFields,
          rejectTextCompletion: true,
          countsAsFinalizationIntervention: false,
          haltReason: remainingTurns <= 1
            ? "No turn remains to repair the failed validation tool call"
            : "No tool is available to repair the failed validation tool call",
        };
      }
      return {
        action: "continue",
        phase: "validate",
        reason: "validation_failure_retry",
        control: `${status}\nVALIDATION REPAIR REQUIRED: the prior validation produced no successful tool result and did not consume the validation allowance. Issue exactly one compact, schema-valid tool call now. Do not spend tokens narrating or exploring before the call. If the deliverable is wrong, correct it; otherwise run the smallest decisive validation using the task's exact interface and executable assertions that exit nonzero on any mismatch. Printed observations alone do not count.`,
        requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, validationMaxTokens),
        toolChoice: "required",
        toolMode: "validation_required",
        validationTurnsRemaining,
        finalResponseReserved: false,
        deferTextCompletionToFinalResponse: true,
        ...recoveryFields,
        rejectTextCompletion: false,
        countsAsFinalizationIntervention: false,
      };
    }

    if (
      remainingTurns <= (emptyCompletionRetriesRemaining ?? 0) + 1
      || ctx.consecutiveNoProgressTurns > validationAllowance
    ) {
      return {
        action: "continue",
        phase: "final_response",
        reason: "final_response_reserve",
        control: `${status}\nFINAL RESPONSE REQUIRED: tools are disabled. Give a concise, non-empty completion response summarizing the result and the bounded validation performed; do not begin or propose new work.`,
        requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, finalResponseMaxTokens),
        offeredToolNames: [],
        toolChoice: "none",
        toolMode: "none",
        validationTurnsRemaining,
        finalResponseReserved: true,
        deferTextCompletionToFinalResponse: false,
        ...recoveryFields,
        requireNonEmptyTextCompletion: true,
        rejectTextCompletion: false,
        countsAsFinalizationIntervention: false,
      };
    }

    if (ctx.consecutiveNoProgressTurns < validationAllowance) {
      return {
        action: "continue",
        phase: "validate",
        reason: "post_mutation_validation",
        control: `${status}\nVALIDATION REQUIRED: re-read the original task and verify each explicitly requested deliverable exists at its requested path. Scratch files, self-authored tests, and other auxiliary artifacts do not satisfy a deliverable requirement. Exercise the exact interface named by the task with executable assertions over exact expected values, types, shapes, and ordering; the command must exit nonzero on any mismatch. A script that only prints observations does not count. Issue one compact validation or correction tool call before explaining anything.`,
        requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, validationMaxTokens),
        ...(ctx.tools.length === 0 ? {} : { toolChoice: "required" as const }),
        toolMode: ctx.tools.length === 0 ? "auto" : "validation_required",
        validationTurnsRemaining,
        finalResponseReserved: false,
        deferTextCompletionToFinalResponse: true,
        ...recoveryFields,
        rejectTextCompletion: false,
        countsAsFinalizationIntervention: false,
      };
    }

    return {
      action: "continue",
      phase: "finalize",
      reason: "validation_complete",
      control: `${status}\nFINALIZATION REQUIRED: at least one bounded validation succeeded; reconcile the final workspace against the original task. Do not count a scratch file, self-authored test, or other auxiliary artifact as a requested deliverable. Apply only a known critical correction if needed, then finish; do not begin new exploratory validation.`,
      requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, validationMaxTokens),
      toolMode: "auto",
      validationTurnsRemaining,
      finalResponseReserved: false,
      deferTextCompletionToFinalResponse: true,
      ...recoveryFields,
      rejectTextCompletion: false,
      countsAsFinalizationIntervention: false,
    };
  }
}
