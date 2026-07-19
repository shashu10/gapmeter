import { describe, expect, test } from "bun:test";
import {
  ContextPolicy,
  NoopContextPolicy,
  type ContextItem,
} from "../src/policies/context.ts";
import { EMPTY_TRACE_READER } from "../src/policies/types.ts";

const items: readonly ContextItem[] = [
  { id: "system", source: "system", content: "system", tokens: 20 },
  { id: "spec", source: "spec", content: "spec", tokens: 10 },
  { id: "old-history", source: "history", content: "old discussion", tokens: 30, turn: 1 },
  { id: "failed", source: "failed_branches", content: "failed branch detail", tokens: 40, turn: 1 },
  { id: "tool", source: "tool_results", content: "large stale result", tokens: 35, turn: 1, tool: "grep", hash: "abc" },
  { id: "plan", source: "history", content: "current plan", tokens: 10, turn: 2, currentPlan: true },
  { id: "recent-1", source: "history", content: "recent", tokens: 10, turn: 4 },
  { id: "recent-2", source: "history", content: "current", tokens: 10, turn: 5 },
];

describe("ContextPolicy", () => {
  test("evicts in the required order and preserves protected context", async () => {
    const summaries: string[][] = [];
    const policy = new ContextPolicy({
      countTokens: (text) => {
        if (text.startsWith("[failed branch")) return 2;
        if (text.startsWith("[result evicted")) return 3;
        return Math.ceil(text.length / 4);
      },
      summarizer: ({ items: toSummarize }) => {
        summaries.push(toSummarize.map((item) => item.id));
        return { content: "old summary", tokens: 4 };
      },
    });

    const result = await policy.decide({ items, budgetTokens: 70, currentTurn: 5 }, EMPTY_TRACE_READER);

    expect(result.evictions.map((event) => event.reason)).toEqual(["failed_branch", "stale_tool_result"]);
    expect(summaries).toEqual([["old-history"]]);
    expect(result.compactions).toHaveLength(1);
    expect(result.totalTokens).toBe(69);
    expect(result.overBudget).toBe(false);
    expect(result.ledger).toEqual({
      system: 20,
      spec: 10,
      history: 34,
      tool_results: 3,
      failed_branches: 2,
    });

    const ids = new Set(result.items.map((item) => item.id));
    expect(ids.has("system")).toBe(true);
    expect(ids.has("spec")).toBe(true);
    expect(ids.has("plan")).toBe(true);
    expect(ids.has("recent-1")).toBe(true);
    expect(ids.has("recent-2")).toBe(true);
  });

  test("reports an unresolved budget when protected content cannot be evicted", async () => {
    const policy = new ContextPolicy();
    const protectedOnly: ContextItem[] = [
      { id: "system", source: "system", content: "system", tokens: 50 },
      { id: "spec", source: "spec", content: "spec", tokens: 50 },
    ];
    const result = await policy.decide(
      { items: protectedOnly, budgetTokens: 20, currentTurn: 1 },
      EMPTY_TRACE_READER,
    );
    expect(result.overBudget).toBe(true);
    expect(result.exhausted).toBe(true);
    expect(result.evictions).toEqual([]);
  });

  test("noop mode accounts for tokens without changing context", () => {
    const policy = new NoopContextPolicy();
    const result = policy.decide({ items, budgetTokens: 1, currentTurn: 5 }, EMPTY_TRACE_READER);
    expect(result.items).toEqual(items);
    expect(result.originalTokens).toBe(165);
    expect(result.totalTokens).toBe(165);
    expect(result.evictions).toEqual([]);
    expect(result.overBudget).toBe(true);
  });
});
