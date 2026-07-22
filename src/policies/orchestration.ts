import type { Policy, TraceReader } from "./types.ts";

export const LEGACY_WORKSPACE_PROGRESS_STRATEGY = "git_tree_finalization_v1" as const;
export const VALIDATION_FINALIZATION_V2_STRATEGY = "git_tree_validation_finalization_v2" as const;
export const VALIDATION_RECOVERY_V3_STRATEGY = "git_tree_validation_recovery_finalization_v3" as const;
export const VALIDATION_EVIDENCE_V4_STRATEGY = "git_tree_validation_evidence_recovery_finalization_v4" as const;
export const REQUESTED_DELIVERABLE_V5_STRATEGY =
  "requested_deliverable_affirmative_validation_finalization_v5" as const;
export const VERIFIED_COMPLETION_V6_STRATEGY = "requested_deliverable_verified_completion_v6" as const;
export const COMMAND_VALIDATION_V7_STRATEGY = "requested_deliverable_command_validation_v7" as const;
export const PATH_CONSTRAINED_V8_STRATEGY = "requested_path_constrained_validation_v8" as const;
export const POST_DRAFT_REWRITE_V9_STRATEGY = "requested_path_redraft_validation_v9" as const;
export const MATERIAL_DELIVERABLE_V10_STRATEGY = "material_requested_path_progress_v10" as const;
export const PERIODIC_MATERIAL_V11_STRATEGY = "periodic_material_requested_path_progress_v11" as const;
export const COMMENT_AWARE_V12_STRATEGY = "comment_aware_periodic_requested_path_progress_v12" as const;
export const TREE_VERIFIED_V13_STRATEGY = "tree_verified_periodic_requested_path_progress_v13" as const;
export const WORKSPACE_PROGRESS_STRATEGY = "guarded_material_requested_path_progress_v14" as const;
export const EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY =
  "evidence_preserving_completion_recovery_v15" as const;
export const SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY =
  "specification_anchored_multi_deliverable_v16" as const;
export const TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY =
  "truncation_resilient_completion_recovery_v17" as const;
export const INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY =
  "independent_post_mutation_validation_v18" as const;
export const ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY =
  "environment_blocked_validation_recovery_v19" as const;
export const CAPABILITY_AWARE_VALIDATION_V20_STRATEGY =
  "capability_aware_validation_recovery_v20" as const;

