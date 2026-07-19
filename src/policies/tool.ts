import { canonicalJson, sha256 } from "../kernel/canonical.ts";
import type { Policy, TraceReader } from "./types.ts";

export const MAX_TOOL_ATTEMPTS = 3 as const;
export const MAX_RUN_RECOVERIES = 15 as const;

export type FailureClass = "schema" | "transient" | "permission" | "not_found" | "semantic" | "budget";

export type RecoveryStrategy =
  | "none"
  | "dedup"
  | "repair_args"
  | "backoff_retry"
  | "replan"
  | "escalate"
  | "abort";

export interface ToolFailure {
  readonly error?: unknown;
  readonly message?: string;
  readonly stderr?: string;
  readonly code?: string;
  readonly exitCode?: number | null;
  readonly statusCode?: number;
  /** Set by the tool-schema boundary after JSON or schema validation fails. */
  readonly validationError?: boolean;
  readonly budgetExceeded?: boolean;
}

function errorField(error: unknown, key: "name" | "message" | "code" | "status" | "statusCode"): unknown {
  if (typeof error !== "object" || error === null || !(key in error)) return undefined;
  return (error as Record<string, unknown>)[key];
}

function normalizedFailure(failure: ToolFailure): {
  readonly code: string;
  readonly name: string;
  readonly text: string;
  readonly statusCode?: number;
} {
  const errorCode = errorField(failure.error, "code");
  const errorName = errorField(failure.error, "name");
  const errorMessage = errorField(failure.error, "message");
  const errorStatus = errorField(failure.error, "statusCode") ?? errorField(failure.error, "status");
  const statusCode = failure.statusCode ?? (typeof errorStatus === "number" ? errorStatus : undefined);

  return {
    code: (failure.code ?? (typeof errorCode === "string" ? errorCode : "")).toUpperCase(),
    name: (typeof errorName === "string" ? errorName : "").toLowerCase(),
    text: [failure.message, failure.stderr, typeof errorMessage === "string" ? errorMessage : undefined]
      .filter((part): part is string => typeof part === "string")
      .join("\n")
      .toLowerCase(),
    ...(statusCode === undefined ? {} : { statusCode }),
  };
}

/** Classify known failures without any model call. Rules are ordered and stable. */
export function classifyToolFailure(failure: ToolFailure): FailureClass {
  const normalized = normalizedFailure(failure);

  if (
    failure.budgetExceeded === true ||
    normalized.code === "BUDGET_EXCEEDED" ||
    normalized.code === "ERR_BUDGET_EXCEEDED"
  ) {
    return "budget";
  }

  if (
    failure.validationError === true ||
    normalized.name === "zoderror" ||
    normalized.code === "ERR_SCHEMA_VALIDATION" ||
    normalized.code === "ERR_INVALID_JSON" ||
    normalized.text.includes("invalid json") ||
    normalized.text.includes("schema validation")
  ) {
    return "schema";
  }

  if (
    failure.exitCode === 126 ||
    failure.exitCode === 127 ||
    normalized.code === "ENOENT" ||
    normalized.text.includes("command not found") ||
    normalized.text.includes("executable not found")
  ) {
    return "not_found";
  }

  if (
    normalized.code === "ETIMEDOUT" ||
    normalized.code === "ECONNRESET" ||
    normalized.code === "ECONNREFUSED" ||
    normalized.code === "EAI_AGAIN" ||
    normalized.statusCode === 429 ||
    (normalized.statusCode !== undefined && normalized.statusCode >= 500 && normalized.statusCode <= 599) ||
    normalized.text.includes("timed out") ||
    normalized.text.includes("timeout") ||
    normalized.text.includes("connection reset") ||
    normalized.text.includes("rate limit")
  ) {
    return "transient";
  }

  if (
    normalized.code === "EACCES" ||
    normalized.code === "EPERM" ||
    normalized.statusCode === 401 ||
    normalized.statusCode === 403 ||
    normalized.text.includes("permission denied") ||
    normalized.text.includes("sandbox denial") ||
    normalized.text.includes("sandbox denied")
  ) {
    return "permission";
  }

  return "semantic";
}

export interface TriageRequest {
  readonly callId: string;
  readonly tool: string;
  readonly args: unknown;
  readonly message: string;
  readonly stderr?: string;
  readonly attempt: number;
}

export interface TriageResult {
  readonly strategy: Exclude<RecoveryStrategy, "none" | "dedup">;
  readonly reason?: string;
  readonly repairedArgs?: unknown;
}

/** An injected cheap-model boundary. The policy itself has no model dependency. */
export type ToolTriageHook = (request: TriageRequest) => TriageResult | Promise<TriageResult>;

export interface ToolPolicyConfig {
  readonly maxAttempts?: number;
  readonly maxRunRecoveries?: number;
  readonly baseBackoffMs?: number;
  readonly triage?: ToolTriageHook;
}

