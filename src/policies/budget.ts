import type { Policy, TraceReader } from "./types.ts";

export interface TokenUsage {
  /** Uncached input tokens. */
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
}

/** Structurally compatible with the pricing block on an engine profile. */
export interface BudgetPricing {
  readonly inputPerMtok: number;
  readonly outputPerMtok: number;
  readonly cacheReadPerMtok?: number;
}

export interface BudgetPolicyConfig {
  readonly maxUsdPerRun: number;
  readonly maxUsdPerTurn: number;
  readonly maxToolCallsPerRun: number;
  /** Ratio in (0, 1], for example 0.8. */
  readonly warnAtPct: number;
}

/** Shape accepted directly from a Gapmeter TOML policy block. */
export interface BudgetPolicyTomlConfig {
  readonly max_usd_per_run: number;
  readonly max_usd_per_turn: number;
  readonly max_tool_calls_per_run: number;
  readonly warn_at_pct: number;
}

export type BudgetPolicyOptions = BudgetPolicyConfig | BudgetPolicyTomlConfig;

export interface BudgetToolCall {
  readonly tool: string;
  readonly usd?: number;
}

export interface BudgetState {
  /** Totals before applying the pending usage and tool calls. */
  readonly turnUsd: number;
  readonly runUsd: number;
  readonly toolCallsPerRun: number;
  readonly byTool?: Readonly<Record<string, number>>;
}

export interface BudgetPolicyContext extends BudgetState {
  readonly usage?: TokenUsage;
  readonly pricing?: BudgetPricing;
  readonly toolCalls?: readonly BudgetToolCall[];
}

export type BudgetResource = "run_usd" | "turn_usd" | "tool_calls";

export interface BudgetThreshold {
  readonly resource: BudgetResource;
  readonly observed: number;
  readonly limit: number;
  readonly utilization: number;
}

export interface BudgetPolicyDecision {
  readonly action: "continue" | "warn" | "halt";
  readonly checkpointRequired: boolean;
  readonly modelUsd: number;
  readonly toolUsd: number;
  readonly incrementalUsd: number;
  readonly state: Required<BudgetState>;
  readonly warnings: readonly BudgetThreshold[];
  readonly exceeded: readonly BudgetThreshold[];
  readonly tick: {
    readonly turnUsd: number;
    readonly runUsd: number;
    readonly capUsd: number;
    readonly byTool: Readonly<Record<string, number>>;
  };
}

const UNBOUNDED_CONFIG: BudgetPolicyConfig = {
  maxUsdPerRun: Number.MAX_SAFE_INTEGER,
  maxUsdPerTurn: Number.MAX_SAFE_INTEGER,
  maxToolCallsPerRun: Number.MAX_SAFE_INTEGER,
  warnAtPct: 1,
};

function assertNonNegativeFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} must be a finite non-negative number`);
}

function validateUsage(usage: TokenUsage): void {
  for (const [name, value] of [
    ["inputTokens", usage.inputTokens ?? 0],
    ["outputTokens", usage.outputTokens ?? 0],
    ["cacheReadTokens", usage.cacheReadTokens ?? 0],
  ] as const) {
    if (!Number.isInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
  }
}

function validatePricing(pricing: BudgetPricing): void {
  assertNonNegativeFinite("inputPerMtok", pricing.inputPerMtok);
  assertNonNegativeFinite("outputPerMtok", pricing.outputPerMtok);
  assertNonNegativeFinite("cacheReadPerMtok", pricing.cacheReadPerMtok ?? 0);
}

/** Pricing inputs are USD per one million tokens; token classes are additive. */
export function calculateModelUsd(usage: TokenUsage, pricing: BudgetPricing): number {
  validateUsage(usage);
  validatePricing(pricing);
  return (
    ((usage.inputTokens ?? 0) * pricing.inputPerMtok +
      (usage.outputTokens ?? 0) * pricing.outputPerMtok +
      (usage.cacheReadTokens ?? 0) * (pricing.cacheReadPerMtok ?? 0)) /
    1_000_000
  );
}

function isTomlConfig(config: BudgetPolicyOptions): config is BudgetPolicyTomlConfig {
  return "max_usd_per_run" in config;
}

export function normalizeBudgetConfig(config: BudgetPolicyOptions): BudgetPolicyConfig {
  const normalized: BudgetPolicyConfig = isTomlConfig(config)
    ? {
        maxUsdPerRun: config.max_usd_per_run,
        maxUsdPerTurn: config.max_usd_per_turn,
        maxToolCallsPerRun: config.max_tool_calls_per_run,
        warnAtPct: config.warn_at_pct,
      }
    : { ...config };

  assertNonNegativeFinite("maxUsdPerRun", normalized.maxUsdPerRun);
  assertNonNegativeFinite("maxUsdPerTurn", normalized.maxUsdPerTurn);
  if (!Number.isInteger(normalized.maxToolCallsPerRun) || normalized.maxToolCallsPerRun < 0) {
    throw new RangeError("maxToolCallsPerRun must be a non-negative integer");
  }
  if (!Number.isFinite(normalized.warnAtPct) || normalized.warnAtPct <= 0 || normalized.warnAtPct > 1) {
    throw new RangeError("warnAtPct must be in (0, 1]");
  }
  return normalized;
}

function threshold(resource: BudgetResource, observed: number, limit: number): BudgetThreshold {
  const utilization = limit === 0 ? (observed === 0 ? 0 : Number.POSITIVE_INFINITY) : observed / limit;
  return { resource, observed, limit, utilization };
}

function evaluateBudget(
  ctx: BudgetPolicyContext,
  config: BudgetPolicyConfig,
  enforce: boolean,
): BudgetPolicyDecision {
  assertNonNegativeFinite("turnUsd", ctx.turnUsd);
  assertNonNegativeFinite("runUsd", ctx.runUsd);
  if (!Number.isInteger(ctx.toolCallsPerRun) || ctx.toolCallsPerRun < 0) {
    throw new RangeError("toolCallsPerRun must be a non-negative integer");
  }
  if ((ctx.usage === undefined) !== (ctx.pricing === undefined)) {
    throw new TypeError("usage and pricing must be provided together");
  }

  const byTool: Record<string, number> = { ...(ctx.byTool ?? {}) };
  for (const [tool, usd] of Object.entries(byTool)) {
    if (tool.length === 0) throw new TypeError("Tool cost keys must not be empty");
    assertNonNegativeFinite(`byTool.${tool}`, usd);
  }

  const modelUsd = ctx.usage === undefined || ctx.pricing === undefined ? 0 : calculateModelUsd(ctx.usage, ctx.pricing);
  let toolUsd = 0;
  for (const call of ctx.toolCalls ?? []) {
    if (call.tool.length === 0) throw new TypeError("Tool names must not be empty");
    const usd = call.usd ?? 0;
    assertNonNegativeFinite(`tool cost for ${call.tool}`, usd);
    toolUsd += usd;
    byTool[call.tool] = (byTool[call.tool] ?? 0) + usd;
  }

  const incrementalUsd = modelUsd + toolUsd;
  const state: Required<BudgetState> = {
    turnUsd: ctx.turnUsd + incrementalUsd,
    runUsd: ctx.runUsd + incrementalUsd,
    toolCallsPerRun: ctx.toolCallsPerRun + (ctx.toolCalls?.length ?? 0),
    byTool,
  };
  const thresholds = [
    threshold("run_usd", state.runUsd, config.maxUsdPerRun),
    threshold("turn_usd", state.turnUsd, config.maxUsdPerTurn),
    threshold("tool_calls", state.toolCallsPerRun, config.maxToolCallsPerRun),
  ] as const;
  const exceeded = enforce ? thresholds.filter((item) => item.observed > item.limit) : [];
  const warnings = enforce
    ? thresholds.filter((item) => item.observed <= item.limit && item.utilization >= config.warnAtPct)
    : [];
  const action = exceeded.length > 0 ? "halt" : warnings.length > 0 ? "warn" : "continue";

  return {
    action,
    checkpointRequired: action === "halt",
    modelUsd,
    toolUsd,
    incrementalUsd,
    state,
    warnings,
    exceeded,
    tick: {
      turnUsd: state.turnUsd,
      runUsd: state.runUsd,
      capUsd: config.maxUsdPerRun,
      byTool,
    },
  };
}

export class BudgetPolicy implements Policy<BudgetPolicyContext, BudgetPolicyDecision> {
  readonly name = "budget";
  readonly version = "0.1.0";
  readonly #config: BudgetPolicyConfig;

  constructor(config: BudgetPolicyOptions) {
    this.#config = normalizeBudgetConfig(config);
  }

  decide(ctx: BudgetPolicyContext, _trace: TraceReader): BudgetPolicyDecision {
    return evaluateBudget(ctx, this.#config, true);
  }
}

/** Keeps cost accounting on for the matrix baseline while disabling enforcement. */
export class NoopBudgetPolicy implements Policy<BudgetPolicyContext, BudgetPolicyDecision> {
  readonly name = "budget.noop";
  readonly version = "0.1.0";
  readonly #config: BudgetPolicyConfig;

  constructor(config: BudgetPolicyOptions = UNBOUNDED_CONFIG) {
    this.#config = normalizeBudgetConfig(config);
  }

  decide(ctx: BudgetPolicyContext, _trace: TraceReader): BudgetPolicyDecision {
    return evaluateBudget(ctx, this.#config, false);
  }
}
