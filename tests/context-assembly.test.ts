import { describe, expect, test } from "bun:test";
import type { Msg } from "../src/engines/types.ts";
import {
  ATOMIC_TOOL_EXCHANGE_STRATEGY,
  assembleModelContext,
  type AgentContextConfig,
} from "../src/kernel/context-assembly.ts";

const roomyConfig: AgentContextConfig = {
  strategy: ATOMIC_TOOL_EXCHANGE_STRATEGY,
  budgetTokens: 100_000,
  preserveRecentTurns: 2,
  staleToolResultTurns: 1,
  charsPerToken: 1,
};

function toolIds(message: Msg, type: "tool_call" | "tool_result"): string[] {
  if (typeof message.content === "string") return [];
  return message.content
    .flatMap((part) => part.type !== "text" && part.type === type ? [part.callId] : [])
    .sort((left, right) => left.localeCompare(right));
}

function expectPairedToolHistory(messages: readonly Msg[]): void {
  expect((messages.length - 1) % 2).toBe(0);
  for (let index = 1; index < messages.length; index += 2) {
    const assistant = messages[index];
    const results = messages[index + 1];
    expect(assistant?.role).toBe("assistant");
    expect(results?.role).toBe("user");
    if (assistant === undefined || results === undefined) continue;
    expect(toolIds(assistant, "tool_call")).toEqual(toolIds(results, "tool_result"));
  }
}

describe("atomic model-context assembly", () => {
  test("retains a complete multi-call exchange byte-for-byte", async () => {
    const instruction: Msg = { role: "user", content: "Inspect both files." };
    const assistant: Msg = {
      role: "assistant",
      content: [
        { type: "text", text: "I will inspect both inputs." },
        { type: "tool_call", callId: "call-b", name: "read_file", argsJson: '{"path":"b.txt"}' },
        { type: "tool_call", callId: "call-a", name: "read_file", argsJson: '{"path":"a.txt"}' },
      ],
      providerData: {
        anthropic: {
          content: [
            { type: "text", text: "I will inspect both inputs." },
            { type: "tool_use", id: "call-b", name: "read_file", input: { path: "b.txt" } },
            { type: "tool_use", id: "call-a", name: "read_file", input: { path: "a.txt" } },
          ],
        },
      },
    };
    const results: Msg = {
      role: "user",
      content: [
        { type: "tool_result", callId: "call-a", content: "alpha" },
        { type: "tool_result", callId: "call-b", content: "beta" },
      ],
    };
    const messages = [instruction, assistant, results];

    const assembled = await assembleModelContext({
      messages,
      system: "Use tools carefully.",
      requestTurn: 2,
      config: roomyConfig,
    });

    expect(assembled.evictions).toEqual([]);
    expect(assembled.messages).toEqual(messages);
    expect(assembled.messages[1]?.providerData).toEqual(assistant.providerData);
    expectPairedToolHistory(assembled.messages);
  });

  test("accepts a rejected text completion as an atomic assistant/feedback pair", async () => {
    const messages: Msg[] = [
      { role: "user", content: "Create answer.txt." },
      { role: "assistant", content: [{ type: "text", text: "Everything is complete." }] },
      {
        role: "user",
        content: "Harness rejected completion because no persistent workspace change exists.",
      },
    ];

    const assembled = await assembleModelContext({
      messages,
      system: "Create the requested deliverable before finishing.",
      requestTurn: 2,
      config: roomyConfig,
    });

    expect(assembled.messages).toEqual(messages);
    expect(assembled.ledger.failed_branches).toBeGreaterThan(0);
    expect(assembled.evictions).toEqual([]);
  });

  test("evicts an old failed exchange without leaving an orphaned tool ID or Anthropic provider payload", async () => {
    const resurrectionSentinel = `RESURRECTION_SENTINEL_${"x".repeat(6_000)}`;
    const oldAssistant: Msg = {
      role: "assistant",
      content: [
        { type: "tool_call", callId: "old-call", name: "bash", argsJson: '{"command":"bad"}' },
      ],
      providerData: {
        anthropic: {
          content: [
            {
              type: "tool_use",
              id: "old-call",
              name: "bash",
              input: { command: resurrectionSentinel },
            },
          ],
        },
      },
    };
    const oldResults: Msg = {
      role: "user",
      content: [
        {
          type: "tool_result",
          callId: "old-call",
          content: `command failed: ${"diagnostic ".repeat(600)}`,
          isError: true,
        },
      ],
    };
    const recentAssistant: Msg = {
      role: "assistant",
      content: [
        { type: "tool_call", callId: "recent-call", name: "read_file", argsJson: '{"path":"answer.txt"}' },
      ],
      providerData: {
        anthropic: {
          content: [
            { type: "tool_use", id: "recent-call", name: "read_file", input: { path: "answer.txt" } },
          ],
        },
      },
    };
    const recentResults: Msg = {
      role: "user",
      content: [{ type: "tool_result", callId: "recent-call", content: "draft" }],
    };

    const assembled = await assembleModelContext({
      messages: [
        { role: "user", content: "Create and validate answer.txt." },
        oldAssistant,
        oldResults,
        recentAssistant,
        recentResults,
      ],
      system: "Work in the workspace.",
      requestTurn: 3,
      config: {
        ...roomyConfig,
        budgetTokens: 1_200,
        preserveRecentTurns: 1,
        staleToolResultTurns: 0,
      },
    });

    expect(assembled.evictions).toHaveLength(1);
    expect(assembled.evictions[0]).toMatchObject({
      id: "tool-turn:1",
      reason: "failed_branch",
    });
    expect(assembled.messages).toHaveLength(3);
    expect(assembled.messages[1]).toEqual(recentAssistant);
    expect(assembled.messages[2]).toEqual(recentResults);
    const serialized = JSON.stringify(assembled.messages);
    expect(serialized).not.toContain("old-call");
    expect(serialized).not.toContain("RESURRECTION_SENTINEL");
    expect(serialized).not.toContain("command failed");
    expect(serialized).toContain("failed tool exchange evicted");
    expect(serialized).toContain("recent-call");
    expect(assembled.beforeBytes).toBeGreaterThan(assembled.afterBytes);
    expectPairedToolHistory(assembled.messages);
  });
});