export interface ToolPolicyContext {
  readonly callId: string;
  readonly tool: string;
  readonly args: unknown;
  readonly failure: ToolFailure;
  /** One-based attempt number for the failed execution. */
  readonly attempt: number;
  /** Recovery events already invoked in this run, excluding this decision. */
  readonly runRecoveryCount: number;
  readonly priorStrategies?: readonly RecoveryStrategy[];
  readonly intentKey?: string;
}

export interface ToolPolicyDecision {
  readonly failureClass: FailureClass;
  readonly strategy: RecoveryStrategy;
  readonly retry: boolean;
  readonly halt: boolean;
  readonly markFailedBranch: boolean;
  readonly reason: string;
  readonly delayMs?: number;
  readonly repairedArgs?: unknown;
  readonly metrics: {
    readonly recoveryInvoked: boolean;
    readonly loopPrevented: boolean;
  };
}

function assertCount(name: string, value: number, minimum: number): void {
  if (!Number.isInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be an integer >= ${minimum}`);
  }
}

function clampConfiguredCap(value: number | undefined, hardCap: number, name: string): number {
  const resolved = value ?? hardCap;
  assertCount(name, resolved, 1);
  return Math.min(resolved, hardCap);
}

function deterministicBackoff(baseMs: number, attempt: number, seed: string): number {
  const exponential = baseMs * 2 ** Math.max(0, attempt - 1);
  const hashPrefix = sha256(`${seed}:${attempt}`).slice(0, 8);
  const fraction = Number.parseInt(hashPrefix, 16) / 0xffffffff;
  const jitter = Math.floor(exponential * 0.25 * fraction);
  return exponential + jitter;
}

function decision(
  failureClass: FailureClass,
  strategy: RecoveryStrategy,
  reason: string,
  extra: Pick<ToolPolicyDecision, "retry" | "halt" | "markFailedBranch"> &
    Partial<Pick<ToolPolicyDecision, "delayMs" | "repairedArgs">>,
  loopPrevented = false,
  recoveryInvoked = strategy !== "none",
): ToolPolicyDecision {
  return {
    failureClass,
    strategy,
    retry: extra.retry,
    halt: extra.halt,
    markFailedBranch: extra.markFailedBranch,
    reason,
    ...(extra.delayMs === undefined ? {} : { delayMs: extra.delayMs }),
    ...(extra.repairedArgs === undefined ? {} : { repairedArgs: extra.repairedArgs }),
    metrics: {
      recoveryInvoked,
      loopPrevented,
    },
  };
}

export class ToolPolicy implements Policy<ToolPolicyContext, ToolPolicyDecision> {
  readonly name = "tool";
  readonly version = "0.1.0";
  readonly #maxAttempts: number;
  readonly #maxRunRecoveries: number;
  readonly #baseBackoffMs: number;
  readonly #triage?: ToolTriageHook;

  constructor(config: ToolPolicyConfig = {}) {
    this.#maxAttempts = clampConfiguredCap(config.maxAttempts, MAX_TOOL_ATTEMPTS, "maxAttempts");
    this.#maxRunRecoveries = clampConfiguredCap(config.maxRunRecoveries, MAX_RUN_RECOVERIES, "maxRunRecoveries");
    this.#baseBackoffMs = config.baseBackoffMs ?? 250;
    if (!Number.isInteger(this.#baseBackoffMs) || this.#baseBackoffMs < 0) {
      throw new RangeError("baseBackoffMs must be a non-negative integer");
    }
    this.#triage = config.triage;
  }

  async decide(ctx: ToolPolicyContext, _trace: TraceReader): Promise<ToolPolicyDecision> {
    assertCount("attempt", ctx.attempt, 1);
    assertCount("runRecoveryCount", ctx.runRecoveryCount, 0);
    const failureClass = classifyToolFailure(ctx.failure);

    if (ctx.runRecoveryCount >= this.#maxRunRecoveries) {
      return decision(
        failureClass,
        "abort",
        `Recovery cap reached (${this.#maxRunRecoveries} per run)`,
        { retry: false, halt: true, markFailedBranch: false },
        true,
        false,
      );
    }

    const attemptsExhausted = ctx.attempt >= this.#maxAttempts;
    const history = ctx.priorStrategies ?? [];

    if (failureClass === "budget") {
      return decision(failureClass, "abort", "Budget exhausted; halt at a resumable boundary", {
        retry: false,
        halt: true,
        markFailedBranch: false,
      });
    }

    if (failureClass === "permission") {
      return decision(failureClass, "escalate", "Permission failures require a clear operator action", {
        retry: false,
        halt: true,
        markFailedBranch: false,
      });
    }

    if (failureClass === "not_found") {
      return decision(failureClass, "replan", "The requested executable or command was not found", {
        retry: false,
        halt: false,
        markFailedBranch: true,
      });
    }

    if (failureClass === "schema") {
      const alreadyRepaired = history.includes("repair_args");
      if (!attemptsExhausted && !alreadyRepaired) {
        return decision(failureClass, "repair_args", "Repair invalid arguments once before retrying", {
          retry: true,
          halt: false,
          markFailedBranch: false,
        });
      }
      return decision(
        failureClass,
        "replan",
        attemptsExhausted ? "Attempt cap reached after schema failure" : "Argument repair was already attempted",
        { retry: false, halt: false, markFailedBranch: true },
        true,
      );
    }

    if (failureClass === "transient") {
      const priorBackoffs = history.filter((strategy) => strategy === "backoff_retry").length;
      if (!attemptsExhausted && priorBackoffs < 2) {
        return decision(failureClass, "backoff_retry", "Retry a transient failure with bounded backoff", {
          retry: true,
          halt: false,
          markFailedBranch: false,
          delayMs: deterministicBackoff(this.#baseBackoffMs, ctx.attempt, ctx.intentKey ?? ctx.callId),
        });
      }
      return decision(failureClass, "replan", "Transient retry allowance exhausted", {
        retry: false,
        halt: false,
        markFailedBranch: true,
      }, true);
    }

    if (this.#triage === undefined) {
      return decision(failureClass, "replan", "Semantic failure requires replanning", {
        retry: false,
        halt: false,
        markFailedBranch: true,
      });
    }

    const triaged = await this.#triage({
      callId: ctx.callId,
      tool: ctx.tool,
      args: ctx.args,
      message: ctx.failure.message ?? (ctx.failure.error instanceof Error ? ctx.failure.error.message : "Tool failed"),
      ...(ctx.failure.stderr === undefined ? {} : { stderr: ctx.failure.stderr }),
      attempt: ctx.attempt,
    });

    // Triage is reached only for semantic failures; backoff is transient-only.
    if (triaged.strategy === "backoff_retry") {
      return decision(failureClass, "replan", "Triage requested a transient-only strategy", {
        retry: false,
        halt: false,
        markFailedBranch: true,
      }, true);
    }

    if (triaged.strategy === "repair_args") {
      if (attemptsExhausted || history.includes("repair_args")) {
        return decision(failureClass, "replan", "Triage repair would exceed a recovery bound", {
          retry: false,
          halt: false,
          markFailedBranch: true,
        }, true);
      }
      return decision(failureClass, "repair_args", triaged.reason ?? "Triage requested argument repair", {
        retry: true,
        halt: false,
        markFailedBranch: false,
        ...(triaged.repairedArgs === undefined ? {} : { repairedArgs: triaged.repairedArgs }),
      });
    }

    if (triaged.strategy === "replan") {
      return decision(failureClass, "replan", triaged.reason ?? "Triage requested replanning", {
        retry: false,
        halt: false,
        markFailedBranch: true,
      });
    }

    return decision(
      failureClass,
      triaged.strategy,
      triaged.reason ?? `Triage requested ${triaged.strategy}`,
      { retry: false, halt: true, markFailedBranch: false },
    );
  }
}

