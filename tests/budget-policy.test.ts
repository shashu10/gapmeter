import { describe, expect, test } from "bun:test";
import {
  BudgetPolicy,
  NoopBudgetPolicy,
  calculateModelUsd,
  normalizeBudgetConfig,
} from "../src/policies/budget.ts";
import { EMPTY_TRACE_READER } from "../src/policies/types.ts";

describe("BudgetPolicy pricing", () => {
  test("prices input, output, and cache-read token classes per million", () => {
    expect(
      calculateModelUsd(
        { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 250_000 },
        {
          inputPerMtok: 2,
          outputPerMtok: 10,
          cacheReadPerMtok: 1,
        },
      ),
    ).toBe(7.25);
  });

  test("normalizes TOML field names", () => {
    expect(
      normalizeBudgetConfig({
        max_usd_per_run: 10,
        max_usd_per_turn: 2,
        max_tool_calls_per_run: 12,
        warn_at_pct: 0.8,
      }),
    ).toEqual({ maxUsdPerRun: 10, maxUsdPerTurn: 2, maxToolCallsPerRun: 12, warnAtPct: 0.8 });
  });
});

describe("BudgetPolicy decisions", () => {
  const config = {
    maxUsdPerRun: 10,
    maxUsdPerTurn: 4,
    maxToolCallsPerRun: 2,
    warnAtPct: 0.8,
  } as const;

  test("warns near any cap and returns an event-ready tick", () => {
    const policy = new BudgetPolicy(config);
    const result = policy.decide(
      {
        turnUsd: 3,
        runUsd: 8,
        toolCallsPerRun: 1,
        byTool: { grep: 0.1 },
        usage: { inputTokens: 100_000 },
        pricing: { inputPerMtok: 5, outputPerMtok: 10 },
        toolCalls: [{ tool: "bash", usd: 0.1 }],
      },
      EMPTY_TRACE_READER,
    );

    expect(result.action).toBe("warn");
    expect(result.checkpointRequired).toBe(false);
    expect(result.modelUsd).toBe(0.5);
    expect(result.incrementalUsd).toBe(0.6);
    expect(result.tick.turnUsd).toBe(3.6);
    expect(result.tick.runUsd).toBe(8.6);
    expect(result.tick.byTool).toEqual({ grep: 0.1, bash: 0.1 });
    expect(result.warnings.map((warning) => warning.resource)).toEqual(["run_usd", "turn_usd", "tool_calls"]);
  });

  test("halts with a checkpoint decision when a cap is exceeded", () => {
    const policy = new BudgetPolicy(config);
    const result = policy.decide(
      {
        turnUsd: 3.9,
        runUsd: 9.9,
        toolCallsPerRun: 2,
        usage: { outputTokens: 20_000 },
        pricing: { inputPerMtok: 1, outputPerMtok: 10 },
        toolCalls: [{ tool: "bash" }],
      },
      EMPTY_TRACE_READER,
    );

    expect(result.action).toBe("halt");
    expect(result.checkpointRequired).toBe(true);
    expect(result.exceeded.map((entry) => entry.resource)).toEqual(["run_usd", "turn_usd", "tool_calls"]);
  });

  test("noop mode still accounts for costs but never enforces", () => {
    const policy = new NoopBudgetPolicy(config);
    const result = policy.decide(
      {
        turnUsd: 10,
        runUsd: 20,
        toolCallsPerRun: 10,
        toolCalls: [{ tool: "bash", usd: 1 }],
      },
      EMPTY_TRACE_READER,
    );
    expect(result.action).toBe("continue");
    expect(result.incrementalUsd).toBe(1);
    expect(result.exceeded).toEqual([]);
  });
});
