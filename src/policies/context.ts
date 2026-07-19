import { sha256 } from "../kernel/canonical.ts";
import type { Policy, TraceReader } from "./types.ts";

export const CONTEXT_SOURCES = ["system", "spec", "history", "tool_results", "failed_branches"] as const;
export type ContextSource = (typeof CONTEXT_SOURCES)[number];

export interface ContextItem {
  readonly id: string;
  readonly source: ContextSource;
  readonly content: string;
  readonly tokens: number;
  readonly turn?: number;
  readonly tool?: string;
  readonly hash?: string;
  /** The current plan statement is protected regardless of source or age. */
  readonly currentPlan?: boolean;
  /** Optional deterministic one-line replacement for a failed branch. */
  readonly failureSummary?: string;
  readonly compacted?: boolean;
}

export type ContextLedger = Record<ContextSource, number>;

export interface ContextEviction {
  readonly id: string;
  readonly source: ContextSource;
  readonly reason: "failed_branch" | "stale_tool_result";
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly bytesRemoved: number;
}

export interface ContextCompaction {
  readonly itemIds: readonly string[];
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly beforeBytes: number;
  readonly afterBytes: number;
}

export interface ContextSummaryRequest {
  readonly items: readonly ContextItem[];
  readonly budgetTokens: number;
  readonly tokensToRemove: number;
}

export interface ContextSummary {
  readonly content: string;
  readonly tokens?: number;
}

/** An injected triage-model boundary. The context policy has no model SDK. */
export type ContextSummarizer = (request: ContextSummaryRequest) => ContextSummary | Promise<ContextSummary>;
export type TokenCounter = (text: string) => number;

export interface ContextPolicyConfig {
  readonly staleToolResultTurns?: number;
  readonly preserveRecentTurns?: number;
  readonly summarizer?: ContextSummarizer;
  readonly countTokens?: TokenCounter;
}

export interface ContextPolicyContext {
  readonly items: readonly ContextItem[];
  readonly budgetTokens: number;
  readonly currentTurn: number;
}

export interface ContextPolicyDecision {
  readonly items: readonly ContextItem[];
  readonly originalLedger: ContextLedger;
  readonly ledger: ContextLedger;
  readonly originalTokens: number;
  readonly totalTokens: number;
  readonly budgetTokens: number;
  readonly evictions: readonly ContextEviction[];
  readonly compactions: readonly ContextCompaction[];
  readonly overBudget: boolean;
  /** True when only protected or non-reducible content remains. */
  readonly exhausted: boolean;
}

const encoder = new TextEncoder();

export function estimateContextTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 3.6);
}

function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

function validateContext(ctx: ContextPolicyContext): void {
  if (!Number.isInteger(ctx.budgetTokens) || ctx.budgetTokens <= 0) {
    throw new RangeError("budgetTokens must be a positive integer");
  }
  if (!Number.isInteger(ctx.currentTurn) || ctx.currentTurn < 0) {
    throw new RangeError("currentTurn must be a non-negative integer");
  }
  const ids = new Set<string>();
  for (const item of ctx.items) {
    if (item.id.length === 0) throw new TypeError("Context item IDs must not be empty");
    if (ids.has(item.id)) throw new TypeError(`Duplicate context item ID: ${item.id}`);
    ids.add(item.id);
    if (!Number.isInteger(item.tokens) || item.tokens < 0) {
      throw new RangeError(`Context item ${item.id} has an invalid token count`);
    }
    if (item.turn !== undefined && (!Number.isInteger(item.turn) || item.turn < 0)) {
      throw new RangeError(`Context item ${item.id} has an invalid turn`);
    }
  }
}

export function buildContextLedger(items: readonly ContextItem[]): ContextLedger {
  const ledger: ContextLedger = {
    system: 0,
    spec: 0,
    history: 0,
    tool_results: 0,
    failed_branches: 0,
  };
  for (const item of items) ledger[item.source] += item.tokens;
  return ledger;
}

function ledgerTotal(ledger: ContextLedger): number {
  return CONTEXT_SOURCES.reduce((total, source) => total + ledger[source], 0);
}

function olderFirst(items: readonly ContextItem[]): ContextItem[] {
  const positions = new Map(items.map((item, index) => [item.id, index]));
  return [...items].sort((left, right) => {
    const byTurn = (left.turn ?? Number.NEGATIVE_INFINITY) - (right.turn ?? Number.NEGATIVE_INFINITY);
    if (byTurn !== 0) return byTurn;
    return (positions.get(left.id) ?? 0) - (positions.get(right.id) ?? 0);
  });
}

function protectedItem(item: ContextItem, currentTurn: number, preserveRecentTurns: number): boolean {
  if (item.source === "system" || item.source === "spec" || item.currentPlan === true) return true;
  if (item.turn === undefined || preserveRecentTurns === 0) return false;
  const earliestProtectedTurn = Math.max(0, currentTurn - preserveRecentTurns + 1);
  return item.turn >= earliestProtectedTurn;
}

function withReplacement(items: readonly ContextItem[], id: string, replacement: ContextItem): ContextItem[] {
  return items.map((item) => (item.id === id ? replacement : item));
}

function evictionRecord(item: ContextItem, replacement: ContextItem, reason: ContextEviction["reason"]): ContextEviction {
  return {
    id: item.id,
    source: item.source,
    reason,
    beforeTokens: item.tokens,
    afterTokens: replacement.tokens,
    bytesRemoved: Math.max(0, byteLength(item.content) - byteLength(replacement.content)),
  };
}

export class ContextPolicy implements Policy<ContextPolicyContext, ContextPolicyDecision> {
  readonly name = "context";
  readonly version = "0.1.0";
  readonly #staleToolResultTurns: number;
  readonly #preserveRecentTurns: number;
  readonly #summarizer?: ContextSummarizer;
  readonly #countTokens: TokenCounter;