export class NoopToolPolicy implements Policy<ToolPolicyContext, ToolPolicyDecision> {
  readonly name = "tool.noop";
  readonly version = "0.1.0";

  decide(ctx: ToolPolicyContext, _trace: TraceReader): ToolPolicyDecision {
    assertCount("attempt", ctx.attempt, 1);
    assertCount("runRecoveryCount", ctx.runRecoveryCount, 0);
    return decision(classifyToolFailure(ctx.failure), "none", "Tool recovery policy is disabled", {
      retry: false,
      halt: false,
      markFailedBranch: false,
    });
  }
}

/** Implements the v0.1 intent-key contract exactly. */
export function createToolIntentKey(tool: string, args: unknown, planStepId: number): string {
  if (tool.length === 0) throw new TypeError("tool must not be empty");
  assertCount("planStepId", planStepId, 0);
  return sha256(`${tool}${canonicalJson(args)}${planStepId}`);
}

export interface IntentRecord<Result> {
  readonly runId: string;
  readonly intentKey: string;
  readonly result: Result;
}

/** Run-scoped first-write-wins ledger used before side-effecting tool calls. */
export class ToolIntentLedger<Result = unknown> {
  readonly #runs = new Map<string, Map<string, IntentRecord<Result>>>();

  find(runId: string, intentKey: string): IntentRecord<Result> | undefined {
    return this.#runs.get(runId)?.get(intentKey);
  }

  record(runId: string, intentKey: string, result: Result): IntentRecord<Result> {
    if (runId.length === 0) throw new TypeError("runId must not be empty");
    if (intentKey.length === 0) throw new TypeError("intentKey must not be empty");
    const run = this.#runs.get(runId) ?? new Map<string, IntentRecord<Result>>();
    const existing = run.get(intentKey);
    if (existing !== undefined) return existing;
    const entry = Object.freeze({ runId, intentKey, result });
    run.set(intentKey, entry);
    this.#runs.set(runId, run);
    return entry;
  }

  deleteRun(runId: string): boolean {
    return this.#runs.delete(runId);
  }
}
