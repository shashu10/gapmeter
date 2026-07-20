import type { Msg, MsgPart } from "../engines/types.ts";
import {
  ContextPolicy,
  type ContextEviction,
  type ContextLedger,
} from "../policies/context.ts";
import { EMPTY_TRACE_READER } from "../policies/types.ts";
import { canonicalJson, sha256 } from "./canonical.ts";

export const ATOMIC_TOOL_EXCHANGE_STRATEGY = "atomic_tool_exchange_v1" as const;

export interface AgentContextConfig {
  readonly budgetTokens: number;
  readonly preserveRecentTurns: number;
  readonly staleToolResultTurns: number;
  readonly charsPerToken: number;
  readonly strategy: typeof ATOMIC_TOOL_EXCHANGE_STRATEGY;
}

export interface ContextAssembly {
  readonly messages: readonly Msg[];
  readonly ledger: ContextLedger;
  readonly totalTokens: number;
  readonly originalTokens: number;
  readonly overBudget: boolean;
  readonly exhausted: boolean;
  readonly evictions: readonly ContextEviction[];
  readonly beforeBytes: number;
  readonly afterBytes: number;
}

interface AtomicToolExchange {
  readonly id: string;
  readonly turn: number;
  readonly assistant: Msg;
  readonly results: Msg;
  readonly content: string;
  readonly tools: readonly string[];
  readonly failed: boolean;
  readonly rejectedCompletion: boolean;
  readonly hash: string;
}

const encoder = new TextEncoder();

function countTokens(text: string, charsPerToken: number): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / charsPerToken);
}

function validateConfig(config: AgentContextConfig): void {
  if (!Number.isInteger(config.budgetTokens) || config.budgetTokens < 1) {
    throw new RangeError("context budgetTokens must be a positive integer");
  }
  for (const [name, value] of [
    ["preserveRecentTurns", config.preserveRecentTurns],
    ["staleToolResultTurns", config.staleToolResultTurns],
  ] as const) {
    if (!Number.isInteger(value) || value < 0) {
      throw new RangeError(`context ${name} must be a non-negative integer`);
    }
  }
  if (!Number.isFinite(config.charsPerToken) || config.charsPerToken <= 0) {
    throw new RangeError("context charsPerToken must be positive");
  }
  if (config.strategy !== ATOMIC_TOOL_EXCHANGE_STRATEGY) {
    throw new TypeError(`Unsupported context strategy: ${String(config.strategy)}`);
  }
}