  constructor(config: ContextPolicyConfig = {}) {
    this.#staleToolResultTurns = config.staleToolResultTurns ?? 2;
    this.#preserveRecentTurns = config.preserveRecentTurns ?? 2;
    for (const [name, value] of [
      ["staleToolResultTurns", this.#staleToolResultTurns],
      ["preserveRecentTurns", this.#preserveRecentTurns],
    ] as const) {
      if (!Number.isInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
    }
    this.#summarizer = config.summarizer;
    this.#countTokens = config.countTokens ?? estimateContextTokens;
  }

  async decide(ctx: ContextPolicyContext, _trace: TraceReader): Promise<ContextPolicyDecision> {
    validateContext(ctx);
    const originalLedger = buildContextLedger(ctx.items);
    const originalTokens = ledgerTotal(originalLedger);
    let items = [...ctx.items];
    const evictions: ContextEviction[] = [];
    const compactions: ContextCompaction[] = [];

    const total = (): number => ledgerTotal(buildContextLedger(items));
    const isProtected = (item: ContextItem): boolean =>
      protectedItem(item, ctx.currentTurn, this.#preserveRecentTurns);

    // Stage 1: failed branches, oldest first.
    for (const item of olderFirst(items).filter((candidate) => candidate.source === "failed_branches")) {
      if (total() <= ctx.budgetTokens) break;
      if (isProtected(item)) continue;
      const content = item.failureSummary?.replaceAll("\n", " ") ?? `[failed branch evicted: ${item.hash ?? sha256(item.content)}]`;
      const replacement: ContextItem = {
        ...item,
        content,
        tokens: this.#countTokens(content),
        compacted: true,
      };
      if (replacement.tokens >= item.tokens) continue;
      items = withReplacement(items, item.id, replacement);
      evictions.push(evictionRecord(item, replacement, "failed_branch"));
    }

    // Stage 2: stale tool results, oldest first.
    for (const item of olderFirst(items).filter((candidate) => candidate.source === "tool_results")) {
      if (total() <= ctx.budgetTokens) break;
      if (isProtected(item) || item.turn === undefined || ctx.currentTurn - item.turn <= this.#staleToolResultTurns) continue;
      const content = `[result evicted: ${item.tool ?? "tool"} ${item.hash ?? sha256(item.content)}, re-run if needed]`;
      const replacement: ContextItem = {
        ...item,
        content,
        tokens: this.#countTokens(content),
        compacted: true,
      };
      if (replacement.tokens >= item.tokens) continue;
      items = withReplacement(items, item.id, replacement);
      evictions.push(evictionRecord(item, replacement, "stale_tool_result"));
    }

    // Stage 3: summarize all evictable middle history in one deterministic batch.
    if (total() > ctx.budgetTokens && this.#summarizer !== undefined) {
      const candidates = olderFirst(items).filter((item) => item.source === "history" && !isProtected(item));
      if (candidates.length > 0) {
        const beforeTokens = candidates.reduce((sum, item) => sum + item.tokens, 0);
        const beforeBytes = candidates.reduce((sum, item) => sum + byteLength(item.content), 0);
        const summary = await this.#summarizer({
          items: candidates,
          budgetTokens: ctx.budgetTokens,
          tokensToRemove: total() - ctx.budgetTokens,
        });
        const summaryTokens = summary.tokens ?? this.#countTokens(summary.content);
        if (!Number.isInteger(summaryTokens) || summaryTokens < 0) {
          throw new RangeError("Context summarizer returned an invalid token count");
        }

        if (summaryTokens < beforeTokens) {
          const candidateIds = new Set(candidates.map((item) => item.id));
          const firstIndex = items.findIndex((item) => candidateIds.has(item.id));
          const first = items[firstIndex];
          if (first === undefined) throw new Error("Context compaction candidate disappeared");
          const compacted: ContextItem = {
            id: `summary:${sha256(candidates.map((item) => item.id).join("\n")).slice(0, 16)}`,
            source: "history",
            content: summary.content,
            tokens: summaryTokens,
            ...(first.turn === undefined ? {} : { turn: first.turn }),
            compacted: true,
          };
          const retained = items.filter((item) => !candidateIds.has(item.id));
          retained.splice(firstIndex, 0, compacted);
          items = retained;
          compactions.push({
            itemIds: candidates.map((item) => item.id),
            beforeTokens,
            afterTokens: summaryTokens,
            beforeBytes,
            afterBytes: byteLength(summary.content),
          });
        }
      }
    }

    const ledger = buildContextLedger(items);
    const totalTokens = ledgerTotal(ledger);
    const overBudget = totalTokens > ctx.budgetTokens;
    return {
      items,
      originalLedger,
      ledger,
      originalTokens,
      totalTokens,
      budgetTokens: ctx.budgetTokens,
      evictions,
      compactions,
      overBudget,
      exhausted: overBudget,
    };
  }
}

export class NoopContextPolicy implements Policy<ContextPolicyContext, ContextPolicyDecision> {
  readonly name = "context.noop";
  readonly version = "0.1.0";

  decide(ctx: ContextPolicyContext, _trace: TraceReader): ContextPolicyDecision {
    validateContext(ctx);
    const ledger = buildContextLedger(ctx.items);
    const totalTokens = ledgerTotal(ledger);
    return {
      items: [...ctx.items],
      originalLedger: { ...ledger },
      ledger,
      originalTokens: totalTokens,
      totalTokens,
      budgetTokens: ctx.budgetTokens,
      evictions: [],
      compactions: [],
      overBudget: totalTokens > ctx.budgetTokens,
      exhausted: false,
    };
  }
}
