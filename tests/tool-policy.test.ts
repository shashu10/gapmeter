import { describe, expect, test } from "bun:test";
import { canonicalJson, sha256 } from "../src/kernel/canonical.ts";
import { EMPTY_TRACE_READER } from "../src/policies/types.ts";
import {
  MAX_RUN_RECOVERIES,
  ToolIntentLedger,
  ToolPolicy,
  classifyToolFailure,
  createToolIntentKey,
} from "../src/policies/tool.ts";

describe("ToolPolicy failure taxonomy", () => {
  test("classifies deterministic failures before semantic fallback", () => {
    expect(classifyToolFailure({ validationError: true, message: "bad args" })).toBe("schema");
    expect(classifyToolFailure({ exitCode: 127, stderr: "nope" })).toBe("not_found");
    expect(classifyToolFailure({ code: "ECONNRESET" })).toBe("transient");
    expect(classifyToolFailure({ statusCode: 503 })).toBe("transient");
    expect(classifyToolFailure({ code: "EACCES" })).toBe("permission");
    expect(classifyToolFailure({ budgetExceeded: true })).toBe("budget");
    expect(classifyToolFailure({ message: "tests failed" })).toBe("semantic");
  });
});

describe("ToolPolicy recovery bounds", () => {
  test("backs off transient failures at most through attempt three", async () => {
    const policy = new ToolPolicy({ baseBackoffMs: 100 });
    const base = {
      callId: "call-1",
      tool: "bash",
      args: { command: "make" },
      failure: { code: "ETIMEDOUT" },
      runRecoveryCount: 0,
      intentKey: "stable-intent",
    } as const;

    const first = await policy.decide({ ...base, attempt: 1 }, EMPTY_TRACE_READER);
    const same = await policy.decide({ ...base, attempt: 1 }, EMPTY_TRACE_READER);
    expect(first.strategy).toBe("backoff_retry");
    expect(first.retry).toBe(true);
    expect(first.delayMs).toBe(same.delayMs);

    const exhausted = await policy.decide(
      { ...base, attempt: 3, priorStrategies: ["backoff_retry", "backoff_retry"] },
      EMPTY_TRACE_READER,
    );
    expect(exhausted.strategy).toBe("replan");
    expect(exhausted.retry).toBe(false);
    expect(exhausted.metrics.loopPrevented).toBe(true);
  });

  test("repairs schema arguments only once and enforces the run cap", async () => {
    const policy = new ToolPolicy();
    const base = {
      callId: "call-2",
      tool: "write_file",
      args: { path: 42 },
      failure: { validationError: true },
      attempt: 1,
    } as const;

    expect((await policy.decide({ ...base, runRecoveryCount: 0 }, EMPTY_TRACE_READER)).strategy).toBe("repair_args");
    expect(
      (await policy.decide(
        { ...base, runRecoveryCount: 1, priorStrategies: ["repair_args"] },
        EMPTY_TRACE_READER,
      )).strategy,
    ).toBe("replan");

    const capped = await policy.decide({ ...base, runRecoveryCount: MAX_RUN_RECOVERIES }, EMPTY_TRACE_READER);
    expect(capped.strategy).toBe("abort");
    expect(capped.halt).toBe(true);
    expect(capped.metrics.recoveryInvoked).toBe(false);
  });

  test("uses an injected hook only for semantic triage", async () => {
    let calls = 0;
    const policy = new ToolPolicy({
      triage: (request) => {
        calls += 1;
        expect(request.tool).toBe("edit_file");
        return { strategy: "repair_args", repairedArgs: { old: "a", replacement: "b" } };
      },
    });

    const result = await policy.decide(
      {
        callId: "call-3",
        tool: "edit_file",
        args: { old: "missing" },
        failure: { message: "exact match was not unique" },
        attempt: 1,
        runRecoveryCount: 0,
      },
      EMPTY_TRACE_READER,
    );

    expect(calls).toBe(1);
    expect(result.strategy).toBe("repair_args");
    expect(result.repairedArgs).toEqual({ old: "a", replacement: "b" });
  });
});

describe("tool idempotency", () => {
  test("uses canonical arguments and plan-step sequence in the intent key", () => {
    const args = { content: "hello", path: "a.txt" };
    const reordered = { path: "a.txt", content: "hello" };
    const expected = sha256(`write_file${canonicalJson(args)}7`);

    expect(createToolIntentKey("write_file", args, 7)).toBe(expected);
    expect(createToolIntentKey("write_file", reordered, 7)).toBe(expected);
    expect(createToolIntentKey("write_file", reordered, 8)).not.toBe(expected);
  });

  test("deduplicates within a run without crossing run boundaries", () => {
    const ledger = new ToolIntentLedger<string>();
    expect(ledger.record("run-a", "intent", "first").result).toBe("first");
    expect(ledger.record("run-a", "intent", "second").result).toBe("first");
    expect(ledger.record("run-b", "intent", "other-run").result).toBe("other-run");
    expect(ledger.find("run-a", "intent")?.result).toBe("first");
  });
});