function parts(message: Msg): readonly MsgPart[] {
  return typeof message.content === "string" ? [] : message.content;
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function toolExchange(assistant: Msg, results: Msg, turn: number): AtomicToolExchange {
  if (assistant.role !== "assistant" || results.role !== "user") {
    throw new TypeError(`Context turn ${turn} is not an assistant/tool-result exchange`);
  }
  const calls = parts(assistant).filter((part) => part.type === "tool_call");
  const outcomes = parts(results).filter((part) => part.type === "tool_result");
  const rejectedCompletion = calls.length === 0 && outcomes.length === 0;
  if (!rejectedCompletion && (calls.length === 0 || outcomes.length === 0)) {
    throw new TypeError(`Context turn ${turn} has an incomplete tool exchange`);
  }
  const callIds = sorted(calls.map((call) => call.callId));
  const resultIds = sorted(outcomes.map((outcome) => outcome.callId));
  if (new Set(callIds).size !== callIds.length || new Set(resultIds).size !== resultIds.length) {
    throw new TypeError(`Context turn ${turn} contains duplicate tool call IDs`);
  }
  if (canonicalJson(callIds) !== canonicalJson(resultIds)) {
    throw new TypeError(`Context turn ${turn} tool call/result IDs do not match`);
  }

  const content = canonicalJson({ assistant, results });
  return {
    id: `tool-turn:${turn}`,
    turn,
    assistant,
    results,
    content,
    tools: rejectedCompletion ? ["model_completion"] : calls.map((call) => call.name),
    failed: rejectedCompletion || outcomes.some((outcome) => outcome.isError === true),
    rejectedCompletion,
    hash: sha256(content),
  };
}

function parseExchanges(messages: readonly Msg[]): { instruction: Msg; exchanges: AtomicToolExchange[] } {
  const instruction = messages[0];
  if (instruction === undefined || instruction.role !== "user") {
    throw new TypeError("Context history must begin with a user instruction");
  }
  if ((messages.length - 1) % 2 !== 0) {
    throw new TypeError("Context history ended inside a tool exchange");
  }
  const exchanges: AtomicToolExchange[] = [];
  for (let index = 1, turn = 1; index < messages.length; index += 2, turn += 1) {
    const assistant = messages[index];
    const results = messages[index + 1];
    if (assistant === undefined || results === undefined) {
      throw new TypeError(`Context turn ${turn} is incomplete`);
    }
    exchanges.push(toolExchange(assistant, results, turn));
  }
  return { instruction, exchanges };
}

function appendInstructionContext(instruction: Msg, summaries: readonly string[]): Msg {
  if (summaries.length === 0) return instruction;
  const text = [
    "[Earlier tool history compacted; the current workspace is the source of truth.]",
    ...summaries.map((summary) => `- ${summary}`),
  ].join("\n");
  if (typeof instruction.content === "string") {
    return { ...instruction, content: `${instruction.content}\n\n${text}` };
  }
  return {
    ...instruction,
    content: [...instruction.content, { type: "text", text }],
  };
}

export function appendHarnessControl(messages: readonly Msg[], control: string | undefined): Msg[] {
  if (control === undefined || control.length === 0) return [...messages];
  const instruction = messages[0];
  if (instruction === undefined || instruction.role !== "user") {
    throw new TypeError("Harness control requires an initial user instruction");
  }
  const block = `[Harness control]\n${control}`;
  const controlled = typeof instruction.content === "string"
    ? { ...instruction, content: `${instruction.content}\n\n${block}` }
    : { ...instruction, content: [...instruction.content, { type: "text" as const, text: block }] };
  return [controlled, ...messages.slice(1)];
}

export async function assembleModelContext(options: {
  readonly messages: readonly Msg[];
  readonly system: string;
  readonly requestTurn: number;
  readonly config: AgentContextConfig;
}): Promise<ContextAssembly> {
  validateConfig(options.config);
  const { instruction, exchanges } = parseExchanges(options.messages);
  const tokenCounter = (text: string): number => countTokens(text, options.config.charsPerToken);
  const policy = new ContextPolicy({
    preserveRecentTurns: options.config.preserveRecentTurns,
    staleToolResultTurns: options.config.staleToolResultTurns,
    countTokens: tokenCounter,
  });
  const items = [
    {
      id: "system",
      source: "system" as const,
      content: options.system,
      tokens: tokenCounter(options.system),
    },
    {
      id: "instruction",
      source: "spec" as const,
      content: canonicalJson(instruction),
      tokens: tokenCounter(canonicalJson(instruction)),
    },
    ...exchanges.map((exchange) => ({
      id: exchange.id,
      source: exchange.failed ? "failed_branches" as const : "tool_results" as const,
      content: exchange.content,
      tokens: tokenCounter(exchange.content),
      turn: exchange.turn,
      tool: exchange.tools.join(","),
      hash: exchange.hash,
      ...(exchange.failed
        ? {
            failureSummary: exchange.rejectedCompletion
              ? `[rejected completion evicted: turn ${exchange.turn} hash=${exchange.hash}; the workspace still required a deliverable]`
              : `[failed tool exchange evicted: turn ${exchange.turn} tools=${exchange.tools.join(",")} hash=${exchange.hash}; re-run only if needed]`,
          }
        : {}),
    })),
  ];
  const decision = await policy.decide(
    {
      items,
      budgetTokens: options.config.budgetTokens,
      currentTurn: Math.max(0, options.requestTurn - 1),
    },
    EMPTY_TRACE_READER,
  );

  const decided = new Map(decision.items.map((item) => [item.id, item]));
  const summaries: string[] = [];
  const retained: AtomicToolExchange[] = [];
  for (const exchange of exchanges) {
    const item = decided.get(exchange.id);
    if (item === undefined) continue;
    if (item.compacted === true) summaries.push(item.content);
    else retained.push(exchange);
  }

  const requestMessages: Msg[] = [appendInstructionContext(instruction, summaries)];
  for (const exchange of retained) requestMessages.push(exchange.assistant, exchange.results);
  return {
    messages: requestMessages,
    ledger: decision.ledger,
    totalTokens: decision.totalTokens,
    originalTokens: decision.originalTokens,
    overBudget: decision.overBudget,
    exhausted: decision.exhausted,
    evictions: decision.evictions,
    beforeBytes: encoder.encode(canonicalJson(options.messages)).byteLength,
    afterBytes: encoder.encode(canonicalJson(requestMessages)).byteLength,
  };
}