export type WorkspaceProgressStrategy =
  | typeof LEGACY_WORKSPACE_PROGRESS_STRATEGY
  | typeof VALIDATION_FINALIZATION_V2_STRATEGY
  | typeof VALIDATION_RECOVERY_V3_STRATEGY
  | typeof VALIDATION_EVIDENCE_V4_STRATEGY
  | typeof REQUESTED_DELIVERABLE_V5_STRATEGY
  | typeof VERIFIED_COMPLETION_V6_STRATEGY
  | typeof COMMAND_VALIDATION_V7_STRATEGY
  | typeof PATH_CONSTRAINED_V8_STRATEGY
  | typeof POST_DRAFT_REWRITE_V9_STRATEGY
  | typeof MATERIAL_DELIVERABLE_V10_STRATEGY
  | typeof PERIODIC_MATERIAL_V11_STRATEGY
  | typeof COMMENT_AWARE_V12_STRATEGY
  | typeof TREE_VERIFIED_V13_STRATEGY
  | typeof WORKSPACE_PROGRESS_STRATEGY
  | typeof EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
  | typeof SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
  | typeof TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
  | typeof INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
  | typeof ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
  | typeof CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;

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
  /** v3+: output cap for validation and validation-repair requests. */
  readonly validationMaxTokens?: number;
  /** v3+: retries allowed after the first rejected validation turn. */
  readonly validationFailureRetries?: number;
  /** v19: consecutive unavailable-runtime validation turns before an honest unvalidated completion. */
  readonly validationEnvironmentBlockLimit?: number;
  /** v20: extra dependency-recovery validation turns when the operator enabled a supporting capability. */
  readonly validationDependencyRecoveryTurns?: number;
  /** v3+: retries allowed after an empty reserved completion response. */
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
  readonly consecutiveValidationEnvironmentBlockTurns?: number;
  /** v20: the operator explicitly enabled a capability, currently network access, that can restore validation deps. */
  readonly validationDependencyRecoveryAvailable?: boolean;
  /** v20: dependency-recovery turns already consumed across the entire run. */
  readonly validationDependencyRecoveryTurnsUsed?: number;
  readonly emptyCompletionRetriesUsed?: number;
  readonly finalizationInterventions: number;
  readonly workspaceDiffersFromBaseline: boolean;
  /** v5: every explicitly requested workspace deliverable exists and differs from its baseline. */
  readonly requiredDeliverablesSatisfied?: boolean;
  /** v5: normalized workspace-relative paths extracted from explicit output instructions. */
  readonly requiredDeliverablePaths?: readonly string[];
  /** v6: a successful fail-loud validation occurred after the latest requested-deliverable write. */
  readonly affirmativeValidationCompleted?: boolean;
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
    | "validation_environment_blocked"
    | "validation_dependency_recovery"
    | "validation_complete"
    | "completion_recovery"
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
  /** v3/v4/v5: rejected validation turns do not consume the success allowance. */
  readonly preserveValidationOnToolFailure?: boolean;
  /** v3/v4/v5: never dispatch tool calls from a provider response truncated at max_tokens. */
  readonly rejectTruncatedToolCalls?: boolean;
  /** v3/v4/v5: remaining bounded repair requests after a rejected validation turn. */
  readonly validationFailureRetriesRemaining?: number;
  /** v3/v4/v5: remaining bounded retries after an empty reserved completion. */
  readonly emptyCompletionRetriesRemaining?: number;
  /** v3/v4/v5: a response-only completion must contain non-whitespace text. */
  readonly requireNonEmptyTextCompletion?: boolean;
  /** v4: successful validation-looking shell calls must contain decisive failure semantics. */
  readonly requireValidationEvidence?: boolean;
  /** v4: a final response that explicitly identifies unfinished work is rejected. */
  readonly rejectUnresolvedCompletion?: boolean;
  /** v5: a validation phase advances only after affirmative, fail-loud evidence. */
  readonly requireAffirmativeValidationEvidence?: boolean;
  /** v5: requested deliverables, when detectable, replace arbitrary workspace mutation as progress. */
  readonly requireRequestedDeliverables?: boolean;
  /** v5: investigation, proposed actions, and other non-completion responses are rejected. */
  readonly rejectIncompleteCompletion?: boolean;
  /** v6: completion text is rejected until a fail-loud validation succeeds. */
  readonly completionRequiresAffirmativeValidation?: boolean;
  /** v7: shell validators must be executable checks, not keywords in embedded data. */
  readonly requireCommandPositionValidationEvidence?: boolean;
  /** v8: direct-write path schemas are narrowed to missing explicit deliverables. */
  readonly constrainRequestedDeliverablePaths?: readonly string[];
  /** v10: placeholder-only and auxiliary mutations do not reset requested-output progress. */
  readonly requireMaterialRequestedDeliverableProgress?: boolean;
  /** v15: unresolved completion prose opens bounded tool recovery without invalidating prior validation. */
  readonly preserveValidationOnUnresolvedCompletion?: boolean;
  /** v16: preserve literal task identifiers and derive acceptance calls independently from the implementation. */
  readonly requireSpecificationAnchoredValidation?: boolean;
  /** v17: a truncated response-only completion may reopen bounded tool recovery around the preserved draft. */
  readonly recoverTruncatedFinalResponse?: boolean;
  /** v18: requested-deliverable mutation and acceptance validation must occur in separate tool turns. */
  readonly requireIndependentPostMutationValidation?: boolean;
  /** v18: present-progressive work announcements are not completion responses. */
  readonly rejectOngoingActionCompletion?: boolean;
  /** v19+: unavailable commands, dependencies, runtimes, and transient infrastructure are not assertion failures. */
  readonly classifyValidationEnvironmentBlockers?: boolean;
  /** v19: a bounded environment block may finish without claiming affirmative validation. */
  readonly allowUnvalidatedCompletionAfterEnvironmentBlock?: boolean;
  /** v20: workspace-jail/path-policy mistakes remain validation failures, not unavailable environments. */
  readonly excludePathPolicyValidationEnvironmentBlockers?: boolean;
  /** v20: bounded dependency recovery requests still available because an operator capability was advertised. */
  readonly validationDependencyRecoveryTurnsRemaining?: number;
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
    && config.strategy !== VALIDATION_RECOVERY_V3_STRATEGY
    && config.strategy !== VALIDATION_EVIDENCE_V4_STRATEGY
    && config.strategy !== REQUESTED_DELIVERABLE_V5_STRATEGY
    && config.strategy !== VERIFIED_COMPLETION_V6_STRATEGY
    && config.strategy !== COMMAND_VALIDATION_V7_STRATEGY
    && config.strategy !== PATH_CONSTRAINED_V8_STRATEGY
    && config.strategy !== POST_DRAFT_REWRITE_V9_STRATEGY
    && config.strategy !== MATERIAL_DELIVERABLE_V10_STRATEGY
    && config.strategy !== PERIODIC_MATERIAL_V11_STRATEGY
    && config.strategy !== COMMENT_AWARE_V12_STRATEGY
    && config.strategy !== TREE_VERIFIED_V13_STRATEGY
    && config.strategy !== WORKSPACE_PROGRESS_STRATEGY
    && config.strategy !== EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
    && config.strategy !== SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
    && config.strategy !== TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
    && config.strategy !== INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
    && config.strategy !== ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
    && config.strategy !== CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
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
    || config.strategy === VALIDATION_RECOVERY_V3_STRATEGY
    || config.strategy === VALIDATION_EVIDENCE_V4_STRATEGY
    || config.strategy === REQUESTED_DELIVERABLE_V5_STRATEGY
    || config.strategy === VERIFIED_COMPLETION_V6_STRATEGY
    || config.strategy === COMMAND_VALIDATION_V7_STRATEGY
    || config.strategy === PATH_CONSTRAINED_V8_STRATEGY
    || config.strategy === POST_DRAFT_REWRITE_V9_STRATEGY
    || config.strategy === MATERIAL_DELIVERABLE_V10_STRATEGY
    || config.strategy === PERIODIC_MATERIAL_V11_STRATEGY
    || config.strategy === COMMENT_AWARE_V12_STRATEGY
    || config.strategy === TREE_VERIFIED_V13_STRATEGY
    || config.strategy === WORKSPACE_PROGRESS_STRATEGY
    || config.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
    || config.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
    || config.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
    || config.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
    || config.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
    || config.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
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
  if (
    config.strategy === VALIDATION_RECOVERY_V3_STRATEGY
    || config.strategy === VALIDATION_EVIDENCE_V4_STRATEGY
    || config.strategy === REQUESTED_DELIVERABLE_V5_STRATEGY
    || config.strategy === VERIFIED_COMPLETION_V6_STRATEGY
    || config.strategy === COMMAND_VALIDATION_V7_STRATEGY
    || config.strategy === PATH_CONSTRAINED_V8_STRATEGY
    || config.strategy === POST_DRAFT_REWRITE_V9_STRATEGY
    || config.strategy === MATERIAL_DELIVERABLE_V10_STRATEGY
    || config.strategy === PERIODIC_MATERIAL_V11_STRATEGY
    || config.strategy === COMMENT_AWARE_V12_STRATEGY
    || config.strategy === TREE_VERIFIED_V13_STRATEGY
    || config.strategy === WORKSPACE_PROGRESS_STRATEGY
    || config.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
    || config.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
    || config.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
    || config.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
    || config.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
    || config.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
  ) {
    if (
      typeof config.validationMaxTokens !== "number"
      || !Number.isInteger(config.validationMaxTokens)
      || config.validationMaxTokens < 1
    ) {
      throw new RangeError("validationMaxTokens must be a positive integer for v3/v4/v5");
    }
    if (
      typeof config.validationFailureRetries !== "number"
      || !Number.isInteger(config.validationFailureRetries)
      || config.validationFailureRetries < 0
    ) {
      throw new RangeError("validationFailureRetries must be a non-negative integer for v3/v4/v5");
    }
    if (
      config.emptyCompletionRetries !== undefined
      && (
        !Number.isInteger(config.emptyCompletionRetries)
        || config.emptyCompletionRetries < 0
      )
    ) {
      throw new RangeError("emptyCompletionRetries must be a non-negative integer for v3/v4/v5");
    }
  }
  if (
    (
      config.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || config.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
    )
    && (
      typeof config.validationEnvironmentBlockLimit !== "number"
      || !Number.isInteger(config.validationEnvironmentBlockLimit)
      || config.validationEnvironmentBlockLimit < 1
    )
  ) {
    throw new RangeError("validationEnvironmentBlockLimit must be a positive integer for v19/v20");
  }
  if (
    config.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
    && (
      typeof config.validationDependencyRecoveryTurns !== "number"
      || !Number.isInteger(config.validationDependencyRecoveryTurns)
      || config.validationDependencyRecoveryTurns < 0
    )
  ) {
    throw new RangeError("validationDependencyRecoveryTurns must be a non-negative integer for v20");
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
    if (this.#config.strategy === VALIDATION_RECOVERY_V3_STRATEGY) {
      return this.#decideV3(ctx);
    }
    if (this.#config.strategy === VALIDATION_EVIDENCE_V4_STRATEGY) {
      return this.#decideV4(ctx);
    }
    if (this.#config.strategy === REQUESTED_DELIVERABLE_V5_STRATEGY) {
      return this.#decideV5(ctx);
    }
    if (this.#config.strategy === VERIFIED_COMPLETION_V6_STRATEGY) {
      return this.#decideV6(ctx);
    }
    if (this.#config.strategy === COMMAND_VALIDATION_V7_STRATEGY) {
      return {
        ...this.#decideV6(ctx),
        requireCommandPositionValidationEvidence: true,
      };
    }
    if (this.#config.strategy === PATH_CONSTRAINED_V8_STRATEGY) {
      return this.#decideV8(ctx);
    }
    if (this.#config.strategy === POST_DRAFT_REWRITE_V9_STRATEGY) {
      return this.#decideV9(ctx);
    }
    if (this.#config.strategy === MATERIAL_DELIVERABLE_V10_STRATEGY) {
      return {
        ...this.#decideV9(ctx),
        requireMaterialRequestedDeliverableProgress: true,
      };
    }
    const decision = this.#decideV11(ctx);
    const guardedDecision = (
      this.#config.strategy === WORKSPACE_PROGRESS_STRATEGY
      || this.#config.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
      || this.#config.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
      || this.#config.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
      || this.#config.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
      || this.#config.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#config.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
    )
      && decision.toolMode === "direct_write_required"
      ? {
          ...decision,
          control: `${decision.control}\nWRITE GUARD: a comment-only scratch note is not an implementation and will be rejected before it can replace the existing requested deliverable. Submit substantive deliverable content on this turn.`,
        }
      : decision;
    if (
      this.#config.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
      || this.#config.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
      || this.#config.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
      || this.#config.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
      || this.#config.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#config.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
    ) {
      const evidencePreservingDecision = this.#decideV15(ctx, guardedDecision);
      const specificationAnchoredDecision =
        this.#config.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
        || this.#config.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
        || this.#config.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
        || this.#config.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
        || this.#config.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
          ? this.#decideV16(evidencePreservingDecision)
          : evidencePreservingDecision;
      const truncationResilientDecision =
        this.#config.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
        || this.#config.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
        || this.#config.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
        || this.#config.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
        ? { ...specificationAnchoredDecision, recoverTruncatedFinalResponse: true }
        : specificationAnchoredDecision;
      const independentValidationDecision =
        this.#config.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
        || this.#config.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
        || this.#config.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
          ? this.#decideV18(truncationResilientDecision)
          : truncationResilientDecision;
      if (this.#config.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY) {
        return this.#decideV19(ctx, independentValidationDecision);
      }
      return this.#config.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY
        ? this.#decideV20(ctx, independentValidationDecision)
        : independentValidationDecision;
    }
    return guardedDecision;
  }

  #decideV16(baseDecision: OrchestrationPolicyDecision): OrchestrationPolicyDecision {
    const anchorsApply = baseDecision.action === "continue"
      && baseDecision.phase !== "final_response";
    return {
      ...baseDecision,
      control: anchorsApply
        ? `${baseDecision.control}\nSPECIFICATION ANCHOR: treat every literal public identifier, field or parameter name, path, version, port, command, and invocation in the original task as an immutable acceptance criterion. Copy their spelling exactly; do not rename or normalize them. Build validation calls independently from the original task text, not from generated code, schemas, stubs, or implementation choices.`
        : baseDecision.control,
      requireSpecificationAnchoredValidation: true,
    };
  }

  #decideV18(baseDecision: OrchestrationPolicyDecision): OrchestrationPolicyDecision {
    const validationControlApplies = baseDecision.action === "continue"
      && baseDecision.phase !== "final_response";
    return {
      ...baseDecision,
      control: validationControlApplies
        ? `${baseDecision.control}\nINDEPENDENT VALIDATION: a tool call that changes a requested deliverable cannot validate that same change. On a later turn, use a separate tool call that exercises the task's exact acceptance interface and exits nonzero on mismatch.`
        : baseDecision.control,
      requireIndependentPostMutationValidation: true,
      rejectOngoingActionCompletion: true,
    };
  }

  #decideV19(
    ctx: OrchestrationPolicyContext,
    baseDecision: OrchestrationPolicyDecision,
  ): OrchestrationPolicyDecision {
    const blockedTurns = ctx.consecutiveValidationEnvironmentBlockTurns ?? 0;
    const blockLimit = this.#config.validationEnvironmentBlockLimit!;
    const common = {
      classifyValidationEnvironmentBlockers: true,
    } as const;
    if (
      baseDecision.action !== "continue"
      || ctx.requiredDeliverablesSatisfied !== true
      || ctx.affirmativeValidationCompleted === true
      || ctx.consecutiveValidationFailureTurns > 0
      || blockedTurns < blockLimit
    ) {
      return { ...baseDecision, ...common };
    }

    const remainingTurns = Math.max(0, ctx.maxTurns - ctx.turn + 1);
    const paths = ctx.requiredDeliverablePaths ?? [];
    const deliverables = paths.length === 0 ? "the requested deliverable" : paths.join(", ");
    return {
      ...baseDecision,
      ...common,
      action: "continue",
      phase: "final_response",
      reason: "validation_environment_blocked",
      control: `Turn ${ctx.turn} of ${ctx.maxTurns}; ${remainingTurns} request(s) remain including this one. ${blockedTurns} consecutive validation attempts were blocked by unavailable commands, dependencies, runtimes, transient infrastructure, or tool policy rather than an acceptance mismatch.\nUNVALIDATED FINAL RESPONSE REQUIRED: tools are disabled. Give a concise past-tense summary of ${deliverables}. State that exact runtime validation was unavailable; do not claim that tests passed and do not begin more work.`,
      requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, this.#config.finalResponseMaxTokens!),
      offeredToolNames: [],
      toolChoice: "none",
      toolMode: "none",
      validationTurnsRemaining: 0,
      finalResponseReserved: true,
      deferTextCompletionToFinalResponse: false,
      requireNonEmptyTextCompletion: true,
      completionRequiresAffirmativeValidation: false,
      rejectIncompleteCompletion: true,
      rejectTextCompletion: false,
      countsAsFinalizationIntervention: false,
      allowUnvalidatedCompletionAfterEnvironmentBlock: true,
    };
  }

  #decideV20(
    ctx: OrchestrationPolicyContext,
    baseDecision: OrchestrationPolicyDecision,
  ): OrchestrationPolicyDecision {
    const blockedTurns = ctx.consecutiveValidationEnvironmentBlockTurns ?? 0;
    const blockLimit = this.#config.validationEnvironmentBlockLimit!;
    const bashAvailable = ctx.tools.some((tool) => tool.name === "bash");
    const recoveryAllowance = ctx.validationDependencyRecoveryAvailable === true && bashAvailable
      ? this.#config.validationDependencyRecoveryTurns!
      : 0;
    const recoveryTurnsUsed = ctx.validationDependencyRecoveryTurnsUsed ?? 0;
    const configuredRecoveryTurnsRemaining = Math.max(0, recoveryAllowance - recoveryTurnsUsed);
    const remainingRequests = Math.max(0, ctx.maxTurns - ctx.turn + 1);
    const recoveryTurnCapacity = Math.max(0, remainingRequests - 1);
    const recoveryTurnsRemaining = Math.min(configuredRecoveryTurnsRemaining, recoveryTurnCapacity);
    const common = {
      classifyValidationEnvironmentBlockers: true,
      excludePathPolicyValidationEnvironmentBlockers: true,
      validationDependencyRecoveryTurnsRemaining: recoveryTurnsRemaining,
    } as const;
    const eligible = baseDecision.action === "continue"
      && ctx.requiredDeliverablesSatisfied === true
      && ctx.affirmativeValidationCompleted !== true;
    const recoveryStarted = recoveryTurnsUsed > 0;
    const recoveryTriggered = recoveryStarted || blockedTurns >= blockLimit;
    const baseAllowsRecovery = baseDecision.finalResponseReserved !== true
      && baseDecision.toolMode !== "none";

    if (!eligible) return { ...baseDecision, ...common };

    if (recoveryTriggered && recoveryTurnsRemaining > 0 && baseAllowsRecovery) {
      const {
        offeredToolNames: _offeredToolNames,
        toolChoice: _toolChoice,
        ...recoveryBase
      } = baseDecision;
      return {
        ...recoveryBase,
        ...common,
        action: "continue",
        phase: "validate",
        reason: "validation_dependency_recovery",
        control: `Turn ${ctx.turn} of ${ctx.maxTurns}; ${remainingRequests} request(s) remain including this one. ${spendText(ctx.runUsd, ctx.maxUsd)} Dependency recovery has ${recoveryTurnsRemaining} bounded request(s) remaining including this one; one later request is reserved for a tool-free final response.\nDEPENDENCY RECOVERY: the operator explicitly advertised a supporting runtime or network capability. Use an installed dependency manager by name only if needed to restore the missing validation dependency, then run one focused fail-loud check. A large dependency bootstrap may set Bash timeout_ms as high as 600000. If only one recovery request remains, combine bootstrap and focused fail-loud validation in that tool call. Keep every filesystem path inside the workspace jail; path-policy violations are repairable command errors, not unavailable-runtime evidence.`,
        requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, this.#config.validationMaxTokens!),
        offeredToolNames: ["bash"],
        toolChoice: { name: "bash" },
        toolMode: "validation_required",
        validationTurnsRemaining: recoveryTurnsRemaining,
        finalResponseReserved: false,
        deferTextCompletionToFinalResponse: false,
        preserveValidationOnToolFailure: true,
        rejectTruncatedToolCalls: true,
        requireAffirmativeValidationEvidence: true,
        completionRequiresAffirmativeValidation: true,
        rejectTextCompletion: true,
        countsAsFinalizationIntervention: false,
      };
    }

    if (blockedTurns >= blockLimit && ctx.consecutiveValidationFailureTurns === 0) {
      const paths = ctx.requiredDeliverablePaths ?? [];
      const deliverables = paths.length === 0 ? "the requested deliverable" : paths.join(", ");
      return {
        ...baseDecision,
        ...common,
        action: "continue",
        phase: "final_response",
        reason: "validation_environment_blocked",
        control: `Turn ${ctx.turn} of ${ctx.maxTurns}; ${remainingRequests} request(s) remain including this one. ${blockedTurns} consecutive validation attempts were blocked by unavailable commands, dependencies, runtimes, or transient infrastructure rather than an acceptance mismatch.\nUNVALIDATED FINAL RESPONSE REQUIRED: tools are disabled. Give a concise past-tense summary of ${deliverables}. State that exact runtime validation was unavailable; do not claim that tests passed and do not begin more work.`,
        requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, this.#config.finalResponseMaxTokens!),
        offeredToolNames: [],
        toolChoice: "none",
        toolMode: "none",
        validationTurnsRemaining: 0,
        finalResponseReserved: true,
        deferTextCompletionToFinalResponse: false,
        requireNonEmptyTextCompletion: true,
        completionRequiresAffirmativeValidation: false,
        rejectIncompleteCompletion: true,
        rejectTextCompletion: false,
        countsAsFinalizationIntervention: false,
        allowUnvalidatedCompletionAfterEnvironmentBlock: true,
        validationDependencyRecoveryTurnsRemaining: 0,
      };
    }

    if (recoveryStarted && remainingRequests === 1) {
      const failureStatus = ctx.consecutiveValidationFailureTurns > 0
        ? "The latest acceptance validation failed."
        : "Dependency bootstrap completed, but affirmative acceptance validation did not.";
      return {
        ...baseDecision,
        ...common,
        action: "continue",
        phase: "final_response",
        reason: "final_response_reserve",
        control: `Turn ${ctx.turn} of ${ctx.maxTurns}; this is the reserved tool-free final response. ${failureStatus}\nFINAL RESPONSE REQUIRED: tools are disabled. Give a concise past-tense status summary, explicitly state that acceptance validation did not pass, and do not claim completion or begin more work.`,
        requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, this.#config.finalResponseMaxTokens!),
        offeredToolNames: [],
        toolChoice: "none",
        toolMode: "none",
        validationTurnsRemaining: 0,
        finalResponseReserved: true,
        deferTextCompletionToFinalResponse: false,
        requireNonEmptyTextCompletion: true,
        completionRequiresAffirmativeValidation: false,
        rejectIncompleteCompletion: false,
        rejectUnresolvedCompletion: false,
        rejectTextCompletion: false,
        countsAsFinalizationIntervention: false,
        validationDependencyRecoveryTurnsRemaining: 0,
      };
    }

    if (ctx.consecutiveValidationFailureTurns > 0 || blockedTurns < blockLimit) {
      return { ...baseDecision, ...common };
    }
    return { ...baseDecision, ...common };
  }

  #decideV15(
    ctx: OrchestrationPolicyContext,
    baseDecision: OrchestrationPolicyDecision,
  ): OrchestrationPolicyDecision {
    const truncationResilient =
      this.#config.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
      || this.#config.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
      || this.#config.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#config.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;
    const recoveryPending = ctx.requiredDeliverablesSatisfied === true
      && (ctx.affirmativeValidationCompleted === true || truncationResilient)
      && ctx.consecutiveValidationFailureTurns === 0
      && ctx.finalizationInterventions > 0;
    if (!recoveryPending) {
      return {
        ...baseDecision,
        preserveValidationOnUnresolvedCompletion: true,
      };
    }

    const remainingTurns = Math.max(0, ctx.maxTurns - ctx.turn + 1);
    const status = [
      `Turn ${ctx.turn} of ${ctx.maxTurns}; ${remainingTurns} request(s) remain including this one.`,
      spendText(ctx.runUsd, ctx.maxUsd),
      "Requested deliverables remain satisfied: yes.",
      ctx.affirmativeValidationCompleted === true
        ? "Prior affirmative validation remains valid because no requested deliverable changed."
        : "Existing workspace changes and prior tool evidence remain intact.",
      `Unresolved completion recoveries used: ${ctx.finalizationInterventions} of ${this.#config.maxFinalizationInterventions}.`,
    ].join(" ");

    if (ctx.finalizationInterventions > this.#config.maxFinalizationInterventions) {
      return {
        ...baseDecision,
        action: "halt",
        phase: "final_response",
        reason: "repeated_no_progress",
        control: status,
        offeredToolNames: [],
        toolChoice: "none",
        toolMode: "none",
        rejectTextCompletion: true,
        preserveValidationOnUnresolvedCompletion: true,
        haltReason:
          `Completion remained unresolved after ${ctx.finalizationInterventions} bounded recovery attempts`,
      };
    }

    const {
      offeredToolNames: _offeredToolNames,
      toolChoice: _toolChoice,
      ...recoveryBase
    } = baseDecision;
    return {
      ...recoveryBase,
      action: "continue",
      phase: "work",
      reason: "completion_recovery",
      control: `${status}\nCOMPLETION RECOVERY: the prior completion ${truncationResilient ? "was unresolved or truncated" : "named unfinished work"}. You have one bounded tool-enabled turn to address only that specific gap. Make a correction if needed, or run the smallest decisive missing check; do not rerun an already passing broad suite or invent a stronger stress test. If no workspace or tool action is necessary, give a clean past-tense final response now.`,
      requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, this.#config.validationMaxTokens!),
      toolMode: "auto",
      validationTurnsRemaining: 1,
      finalResponseReserved: false,
      deferTextCompletionToFinalResponse: false,
      requireNonEmptyTextCompletion: false,
      requireValidationEvidence: false,
      rejectUnresolvedCompletion: true,
      requireAffirmativeValidationEvidence: false,
      rejectIncompleteCompletion: true,
      completionRequiresAffirmativeValidation: false,
      rejectTextCompletion: false,
      countsAsFinalizationIntervention: false,
      preserveValidationOnUnresolvedCompletion: true,
    };
  }

  #decideV11(ctx: OrchestrationPolicyContext): OrchestrationPolicyDecision {
    const redraftThreshold = Math.max(3, this.#config.draftAfterNoProgressTurns * 3);
    const paths = ctx.requiredDeliverablePaths ?? [];
    const postDraftPressureApplies = ctx.requiredDeliverablesSatisfied === true
      && ctx.affirmativeValidationCompleted !== true
      && paths.length > 0
      && ctx.consecutiveNoProgressTurns >= redraftThreshold;
    const pressureTurn = postDraftPressureApplies
      && ctx.consecutiveNoProgressTurns % redraftThreshold === 0;
    if (pressureTurn) {
      return {
        ...this.#decideV9(ctx),
        requireMaterialRequestedDeliverableProgress: true,
      };
    }
    const decision = this.#decideV8(postDraftPressureApplies
      ? { ...ctx, consecutiveNoProgressTurns: 0 }
      : ctx);
    const turnsUntilPressure = postDraftPressureApplies
      ? redraftThreshold - (ctx.consecutiveNoProgressTurns % redraftThreshold)
      : undefined;
    return {
      ...decision,
      ...(turnsUntilPressure === undefined
        ? {}
        : {
            control: `${decision.control}\nBOUNDED WORK WINDOW: inspect or implement now; a substantive update to ${paths.join(", ")} will be required again in ${turnsUntilPressure} turn(s). Placeholder-only and auxiliary writes do not reset this window.`,
          }),
      requireMaterialRequestedDeliverableProgress: true,
    };
  }

  #decideV8(ctx: OrchestrationPolicyContext): OrchestrationPolicyDecision {
    const missingExplicitDeliverable = ctx.requiredDeliverablesSatisfied === false
      && (ctx.requiredDeliverablePaths?.length ?? 0) > 0;
    const decision = this.#decideV6(missingExplicitDeliverable
      ? {
          ...ctx,
          finalizationInterventions: Math.min(
            ctx.finalizationInterventions,
            Math.max(0, this.#config.maxFinalizationInterventions - 1),
          ),
        }
      : ctx);
    return {
      ...decision,
      requireCommandPositionValidationEvidence: true,
      ...(missingExplicitDeliverable
        ? { constrainRequestedDeliverablePaths: ctx.requiredDeliverablePaths }
        : {}),
    };
  }

  #decideV9(ctx: OrchestrationPolicyContext): OrchestrationPolicyDecision {
    const decision = this.#decideV8(ctx);
    const redraftThreshold = Math.max(3, this.#config.draftAfterNoProgressTurns * 3);
    const paths = ctx.requiredDeliverablePaths ?? [];
    const redraftRequired = ctx.requiredDeliverablesSatisfied === true
      && ctx.affirmativeValidationCompleted !== true
      && paths.length > 0
      && ctx.consecutiveNoProgressTurns >= redraftThreshold;
    if (!redraftRequired) return decision;

    const directWrites = ctx.tools.filter((tool) => tool.progressRole === "direct_workspace_write");
    const preferredWrite = directWrites.find((tool) => tool.name === "write_file") ?? directWrites[0];
    return {
      ...decision,
      phase: "draft_required",
      reason: "no_progress",
      control: `${decision.control}\nPOST-DRAFT UPDATE REQUIRED: ${ctx.consecutiveNoProgressTurns} consecutive turns have passed without a workspace change. Stop further reconnaissance and replace or materially update the requested deliverable now. Write only one of these exact paths: ${paths.join(", ")}. Do not create another scratch, notes, inventory, or test file on this turn.`,
      requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, this.#config.draftMaxTokens),
      ...(directWrites.length > 0 ? { offeredToolNames: directWrites.map((tool) => tool.name) } : {}),
      ...(preferredWrite === undefined ? { toolChoice: "required" as const } : { toolChoice: { name: preferredWrite.name } }),
      toolMode: "direct_write_required",
      requireAffirmativeValidationEvidence: false,
      constrainRequestedDeliverablePaths: paths,
      rejectTextCompletion: true,
    };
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

  #decideV4(ctx: OrchestrationPolicyContext): OrchestrationPolicyDecision {
    const decision = this.#decideV3(ctx);
    const validationPhase = decision.action === "continue"
      && decision.toolMode !== "none"
      && (decision.phase === "validate" || decision.phase === "finalize");
    const unresolvedCompletionGuard = decision.action === "continue"
      && (
        decision.phase === "final_response"
        || decision.deferTextCompletionToFinalResponse === true
      );
    const retryControl = decision.reason === "validation_failure_retry"
      ? `${decision.control}\nVALIDATION EVIDENCE REJECTED: a zero-exit command that only printed observations or mismatches is not a pass. Correct the deliverable if any mismatch was observed. Otherwise use an assertion, a real test runner, or explicit failure exit semantics; do not run another print-only experiment.`
      : decision.control;
    const finalControl = unresolvedCompletionGuard
      ? `${retryControl}\nDo not claim completion while identifying work that still needs to be fixed, run, checked, or implemented.`
      : retryControl;
    return {
      ...decision,
      control: finalControl,
      requireValidationEvidence: validationPhase,
      rejectUnresolvedCompletion: unresolvedCompletionGuard,
    };
  }

  #decideV5(ctx: OrchestrationPolicyContext): OrchestrationPolicyDecision {
    const requiredDeliverablesSatisfied = ctx.requiredDeliverablesSatisfied
      ?? ctx.workspaceDiffersFromBaseline;
    const decision = this.#decideV4({
      ...ctx,
      workspaceDiffersFromBaseline: requiredDeliverablesSatisfied,
    });
    const validationPhase = decision.action === "continue"
      && decision.toolMode !== "none"
      && (decision.phase === "validate" || decision.phase === "finalize");
    const completionPhase = decision.action === "continue"
      && (
        decision.phase === "final_response"
        || decision.deferTextCompletionToFinalResponse === true
      );
    const paths = ctx.requiredDeliverablePaths ?? [];
    const deliverableStatus = paths.length === 0
      ? `Requested deliverable change detected: ${requiredDeliverablesSatisfied ? "yes" : "no"}.`
      : `Requested deliverables satisfied: ${requiredDeliverablesSatisfied ? "yes" : "no"}. Detected paths: ${paths.join(", ")}.`;
    const normalizedControl = decision.control.replace(
      /Persistent workspace change from the run baseline: (?:yes|no)\./,
      deliverableStatus,
    );
    const control = requiredDeliverablesSatisfied
      ? normalizedControl
      : `${normalizedControl}\nREQUESTED DELIVERABLE REQUIRED: auxiliary scripts, notes, tests, and unrelated edits do not count. Create or modify the detected requested path before validating or finishing.`;
    return {
      ...decision,
      control,
      requireAffirmativeValidationEvidence: validationPhase,
      requireRequestedDeliverables: true,
      rejectIncompleteCompletion: completionPhase,
    };
  }

  #decideV6(ctx: OrchestrationPolicyContext): OrchestrationPolicyDecision {
    const requiredDeliverablesSatisfied = ctx.requiredDeliverablesSatisfied
      ?? ctx.workspaceDiffersFromBaseline;
    if (!requiredDeliverablesSatisfied || ctx.consecutiveValidationFailureTurns > 0) {
      return this.#decideV5(ctx);
    }
    if (!ctx.tools.some((tool) => tool.name === "bash")) {
      const fallback = this.#decideV4({
        ...ctx,
        workspaceDiffersFromBaseline: requiredDeliverablesSatisfied,
      });
      return {
        ...fallback,
        requireRequestedDeliverables: true,
        rejectIncompleteCompletion: fallback.rejectUnresolvedCompletion,
        completionRequiresAffirmativeValidation: false,
      };
    }

    const remainingTurns = Math.max(0, ctx.maxTurns - ctx.turn + 1);
    const paths = ctx.requiredDeliverablePaths ?? [];
    const status = [
      `Turn ${ctx.turn} of ${ctx.maxTurns}; ${remainingTurns} request(s) remain including this one.`,
      spendText(ctx.runUsd, ctx.maxUsd),
      paths.length === 0
        ? "Requested deliverable change detected: yes."
        : `Requested deliverables satisfied: yes. Detected paths: ${paths.join(", ")}.`,
      `Affirmative validation after the latest deliverable write: ${ctx.affirmativeValidationCompleted ? "yes" : "no"}.`,
    ].join(" ");
    const validationFailureRetries = this.#config.validationFailureRetries!;
    const emptyCompletionRetriesRemaining = this.#config.emptyCompletionRetries === undefined
      ? undefined
      : Math.max(0, this.#config.emptyCompletionRetries - (ctx.emptyCompletionRetriesUsed ?? 0));
    const common = {
      preserveValidationOnToolFailure: true,
      rejectTruncatedToolCalls: true,
      validationFailureRetriesRemaining: validationFailureRetries,
      ...(emptyCompletionRetriesRemaining === undefined
        ? {}
        : { emptyCompletionRetriesRemaining }),
      requireRequestedDeliverables: true,
    } as const;

    if (ctx.affirmativeValidationCompleted) {
      return {
        action: "continue",
        phase: "final_response",
        reason: "final_response_reserve",
        control: `${status}\nFINAL RESPONSE REQUIRED: tools are disabled. Give a concise, non-empty, past-tense completion summary of the requested deliverables and validation already performed; do not begin or propose more work.`,
        requestMaxTokens: clampMaxTokens(ctx.baseMaxTokens, this.#config.finalResponseMaxTokens!),
        offeredToolNames: [],
        toolChoice: "none",
        toolMode: "none",
        validationTurnsRemaining: 0,
        finalResponseReserved: true,
        deferTextCompletionToFinalResponse: false,
        ...common,
        requireNonEmptyTextCompletion: true,
        requireValidationEvidence: false,
        rejectUnresolvedCompletion: true,
        requireAffirmativeValidationEvidence: false,
        rejectIncompleteCompletion: true,
        completionRequiresAffirmativeValidation: false,
        rejectTextCompletion: false,
        countsAsFinalizationIntervention: false,
      };
    }

    const turnReserve = remainingTurns <= Math.max(1, this.#config.reserveTurns);
    return {
      action: "continue",
      phase: turnReserve ? "validate" : "work",
      ...(turnReserve ? { reason: "turn_reserve" as const } : {}),
      control: `${status}\nIMPLEMENTATION AND VALIDATION REQUIRED: the requested path exists, but existence alone does not mean it is complete. Continue inspecting and implementing as needed. Before claiming completion, run one focused fail-loud validation against the task's exact interface; it must exit nonzero on any mismatch. Ordinary reads and exploratory commands are allowed and are not validation failures.`,
      requestMaxTokens: ctx.baseMaxTokens,
      ...(turnReserve && ctx.tools.length > 0 ? { toolChoice: "required" as const } : {}),
      toolMode: turnReserve && ctx.tools.length > 0 ? "validation_required" : "auto",
      validationTurnsRemaining: 1,
      finalResponseReserved: false,
      deferTextCompletionToFinalResponse: false,
      ...common,
      requireNonEmptyTextCompletion: false,
      requireValidationEvidence: true,
      rejectUnresolvedCompletion: true,
      requireAffirmativeValidationEvidence: true,
      rejectIncompleteCompletion: true,
      completionRequiresAffirmativeValidation: true,
      rejectTextCompletion: true,
      countsAsFinalizationIntervention: false,
    };
  }
}
