import { z } from "zod";
import { resolve } from "node:path";
import type {
  ChatResponse,
  Engine,
  GenParams,
  JsonObject,
  ModelPricing,
  Msg,
  MsgPart,
  ToolSchema,
  Usage,
} from "../engines/types.ts";
import {
  ToolExecutionError,
  schemaFailure,
  toToolExecutionError,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolFailureClass,
} from "../tools/types.ts";
import { createToolIntentKey, ToolIntentLedger } from "../policies/tool.ts";
import {
  CAPABILITY_AWARE_VALIDATION_V20_STRATEGY,
  COMMENT_AWARE_V12_STRATEGY,
  COMMAND_VALIDATION_V7_STRATEGY,
  EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY,
  ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY,
  INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY,
  MATERIAL_DELIVERABLE_V10_STRATEGY,
  PATH_CONSTRAINED_V8_STRATEGY,
  PERIODIC_MATERIAL_V11_STRATEGY,
  POST_DRAFT_REWRITE_V9_STRATEGY,
  REQUESTED_DELIVERABLE_V5_STRATEGY,
  SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY,
  TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY,
  TREE_VERIFIED_V13_STRATEGY,
  VERIFIED_COMPLETION_V6_STRATEGY,
  VALIDATION_EVIDENCE_V4_STRATEGY,
  VALIDATION_RECOVERY_V3_STRATEGY,
  WORKSPACE_PROGRESS_STRATEGY,
  WorkspaceProgressOrchestrationPolicy,
  type WorkspaceProgressConfig,
} from "../policies/orchestration.ts";
import { EMPTY_TRACE_READER } from "../policies/types.ts";
import { canonicalJson } from "./canonical.ts";
import {
  appendHarnessControl,
  assembleModelContext,
  type AgentContextConfig,
} from "./context-assembly.ts";
import type { Cost, EventPayload, KernelEvent, MessageRef, StoredContent } from "./events.ts";
import type { Checkpoint, CheckpointProvider } from "./checkpoint.ts";
import type { RunSession } from "./run.ts";
import { readTraceFile } from "./trace.ts";
import {
  extractRequestedDeliverables,
  type RequestedDeliverable,
} from "./requested-deliverables.ts";

export interface AgentRunnerOptions {
  session: RunSession;
  engine: Engine;
  tools: readonly ToolDefinition[];
  workspace: string;
  system: string;
  instruction: string;
  params?: GenParams;
  pricing?: ModelPricing;
  costForResponse?: (response: ChatResponse) => Cost;
  maxTurns?: number;
  maxUsd?: number;
  context?: AgentContextConfig;
  orchestration?: WorkspaceProgressConfig;
  allowNetwork?: boolean;
  /** Replay hook for traces that crossed a crash boundary before accounting was appended. */
  shouldEmitBudgetTick?: () => boolean;
  checkpointManager?: CheckpointProvider;
  signal?: AbortSignal;
}

export interface AgentRunResult {
  runId: string;
  status: "completed" | "failed" | "aborted";
  turns: number;
  text?: string;
}

export const SIGNAL_ABORT_REASON = "Run aborted by signal";
export const OUTPUT_LIMIT_REASON = "Model stopped at its output-token limit before completing the task";
const RUN_COST_LIMIT_STOP_REASON = "budget_exceeded";
export const WORKSPACE_PROGRESS_REQUIRED_STOP_REASON = "workspace_progress_required";
export const WORKSPACE_PROGRESS_REQUIRED_FEEDBACK =
  "Harness rejected completion because no persistent workspace change exists. Create or update the requested deliverable in the workspace before finishing.";
export const AFFIRMATIVE_VALIDATION_REQUIRED_STOP_REASON = "affirmative_validation_required";
export const AFFIRMATIVE_VALIDATION_REQUIRED_FEEDBACK =
  "Harness rejected completion because the requested deliverable has not passed a fail-loud validation since its latest change. Continue implementing if needed, then run one focused command against the task's exact interface that exits nonzero on any mismatch before finishing.";
export const RESPONSE_ONLY_TOOL_CALL_STOP_REASON = "response_only_tool_call";
export const RESPONSE_ONLY_TOOL_CALL_REASON =
  "Model returned or signaled a tool call during the reserved response-only turn; no tools were executed";
export const FINAL_RESPONSE_RESERVED_STOP_REASON = "final_response_reserved";
export const FINAL_RESPONSE_RESERVED_FEEDBACK =
  "Harness reserved a separate response-only completion turn. Give the concise final result now; tools will be disabled.";
export const EMPTY_COMPLETION_RESPONSE_STOP_REASON = "empty_completion_response";
export const EMPTY_COMPLETION_RESPONSE_REASON =
  "Model returned no non-whitespace text during the reserved completion turn";
export const EMPTY_COMPLETION_RETRY_STOP_REASON = "empty_completion_retry";
export const EMPTY_COMPLETION_RETRY_FEEDBACK =
  "Harness received an empty response during the reserved completion turn. Reply now with one concise, non-whitespace completion summary. Tools remain disabled; do not continue work.";
export const TRUNCATED_VALIDATION_RESPONSE_STOP_REASON = "truncated_validation_response";
export const TRUNCATED_VALIDATION_RESPONSE_FEEDBACK =
  "Harness preserved the validation allowance because the response ended at max_tokens before producing a complete tool call. Retry with one compact, schema-valid tool call and no exploratory preamble.";
export const TRUNCATED_COMPLETION_RECOVERY_STOP_REASON = "truncated_completion_recovery";
export const TRUNCATED_COMPLETION_ASSISTANT_MARKER =
  "[Harness discarded the previous assistant response because it ended at max_tokens.]";
export const TRUNCATED_COMPLETION_RECOVERY_FEEDBACK =
  "Harness preserved the existing workspace and prior tool evidence after a truncated completion response. Tools are re-enabled for one bounded recovery. Use one compact correction or validation step focused on the remaining acceptance gap; do not repeat plans or the truncated prose.";
export const UNRESOLVED_COMPLETION_RESPONSE_STOP_REASON = "unresolved_completion_response";
export const UNRESOLVED_COMPLETION_RESPONSE_FEEDBACK =
  "Harness rejected completion because the response explicitly identified unfinished work. Tools will be re-enabled for one bounded correction turn. Correct the requested deliverable before validating and finishing; do not merely restate the remaining work.";

/** Internal replay-safe marker for an engine request that ended by cancellation. */
export class AgentAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentAbortError";
  }
}

interface PriorToolResult {
  output: string;
  durationMs: number;
  storedOutput: StoredContent;
}

interface LedgerSeed {
  intentKey: string;
  result: PriorToolResult;
}

interface InitialAgentState {
  messages: Msg[];
  firstTurn: number;
  ledger: LedgerSeed[];
  progress: {
    workspaceDiffersFromBaseline: boolean;
    consecutiveNoProgressTurns: number;
    consecutiveValidationFailureTurns: number;
    consecutiveValidationEnvironmentBlockTurns: number;
    validationDependencyRecoveryTurnsUsed: number;
    requiredDeliverablesSatisfied: boolean;
    satisfiedDeliverablePaths: string[];
    affirmativeValidationCompleted: boolean;
    emptyCompletionRetriesUsed: number;
    finalizationInterventions: number;
  };
  terminal?: {
    status: "completed" | "failed" | "aborted";
    turns: number;
    reason?: string;
    text?: string;
  };
}

type TurnProgress = Pick<
  EventPayload<"turn.end">,
  | "workspaceChanged"
  | "workspaceDiffersFromBaseline"
  | "consecutiveNoProgressTurns"
  | "consecutiveValidationFailureTurns"
  | "consecutiveValidationEnvironmentBlockTurns"
  | "validationDependencyRecoveryTurnsUsed"
  | "requiredDeliverablesSatisfied"
  | "satisfiedDeliverablePaths"
  | "affirmativeValidationCompleted"
  | "validationEvidenceRejected"
  | "emptyCompletionRetriesUsed"
  | "finalizationInterventions"
>;

interface ToolExecutionOutcome {
  output: string;
  isError: boolean;
  workspaceChanged: boolean;
  gitTree?: string;
  failureClass?: ToolFailureClass;
  failureCode?: string;
}

function compactRecord(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function priceUsage(usage: Usage, pricing?: ModelPricing): Cost {
  const cost: Cost = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  };
  if (usage.cacheReadTokens !== undefined) cost.cacheReadTokens = usage.cacheReadTokens;
  if (pricing !== undefined) {
    const input = usage.inputTokens * pricing.inputPerMtok;
    const output = usage.outputTokens * pricing.outputPerMtok;
    const cacheRead = (usage.cacheReadTokens ?? 0) * (pricing.cacheReadPerMtok ?? pricing.inputPerMtok);
    const cacheWrite = (usage.cacheWriteTokens ?? 0) * (pricing.cacheWritePerMtok ?? pricing.inputPerMtok);
    cost.usd = (input + output + cacheRead + cacheWrite) / 1_000_000;
  }
  return cost;
}

async function messageRefs(session: RunSession, messages: readonly Msg[]): Promise<MessageRef[]> {
  return Promise.all(
    messages.map(async (message) => ({
      role: message.role,
      content: await session.blobs.storeText(canonicalJson(message)),
    })),
  );
}

function engineToolSchemas(tools: readonly ToolDefinition[]): ToolSchema[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.inputSchema) as JsonObject,
  }));
}

function constrainDirectWritePathSchemas(
  schemas: readonly ToolSchema[],
  definitions: ReadonlyMap<string, ToolDefinition>,
  paths: readonly string[],
  requireMaterialContent = false,
): ToolSchema[] {
  const choices = [...new Set(paths.flatMap((path) => [path, `/app/${path}`]))];
  return schemas.map((schema) => {
    if (definitions.get(schema.name)?.progressRole !== "direct_workspace_write") return schema;
    const properties = schema.inputSchema.properties;
    if (typeof properties !== "object" || properties === null || Array.isArray(properties)) return schema;
    return {
      ...schema,
      inputSchema: {
        ...schema.inputSchema,
        properties: {
          ...properties,
          path: {
            type: "string",
            enum: choices,
            description: "Write the explicitly requested deliverable at one of these exact paths.",
          },
          ...(requireMaterialContent && schema.name === "write_file"
            ? {
                content: {
                  ...(typeof properties.content === "object"
                    && properties.content !== null
                    && !Array.isArray(properties.content)
                    ? properties.content
                    : { type: "string" }),
                  description:
                    "Complete, substantive UTF-8 deliverable contents. Placeholder-, TODO-, WIP-, stub-, scratch-, or comment-only content does not count as progress and may be rejected before replacing the existing deliverable.",
                },
              }
            : {}),
        },
      },
    };
  });
}

async function responsePayload(session: RunSession, response: ChatResponse): Promise<EventPayload<"model.response">> {
  const payload: EventPayload<"model.response"> = {
    stopReason: response.stopReason,
    raw: await session.blobs.putText(canonicalJson(response.raw), "application/json"),
  };
  if (response.text !== undefined) payload.text = await session.blobs.storeText(response.text);
  if (response.toolCalls !== undefined) payload.toolCalls = response.toolCalls;
  if (response.assistantMessage !== undefined) {
    payload.assistantMessage = await session.blobs.storeText(canonicalJson(response.assistantMessage));
  }
  return payload;
}

function assistantMessage(response: ChatResponse): Msg {
  const parts: MsgPart[] = [];
  if (response.text !== undefined && response.text.length > 0) parts.push({ type: "text", text: response.text });
  for (const call of response.toolCalls ?? []) {
    parts.push({ type: "tool_call", callId: call.callId, name: call.name, argsJson: call.argsJson });
  }
  return { role: "assistant", content: parts };
}

function nonEmptyResponseText(response: ChatResponse): string | undefined {
  if (response.text?.trim()) return response.text;
  const content = response.assistantMessage?.content;
  if (typeof content === "string") return content.trim() ? content : undefined;
  if (Array.isArray(content)) {
    const text = content
      .filter((part): part is Extract<MsgPart, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("");
    return text.trim() ? text : undefined;
  }
  return undefined;
}

const UNRESOLVED_COMPLETION_PATTERNS = [
  /\b(?:i|we)\s+(?:still\s+)?(?:need|have)\s+to\b/i,
  /\b(?:let me|i(?:'ll|\s+will)|we(?:'ll|\s+will))\s+(?:now\s+)?(?:fix|change|update|run|test|check|verify|investigate|continue|implement|complete)\b/i,
  /\b(?:not|isn't|aren't|wasn't|weren't|doesn't|don't)\s+(?:yet\s+)?(?:complete|completed|finished|done|working|passing)\b/i,
  /\b(?:still|remains?|remaining)\s+(?:broken|failing|incorrect|unfinished|unresolved|to\s+be\s+(?:done|fixed|implemented))\b/i,
] as const;

function responseIdentifiesUnfinishedWork(text: string): boolean {
  return UNRESOLVED_COMPLETION_PATTERNS.some((pattern) => pattern.test(text));
}

const INCOMPLETE_COMPLETION_PATTERNS = [
  /\b(?:let me|i(?:'ll|\s+will)|we(?:'ll|\s+will))\s+(?:now\s+)?(?:look|read|inspect|examine|review|understand|start|try|work|explore|analy[sz]e)\b/i,
  /\b(?:next|now),?\s+(?:i|we)\s+(?:will|need\s+to|should)\b/i,
] as const;

const ONGOING_ACTION_COMPLETION_PATTERN =
  /(?:^|[.!?]\s*)(?:confirming|verifying|validating|testing|checking|retesting|debugging|fixing|updating|implementing|investigating)\b/i;

function responseIsIncomplete(text: string, rejectOngoingAction = false): boolean {
  return responseIdentifiesUnfinishedWork(text)
    || INCOMPLETE_COMPLETION_PATTERNS.some((pattern) => pattern.test(text))
    || (rejectOngoingAction && ONGOING_ACTION_COMPLETION_PATTERN.test(text));
}

const MISSING_VALIDATION_RUNTIME_PATTERN =
  /(?:ModuleNotFoundError|No module named|command not found|executable file not found|cannot execute: required file not found)/i;

const VALIDATION_PATH_POLICY_FAILURE_CODES = new Set([
  "ABSOLUTE_PATH_DENIED",
  "BASH_PATH_DENIED",
  "PARENT_PATH_DENIED",
  "SYMLINK_DENIED",
  "WORKSPACE_ESCAPE",
]);

function validationBlockedByEnvironment(
  outcome: ToolExecutionOutcome,
  excludePathPolicyFailures = false,
): boolean {
  if (!outcome.isError) return false;
  if (
    excludePathPolicyFailures
    && outcome.failureCode !== undefined
    && VALIDATION_PATH_POLICY_FAILURE_CODES.has(outcome.failureCode)
  ) {
    return false;
  }
  if (
    outcome.failureClass === "not_found"
    || outcome.failureClass === "permission"
    || outcome.failureClass === "transient"
  ) {
    return true;
  }
  return outcome.failureClass === "semantic"
    && MISSING_VALIDATION_RUNTIME_PATTERN.test(outcome.output);
}

function requestedDeliverablesTouchedByCall(
  call: { name: string; argsJson: string },
  deliverables: readonly RequestedDeliverable[],
  workspace: string,
): RequestedDeliverable[] {
  try {
    const value = JSON.parse(call.argsJson) as unknown;
    if (typeof value !== "object" || value === null) return [];
    if ("path" in value) {
      const rawPath = (value as { path?: unknown }).path;
      if (typeof rawPath !== "string") return [];
      const absolutePath = rawPath.startsWith("/app/")
        ? resolve(workspace, rawPath.slice("/app/".length))
        : resolve(workspace, rawPath);
      return deliverables.filter((deliverable) => deliverable.absolutePath === absolutePath);
    }
    if (call.name !== "bash" || !("command" in value)) return [];
    const command = (value as { command?: unknown }).command;
    if (typeof command !== "string") return [];
    return deliverables.filter((deliverable) => bashCommandWritesDeliverable(command, deliverable));
  } catch {
    return [];
  }
}

function directWriteContainsMaterialContent(
  call: { name: string; argsJson: string },
  commentAwarePlaceholderDetection: boolean,
  rejectAllCommentOnlyContent = false,
): boolean {
  if (call.name === "bash") return true;
  try {
    const value = JSON.parse(call.argsJson) as unknown;
    if (typeof value !== "object" || value === null) return false;
    const candidate = call.name === "write_file"
      ? (value as { content?: unknown }).content
      : call.name === "edit_file"
        ? (value as { new_text?: unknown }).new_text
        : undefined;
    if (typeof candidate !== "string") return true;
    const normalized = candidate
      .trim()
      .replace(/^(?:[#;]|\/\/|\/\*+|\*+)\s*/gmu, "")
      .replace(/\*\/$/u, "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, " ")
      .trim();
    if (normalized.length === 0) return false;
    const nonblankLines = candidate.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    const commentOnly = nonblankLines.length > 0
      && nonblankLines.every((line) => /^(?:[#;]|\/\/|\/\*|\*|\*\/)/u.test(line));
    const containsPlaceholderMarker = /\b(?:placeholder\d*|todo|wip|stub|not implemented|coming soon)\b/u.test(
      normalized,
    );
    if (rejectAllCommentOnlyContent && commentOnly) return false;
    if (commentAwarePlaceholderDetection && commentOnly && containsPlaceholderMarker) return false;
    return !/^(?:placeholder\d*|todo|wip|stub)\b/u.test(normalized)
      && !/^(?:not implemented|coming soon)\b/u.test(normalized);
  } catch {
    return true;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function bashCommandWritesDeliverable(command: string, deliverable: RequestedDeliverable): boolean {
  const pathCandidates = [
    deliverable.absolutePath,
    `/app/${deliverable.displayPath}`,
    deliverable.displayPath,
  ];
  return pathCandidates.some((path) => {
    const literal = escapeRegExp(path);
    const quotedPath = `["']?${literal}["']?`;
    return new RegExp(`(?:>>|>)\\s*${quotedPath}(?:\\s|$)`, "u").test(command)
      || new RegExp(`\\btee(?:\\s+-a)?\\s+${quotedPath}(?:\\s|$)`, "u").test(command)
      || new RegExp(`\\b(?:touch|truncate)\\b[^\\n;&|]*${quotedPath}(?:\\s|$)`, "u").test(command)
      || new RegExp(`\\b(?:cp|mv|install)\\b[^\\n;&|]*\\s${quotedPath}(?:\\s|$)`, "u").test(command)
      || new RegExp(
        `(?:Path|open)\\s*\\(\\s*["']${literal}["'][^\\n]*?(?:write_(?:text|bytes)|["'](?:w|a|x)[+b]?["'])`,
        "u",
      ).test(command);
  });
}

function bashCommand(argsJson: string): string | undefined {
  try {
    const value = JSON.parse(argsJson) as unknown;
    if (typeof value !== "object" || value === null || !("command" in value)) return undefined;
    const command = (value as { command?: unknown }).command;
    return typeof command === "string" ? command : undefined;
  } catch {
    return undefined;
  }
}

function outputShowsValidationFailure(output: string): boolean {
  return /(?:^|\n)\s*(?:✗|FAIL(?:ED|URE)?\b|AssertionError\b|Traceback\b)/i.test(output)
    || /\bExpected\s*:[\s\S]{0,500}\bGot\s*:/i.test(output)
    || /\bExpected\b[^\n]{0,300}\bbut\s+got\b/i.test(output);
}

function commandLooksLikeValidation(command: string): boolean {
  return /\b(?:assert|expected|test_cases?|test_lines?|matches|findall|pytest|unittest)\b/i.test(command)
    || /\b(?:bun|npm|pnpm|yarn|go|cargo|mvn|gradle|ctest)\s+test\b/i.test(command);
}

function commandEnforcesValidationFailure(command: string): boolean {
  return /\bassert\b|\braise\b|\bsys\.exit\s*\(|\bexit\s+[1-9][0-9]*\b|\|\|\s*(?:exit\b|false\b)/i.test(command)
    || /\b(?:pytest|unittest|ctest)\b|\b(?:bun|npm|pnpm|yarn|go|cargo|mvn|gradle)\s+test\b/i.test(command)
    || /\bpython(?:3)?\b[^\n]*(?:test|check|validat)[^\s]*\.py\b/i.test(command)
    || /\b(?:cmp|diff)\b|\bgrep\s+[^\n]*-[^\n]*q\b/i.test(command)
    || /(?:^|[;&|]\s*)(?:test\s+|\[\[?\s)/m.test(command);
}

function acceptsAffirmativeValidationEvidence(
  call: { name: string; argsJson: string },
  output: string,
): boolean {
  if (call.name !== "bash" || outputShowsValidationFailure(output)) return false;
  const command = bashCommand(call.argsJson);
  return command !== undefined && commandEnforcesValidationFailure(command);
}

function commandEnforcesValidationFailureAtCommandPosition(command: string): boolean {
  return /\bassert\b|\braise\b|\bsys\.exit\s*\(|\bexit\s+[1-9][0-9]*\b|\|\|\s*(?:exit\b|false\b)/i.test(command)
    || /\b(?:pytest|unittest|ctest)\b|\b(?:bun|npm|pnpm|yarn|go|cargo|mvn|gradle)\s+test\b/i.test(command)
    || /\bpython(?:3)?\b[^\n]*(?:test|check|validat)[^\s]*\.py\b/i.test(command)
    || /(?:^|[\n;&|]\s*)(?:cmp|diff)\s+[^\n;&|]+/im.test(command)
    || /(?:^|[\n;&|]\s*)grep\s+[^\n;&|]*-[^\n;&|]*q\b/im.test(command)
    || /(?:^|[;&|]\s*)(?:test\s+|\[\[?\s)/m.test(command);
}

function acceptsCommandPositionValidationEvidence(
  call: { name: string; argsJson: string },
  output: string,
): boolean {
  if (call.name !== "bash" || outputShowsValidationFailure(output)) return false;
  const command = bashCommand(call.argsJson);
  return command !== undefined && commandEnforcesValidationFailureAtCommandPosition(command);
}

function rejectsValidationEvidence(call: { name: string; argsJson: string }, output: string): boolean {
  if (call.name !== "bash") return false;
  if (outputShowsValidationFailure(output)) return true;
  const command = bashCommand(call.argsJson);
  return command !== undefined
    && commandLooksLikeValidation(command)
    && !commandEnforcesValidationFailure(command);
}

async function storedText(session: RunSession, content: StoredContent | undefined): Promise<string | undefined> {
  if (content === undefined || typeof content === "string") return content;
  return session.blobs.getText(content);
}

interface ToolErrorContent {
  message: string;
  code?: string;
  hint?: string;
  output?: string;
}

function optionalNonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function modelVisibleToolError(error: ToolErrorContent): string {
  const code = optionalNonEmpty(error.code);
  const lines = [code === undefined ? error.message : `Error [${code}]: ${error.message}`];
  if (error.output !== undefined) lines.push(`Output:\n${error.output}`);
  const hint = optionalNonEmpty(error.hint);
  if (hint !== undefined) lines.push(`Hint: ${hint}`);
  return lines.join("\n");
}

async function toolErrorPayload(
  session: RunSession,
  callId: string,
  failure: ToolExecutionError,
): Promise<EventPayload<"tool.error">> {
  const code = optionalNonEmpty(failure.code);
  const hint = optionalNonEmpty(failure.hint);
  const output = failure.output === undefined ? undefined : await session.blobs.storeText(failure.output);
  return {
    callId,
    ok: false,
    failureClass: failure.failureClass,
    message: failure.message,
    ...(code === undefined ? {} : { code }),
    ...(hint === undefined ? {} : { hint }),
    ...(output === undefined ? {} : { output }),
    retriable: failure.retriable,
    attempt: 1,
  };
}

function parseStoredMessage(text: string): Msg {
  const value = JSON.parse(text) as unknown;
  if (typeof value !== "object" || value === null || !("role" in value) || !("content" in value)) {
    throw new TypeError("Stored assistant message is malformed");
  }
  const role = (value as { role?: unknown }).role;
  if (role !== "assistant") throw new TypeError("Stored model response must have the assistant role");
  return value as Msg;
}

async function reconstructAgentState(
  session: RunSession,
  events: readonly KernelEvent[],
  fallbackInstruction: string,
): Promise<InitialAgentState> {
  const start = events[0] as KernelEvent<EventPayload<"run.start">> | undefined;
  const instruction = start === undefined
    ? fallbackInstruction
    : (await storedText(session, start.payload.instruction)) ?? fallbackInstruction;
  const messages: Msg[] = [{ role: "user", content: instruction }];
  const ledger: LedgerSeed[] = [];
  const calls = new Map<string, { intentKey: string; sideEffect: "none" | "workspace" | "external" }>();
  let toolResults: MsgPart[] = [];
  let lastTurn = 0;
  let responseSeen = false;
  let responseText: string | undefined;
  let responseStopReason: string | undefined;
  let modelError: EventPayload<"model.error"> | undefined;
  let terminal: InitialAgentState["terminal"];
  let workspaceDiffersFromBaseline = false;
  let consecutiveNoProgressTurns = 0;
  let consecutiveValidationFailureTurns = 0;
  let consecutiveValidationEnvironmentBlockTurns = 0;
  let validationDependencyRecoveryTurnsUsed = 0;
  let requiredDeliverablesSatisfied = false;
  let satisfiedDeliverablePaths: string[] = [];
  let affirmativeValidationCompleted = false;
  let emptyCompletionRetriesUsed = 0;
  let finalizationInterventions = 0;

  for (const event of events) {
    switch (event.type) {
      case "turn.start":
        responseSeen = false;
        responseText = undefined;
        responseStopReason = undefined;
        modelError = undefined;
        terminal = undefined;
        break;
      case "model.response": {
        const payload = event.payload as EventPayload<"model.response">;
        responseSeen = true;
        responseText = await storedText(session, payload.text);
        responseStopReason = payload.stopReason;
        const encoded = await storedText(session, payload.assistantMessage);
        if (encoded !== undefined) {
          messages.push(parseStoredMessage(encoded));
        } else {
          messages.push(assistantMessage({
            text: await storedText(session, payload.text),
            toolCalls: payload.toolCalls,
            stopReason: payload.stopReason,
            usage: { inputTokens: 0, outputTokens: 0 },
            raw: null,
          }));
        }
        break;
      }
      case "tool.call": {
        const payload = event.payload as EventPayload<"tool.call">;
        calls.set(payload.callId, { intentKey: payload.intentKey, sideEffect: event.sideEffect });
        break;
      }
      case "tool.result": {
        const payload = event.payload as EventPayload<"tool.result">;
        const output = (await storedText(session, payload.output)) ?? "";
        toolResults.push({ type: "tool_result", callId: payload.callId, content: output });
        const call = calls.get(payload.callId);
        if (call !== undefined && call.sideEffect !== "none") {
          ledger.push({
            intentKey: call.intentKey,
            result: { output, durationMs: payload.durationMs, storedOutput: payload.output },
          });
        }
        break;
      }
      case "tool.error": {
        const payload = event.payload as EventPayload<"tool.error">;
        toolResults.push({
          type: "tool_result",
          callId: payload.callId,
          content: modelVisibleToolError({
            message: payload.message,
            code: payload.code,
            hint: payload.hint,
            output: await storedText(session, payload.output),
          }),
          isError: true,
        });
        break;
      }
      case "model.error":
        modelError = event.payload as EventPayload<"model.error">;
        break;
      case "budget.exceeded": {
        const payload = event.payload as EventPayload<"budget.exceeded">;
        terminal = {
          status: "aborted",
          turns: lastTurn,
          reason: payload.kind === "run_usd"
            ? budgetExceededReason(payload.observed, payload.limit)
            : `Budget ${payload.kind} exceeded: ${payload.observed} > ${payload.limit}`,
        };
        break;
      }
      case "turn.end": {
        const payload = event.payload as EventPayload<"turn.end">;
        lastTurn = Math.max(lastTurn, payload.turn);
        if (toolResults.length > 0) messages.push({ role: "user", content: toolResults });
        toolResults = [];
        workspaceDiffersFromBaseline = payload.workspaceDiffersFromBaseline ?? workspaceDiffersFromBaseline;
        consecutiveNoProgressTurns = payload.consecutiveNoProgressTurns ?? consecutiveNoProgressTurns;
        consecutiveValidationFailureTurns = payload.consecutiveValidationFailureTurns
          ?? consecutiveValidationFailureTurns;
        consecutiveValidationEnvironmentBlockTurns =
          payload.consecutiveValidationEnvironmentBlockTurns
          ?? consecutiveValidationEnvironmentBlockTurns;
        validationDependencyRecoveryTurnsUsed = payload.validationDependencyRecoveryTurnsUsed
          ?? validationDependencyRecoveryTurnsUsed;
        requiredDeliverablesSatisfied = payload.requiredDeliverablesSatisfied
          ?? requiredDeliverablesSatisfied;
        satisfiedDeliverablePaths = payload.satisfiedDeliverablePaths
          ?? satisfiedDeliverablePaths;
        affirmativeValidationCompleted = payload.affirmativeValidationCompleted
          ?? affirmativeValidationCompleted;
        emptyCompletionRetriesUsed = payload.emptyCompletionRetriesUsed
          ?? emptyCompletionRetriesUsed;
        finalizationInterventions = payload.finalizationInterventions ?? finalizationInterventions;
        if (modelError !== undefined) {
          terminal = {
            status: modelError.aborted === true ? "aborted" : "failed",
            turns: payload.turn,
            reason: modelError.message,
          };
        } else if (payload.stopReason === RUN_COST_LIMIT_STOP_REASON) {
          // A crash can occur after the terminal turn boundary but before the
          // final run.end. Preserve the halt instead of mistaking the zero
          // executed tools for a successful text-only response.
          const reason = terminal?.status === "aborted" ? terminal.reason : undefined;
          terminal = {
            status: "aborted",
            turns: payload.turn,
            reason: reason ?? "Run cost limit exceeded before requested tools were executed",
          };
        } else if (payload.stopReason === WORKSPACE_PROGRESS_REQUIRED_STOP_REASON) {
          messages.push({ role: "user", content: WORKSPACE_PROGRESS_REQUIRED_FEEDBACK });
          terminal = undefined;
        } else if (payload.stopReason === AFFIRMATIVE_VALIDATION_REQUIRED_STOP_REASON) {
          messages.push({ role: "user", content: AFFIRMATIVE_VALIDATION_REQUIRED_FEEDBACK });
          terminal = undefined;
        } else if (payload.stopReason === FINAL_RESPONSE_RESERVED_STOP_REASON) {
          messages.push({ role: "user", content: FINAL_RESPONSE_RESERVED_FEEDBACK });
          terminal = undefined;
        } else if (payload.stopReason === TRUNCATED_VALIDATION_RESPONSE_STOP_REASON) {
          messages.push({ role: "user", content: TRUNCATED_VALIDATION_RESPONSE_FEEDBACK });
          terminal = undefined;
        } else if (payload.stopReason === TRUNCATED_COMPLETION_RECOVERY_STOP_REASON) {
          messages[messages.length - 1] = {
            role: "assistant",
            content: TRUNCATED_COMPLETION_ASSISTANT_MARKER,
          };
          messages.push({ role: "user", content: TRUNCATED_COMPLETION_RECOVERY_FEEDBACK });
          terminal = undefined;
        } else if (payload.stopReason === UNRESOLVED_COMPLETION_RESPONSE_STOP_REASON) {
          messages.push({ role: "user", content: UNRESOLVED_COMPLETION_RESPONSE_FEEDBACK });
          terminal = undefined;
        } else if (payload.stopReason === EMPTY_COMPLETION_RETRY_STOP_REASON) {
          messages.push({ role: "user", content: EMPTY_COMPLETION_RETRY_FEEDBACK });
          terminal = undefined;
        } else if (payload.stopReason === RESPONSE_ONLY_TOOL_CALL_STOP_REASON) {
          terminal = {
            status: "aborted",
            turns: payload.turn,
            reason: RESPONSE_ONLY_TOOL_CALL_REASON,
          };
        } else if (payload.stopReason === EMPTY_COMPLETION_RESPONSE_STOP_REASON) {
          terminal = {
            status: "aborted",
            turns: payload.turn,
            reason: EMPTY_COMPLETION_RESPONSE_REASON,
          };
        } else if (responseSeen && payload.toolCalls === 0) {
          terminal = {
            status: responseStopReason === "max_tokens" ? "aborted" : "completed",
            turns: payload.turn,
            ...(responseStopReason === "max_tokens" ? { reason: OUTPUT_LIMIT_REASON } : {}),
            ...(responseText === undefined ? {} : { text: responseText }),
          };
        }
        break;
      }
    }
  }

  return {
    messages,
    firstTurn: lastTurn + 1,
    ledger,
    progress: {
      workspaceDiffersFromBaseline,
      consecutiveNoProgressTurns,
      consecutiveValidationFailureTurns,
      consecutiveValidationEnvironmentBlockTurns,
      validationDependencyRecoveryTurnsUsed,
      requiredDeliverablesSatisfied,
      satisfiedDeliverablePaths,
      affirmativeValidationCompleted,
      emptyCompletionRetriesUsed,
      finalizationInterventions,
    },
    ...(terminal === undefined ? {} : { terminal }),
  };
}

function durationFromMetadata(metadata: Readonly<Record<string, unknown>> | undefined, measured: number): number {
  const recorded = metadata?.durationMs;
  return typeof recorded === "number" && Number.isFinite(recorded) && recorded >= 0 ? recorded : measured;
}

function readableError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortReason(error: unknown, signal: AbortSignal | undefined): string {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string" && reason.length > 0) return reason;
  return readableError(error) || "Model request aborted";
}

function budgetExceededReason(observed: number, limit: number): string {
  return `Run cost $${observed.toFixed(6)} exceeded the $${limit.toFixed(2)} cap`;
}

export class AgentRunner {
  readonly #options: AgentRunnerOptions;
  readonly #definitions: Map<string, ToolDefinition>;
  readonly #toolSchemas: ToolSchema[];
  readonly #ledger = new ToolIntentLedger<PriorToolResult>();

  constructor(options: AgentRunnerOptions) {
    const maxTurns = options.maxTurns ?? 40;
    if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new RangeError("maxTurns must be a positive integer");
    if (options.maxUsd !== undefined && (!Number.isFinite(options.maxUsd) || options.maxUsd < 0)) {
      throw new RangeError("maxUsd must be a finite non-negative number");
    }
    if (options.workspace !== options.session.workspace) {
      throw new Error("AgentRunner workspace must match the RunSession workspace");
    }
    this.#options = options;
    this.#definitions = new Map(options.tools.map((tool) => [tool.name, tool]));
    if (this.#definitions.size !== options.tools.length) throw new Error("Tool names must be unique");
    this.#toolSchemas = engineToolSchemas(options.tools);
  }

  async run(): Promise<AgentRunResult> {
    const { session, engine } = this.#options;
    const maxTurns = this.#options.maxTurns ?? 40;
    const maxUsd = this.#options.maxUsd;
    const params = this.#options.params ?? {};
    const trace = await readTraceFile(session.writer.path);
    // A resumed process must inherit the spend already recorded in the trace.
    // Summing response costs also covers a crash after turn.end but before its
    // accounting tick was appended.
    let runUsd = trace.reduce(
      (total, event) => total + (event.type === "model.response" ? event.cost?.usd ?? 0 : 0),
      0,
    );
    const resumed = trace.at(-1)?.type === "run.resume";
    const initial: InitialAgentState = resumed
      ? await reconstructAgentState(session, trace, this.#options.instruction)
      : {
          messages: [{ role: "user", content: this.#options.instruction }],
          firstTurn: 1,
          ledger: [],
          progress: {
            workspaceDiffersFromBaseline: false,
            consecutiveNoProgressTurns: 0,
            consecutiveValidationFailureTurns: 0,
            consecutiveValidationEnvironmentBlockTurns: 0,
            validationDependencyRecoveryTurnsUsed: 0,
            requiredDeliverablesSatisfied: false,
            satisfiedDeliverablePaths: [],
            affirmativeValidationCompleted: false,
            emptyCompletionRetriesUsed: 0,
            finalizationInterventions: 0,
          },
        };
    const messages = initial.messages;
    const orchestrationPolicy = this.#options.orchestration === undefined
      ? undefined
      : new WorkspaceProgressOrchestrationPolicy(this.#options.orchestration);
    let consecutiveNoProgressTurns = initial.progress.consecutiveNoProgressTurns;
    let consecutiveValidationFailureTurns = initial.progress.consecutiveValidationFailureTurns;
    let consecutiveValidationEnvironmentBlockTurns =
      initial.progress.consecutiveValidationEnvironmentBlockTurns;
    let validationDependencyRecoveryTurnsUsed = initial.progress.validationDependencyRecoveryTurnsUsed;
    let requiredDeliverablesSatisfied = initial.progress.requiredDeliverablesSatisfied;
    const satisfiedDeliverablePaths = new Set(initial.progress.satisfiedDeliverablePaths);
    let affirmativeValidationCompleted = initial.progress.affirmativeValidationCompleted;
    let emptyCompletionRetriesUsed = initial.progress.emptyCompletionRetriesUsed;
    let finalizationInterventions = initial.progress.finalizationInterventions;
    const recordsValidationFailures = this.#options.orchestration?.strategy === VALIDATION_RECOVERY_V3_STRATEGY
      || this.#options.orchestration?.strategy === VALIDATION_EVIDENCE_V4_STRATEGY
      || this.#options.orchestration?.strategy === REQUESTED_DELIVERABLE_V5_STRATEGY
      || this.#options.orchestration?.strategy === VERIFIED_COMPLETION_V6_STRATEGY
      || this.#options.orchestration?.strategy === COMMAND_VALIDATION_V7_STRATEGY
      || this.#options.orchestration?.strategy === PATH_CONSTRAINED_V8_STRATEGY
      || this.#options.orchestration?.strategy === POST_DRAFT_REWRITE_V9_STRATEGY
      || this.#options.orchestration?.strategy === MATERIAL_DELIVERABLE_V10_STRATEGY
      || this.#options.orchestration?.strategy === PERIODIC_MATERIAL_V11_STRATEGY
      || this.#options.orchestration?.strategy === COMMENT_AWARE_V12_STRATEGY
      || this.#options.orchestration?.strategy === TREE_VERIFIED_V13_STRATEGY
      || this.#options.orchestration?.strategy === WORKSPACE_PROGRESS_STRATEGY
      || this.#options.orchestration?.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
      || this.#options.orchestration?.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
      || this.#options.orchestration?.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
      || this.#options.orchestration?.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
      || this.#options.orchestration?.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#options.orchestration?.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;
    const tracksRequestedDeliverables =
      this.#options.orchestration?.strategy === REQUESTED_DELIVERABLE_V5_STRATEGY
      || this.#options.orchestration?.strategy === VERIFIED_COMPLETION_V6_STRATEGY
      || this.#options.orchestration?.strategy === COMMAND_VALIDATION_V7_STRATEGY
      || this.#options.orchestration?.strategy === PATH_CONSTRAINED_V8_STRATEGY
      || this.#options.orchestration?.strategy === POST_DRAFT_REWRITE_V9_STRATEGY
      || this.#options.orchestration?.strategy === MATERIAL_DELIVERABLE_V10_STRATEGY
      || this.#options.orchestration?.strategy === PERIODIC_MATERIAL_V11_STRATEGY
      || this.#options.orchestration?.strategy === COMMENT_AWARE_V12_STRATEGY
      || this.#options.orchestration?.strategy === TREE_VERIFIED_V13_STRATEGY
      || this.#options.orchestration?.strategy === WORKSPACE_PROGRESS_STRATEGY
      || this.#options.orchestration?.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
      || this.#options.orchestration?.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
      || this.#options.orchestration?.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
      || this.#options.orchestration?.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
      || this.#options.orchestration?.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#options.orchestration?.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;
    const tracksVerifiedCompletion =
      this.#options.orchestration?.strategy === VERIFIED_COMPLETION_V6_STRATEGY
      || this.#options.orchestration?.strategy === COMMAND_VALIDATION_V7_STRATEGY
      || this.#options.orchestration?.strategy === PATH_CONSTRAINED_V8_STRATEGY
      || this.#options.orchestration?.strategy === POST_DRAFT_REWRITE_V9_STRATEGY
      || this.#options.orchestration?.strategy === MATERIAL_DELIVERABLE_V10_STRATEGY
      || this.#options.orchestration?.strategy === PERIODIC_MATERIAL_V11_STRATEGY
      || this.#options.orchestration?.strategy === COMMENT_AWARE_V12_STRATEGY
      || this.#options.orchestration?.strategy === TREE_VERIFIED_V13_STRATEGY
      || this.#options.orchestration?.strategy === WORKSPACE_PROGRESS_STRATEGY
      || this.#options.orchestration?.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
      || this.#options.orchestration?.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
      || this.#options.orchestration?.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
      || this.#options.orchestration?.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
      || this.#options.orchestration?.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#options.orchestration?.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;
    const requiresMaterialRequestedDeliverableProgress =
      this.#options.orchestration?.strategy === MATERIAL_DELIVERABLE_V10_STRATEGY
      || this.#options.orchestration?.strategy === PERIODIC_MATERIAL_V11_STRATEGY
      || this.#options.orchestration?.strategy === COMMENT_AWARE_V12_STRATEGY
      || this.#options.orchestration?.strategy === TREE_VERIFIED_V13_STRATEGY
      || this.#options.orchestration?.strategy === WORKSPACE_PROGRESS_STRATEGY
      || this.#options.orchestration?.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
      || this.#options.orchestration?.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
      || this.#options.orchestration?.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
      || this.#options.orchestration?.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
      || this.#options.orchestration?.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#options.orchestration?.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;
    const usesCommentAwarePlaceholderDetection =
      this.#options.orchestration?.strategy === COMMENT_AWARE_V12_STRATEGY
      || this.#options.orchestration?.strategy === TREE_VERIFIED_V13_STRATEGY
      || this.#options.orchestration?.strategy === WORKSPACE_PROGRESS_STRATEGY
      || this.#options.orchestration?.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
      || this.#options.orchestration?.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
      || this.#options.orchestration?.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
      || this.#options.orchestration?.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
      || this.#options.orchestration?.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#options.orchestration?.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;
    const requiresActualRequestedDeliverableChange =
      this.#options.orchestration?.strategy === TREE_VERIFIED_V13_STRATEGY
      || this.#options.orchestration?.strategy === WORKSPACE_PROGRESS_STRATEGY
      || this.#options.orchestration?.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
      || this.#options.orchestration?.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
      || this.#options.orchestration?.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
      || this.#options.orchestration?.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
      || this.#options.orchestration?.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#options.orchestration?.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;
    const rejectsAllCommentOnlyRequestedDeliverableContent =
      this.#options.orchestration?.strategy === WORKSPACE_PROGRESS_STRATEGY
      || this.#options.orchestration?.strategy === EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY
      || this.#options.orchestration?.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
      || this.#options.orchestration?.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
      || this.#options.orchestration?.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
      || this.#options.orchestration?.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#options.orchestration?.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;
    const usesSpecificationAnchoredValidation =
      this.#options.orchestration?.strategy === SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY
      || this.#options.orchestration?.strategy === TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY
      || this.#options.orchestration?.strategy === INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY
      || this.#options.orchestration?.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#options.orchestration?.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;
    const tracksValidationEnvironmentBlocks =
      this.#options.orchestration?.strategy === ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY
      || this.#options.orchestration?.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;
    const supportsValidationDependencyRecovery =
      this.#options.orchestration?.strategy === CAPABILITY_AWARE_VALIDATION_V20_STRATEGY;
    const requestedDeliverables = tracksRequestedDeliverables
      ? extractRequestedDeliverables(this.#options.instruction, session.workspace, {
          includeDirectPathDirectives: usesSpecificationAnchoredValidation,
        })
      : [];
    const emptyCompletionRetryLimit = this.#options.orchestration?.emptyCompletionRetries ?? 0;
    const recordsEmptyCompletionRetries = this.#options.orchestration?.emptyCompletionRetries !== undefined;
    const currentProgress = (
      workspaceChanged: boolean,
      validationEvidenceRejected = false,
    ): TurnProgress => ({
      workspaceChanged,
      workspaceDiffersFromBaseline,
      consecutiveNoProgressTurns,
      ...(recordsValidationFailures ? { consecutiveValidationFailureTurns } : {}),
      ...(tracksValidationEnvironmentBlocks
        ? { consecutiveValidationEnvironmentBlockTurns }
        : {}),
      ...(supportsValidationDependencyRecovery
        ? { validationDependencyRecoveryTurnsUsed }
        : {}),
      ...(tracksRequestedDeliverables ? { requiredDeliverablesSatisfied } : {}),
      ...(tracksRequestedDeliverables
        ? { satisfiedDeliverablePaths: [...satisfiedDeliverablePaths].sort() }
        : {}),
      ...(tracksVerifiedCompletion ? { affirmativeValidationCompleted } : {}),
      ...(validationEvidenceRejected ? { validationEvidenceRejected: true } : {}),
      ...(recordsEmptyCompletionRetries ? { emptyCompletionRetriesUsed } : {}),
      finalizationInterventions,
    });
    const recordedTrees = trace
      .filter((event) => event.type === "run.checkpoint")
      .map((event) => (event.payload as EventPayload<"run.checkpoint">).gitTree)
      .filter((tree): tree is string => tree !== undefined);
    let baselineTree = recordedTrees[0];
    let currentTree = recordedTrees.at(-1);
    let workspaceDiffersFromBaseline = baselineTree !== undefined && currentTree !== undefined
      ? baselineTree !== currentTree
      : initial.progress.workspaceDiffersFromBaseline;
    for (const seed of initial.ledger) this.#ledger.record(session.id, seed.intentKey, seed.result);
    if (initial.terminal !== undefined) {
      await session.end(initial.terminal.status, initial.terminal.reason);
      return {
        runId: session.id,
        status: initial.terminal.status,
        turns: initial.terminal.turns,
        ...(initial.terminal.text === undefined ? {} : { text: initial.terminal.text }),
      };
    }

    if (!resumed && orchestrationPolicy !== undefined && this.#options.checkpointManager !== undefined) {
      const baseline = await session.checkpoint(this.#options.checkpointManager);
      baselineTree = baseline.gitTree;
      currentTree = baseline.gitTree;
      workspaceDiffersFromBaseline = false;
    }
    if (tracksRequestedDeliverables && requestedDeliverables.length === 0) {
      requiredDeliverablesSatisfied = workspaceDiffersFromBaseline;
    }

    for (let turn = initial.firstTurn; turn <= maxTurns; turn += 1) {
      if (this.#options.signal?.aborted) {
        await session.end("aborted", SIGNAL_ABORT_REASON);
        return { runId: session.id, status: "aborted", turns: turn - 1 };
      }

      const orchestration = orchestrationPolicy === undefined
        ? undefined
        : await orchestrationPolicy.decide(
            {
              turn,
              maxTurns,
              runUsd,
              ...(maxUsd === undefined ? {} : { maxUsd }),
              consecutiveNoProgressTurns,
              consecutiveValidationFailureTurns,
              consecutiveValidationEnvironmentBlockTurns,
              ...(supportsValidationDependencyRecovery
                ? {
                    validationDependencyRecoveryAvailable: this.#options.allowNetwork === true,
                    validationDependencyRecoveryTurnsUsed,
                  }
                : {}),
              ...(recordsEmptyCompletionRetries ? { emptyCompletionRetriesUsed } : {}),
              finalizationInterventions,
              workspaceDiffersFromBaseline,
              ...(tracksRequestedDeliverables
                ? {
                    requiredDeliverablesSatisfied,
                    requiredDeliverablePaths: requestedDeliverables.map(
                      (deliverable) => deliverable.displayPath,
                    ),
                    ...(tracksVerifiedCompletion ? { affirmativeValidationCompleted } : {}),
                  }
                : {}),
              baseMaxTokens: params.maxTokens,
              tools: this.#options.tools.map((tool) => ({
                name: tool.name,
                progressRole: tool.progressRole
                  ?? (tool.sideEffect === "workspace" ? "possible_workspace_write" : "none"),
              })),
            },
            EMPTY_TRACE_READER,
          );
      if (orchestration?.action === "halt") {
        const reason = orchestration.haltReason ?? "Workspace progress policy halted the run";
        await session.end("aborted", reason);
        return { runId: session.id, status: "aborted", turns: turn - 1 };
      }

      const turnStart = await session.startTurn(turn);
      const contextConfig = this.#options.context;
      const context = contextConfig === undefined
        ? undefined
        : await assembleModelContext({
            messages,
            system: this.#options.system,
            requestTurn: turn,
            config: contextConfig,
          });
      if (context !== undefined && contextConfig !== undefined) {
        for (const eviction of context.evictions) {
          await session.bus.emit({
            type: "context.evicted",
            payload: {
              source: eviction.source,
              bytes: eviction.bytesRemoved,
              id: eviction.id,
              reason: eviction.reason,
              beforeTokens: eviction.beforeTokens,
              afterTokens: eviction.afterTokens,
            },
          });
        }
        if (context.afterBytes < context.beforeBytes) {
          await session.bus.emit({
            type: "context.compacted",
            payload: { beforeBytes: context.beforeBytes, afterBytes: context.afterBytes },
          });
        }
        const controlTokens = orchestration === undefined
          ? 0
          : Math.ceil(orchestration.control.length / contextConfig.charsPerToken);
        await session.bus.emit({
          type: "context.assembled",
          payload: {
            ledger: {
              ...context.ledger,
              system: context.ledger.system + controlTokens,
            },
            totalTokens: context.totalTokens + controlTokens,
            budgetTokens: contextConfig.budgetTokens,
            evictions: context.evictions.length,
            originalTokens: context.originalTokens,
            overBudget: context.overBudget,
            exhausted: context.exhausted,
            config: { ...contextConfig },
            policy: "context.atomic_tool_exchange",
            policyVersion: "0.1.0",
          },
        });
      }

      const requestMessages = appendHarnessControl(
        context?.messages ?? messages,
        orchestration?.control,
      );
      const allowedToolNames = orchestration?.offeredToolNames === undefined
        ? undefined
        : new Set(orchestration.offeredToolNames);
      const offeredTools = allowedToolNames === undefined
        ? this.#toolSchemas
        : this.#toolSchemas.filter((tool) => allowedToolNames.has(tool.name));
      const requestTools = orchestration?.constrainRequestedDeliverablePaths === undefined
        ? offeredTools
        : constrainDirectWritePathSchemas(
            offeredTools,
            this.#definitions,
            orchestration.constrainRequestedDeliverablePaths,
            orchestration.requireMaterialRequestedDeliverableProgress === true,
          );
      const requestParams: GenParams = {
        ...params,
        ...(orchestration?.requestMaxTokens === undefined
          ? {}
          : { maxTokens: orchestration.requestMaxTokens }),
        ...(orchestration?.toolChoice === undefined ? {} : { toolChoice: orchestration.toolChoice }),
      };
      const storedSystem = await session.blobs.storeText(this.#options.system);
      await session.bus.emit({
        type: "model.request",
        payload: {
          engine: engine.id,
          model: engine.model,
          messages: await messageRefs(session, requestMessages),
          toolsOffered: requestTools.map((tool) => tool.name),
          params: compactRecord(requestParams as Record<string, unknown>),
          system: storedSystem,
          ...(orchestration === undefined
            ? {}
            : {
                orchestration: {
                  phase: orchestration.phase,
                  ...(orchestration.reason === undefined ? {} : { reason: orchestration.reason }),
                  workspaceDiffersFromBaseline,
                  ...(tracksRequestedDeliverables
                    ? {
                        requiredDeliverablesSatisfied,
                        requiredDeliverablePaths: requestedDeliverables.map(
                          (deliverable) => deliverable.displayPath,
                        ),
                        ...(tracksVerifiedCompletion ? { affirmativeValidationCompleted } : {}),
                      }
                    : {}),
                  consecutiveNoProgressTurns,
                  ...(tracksValidationEnvironmentBlocks
                    ? { consecutiveValidationEnvironmentBlockTurns }
                    : {}),
                  ...(supportsValidationDependencyRecovery
                    ? {
                        validationDependencyRecoveryAvailable: this.#options.allowNetwork === true,
                        validationDependencyRecoveryTurnsUsed,
                      }
                    : {}),
                  finalizationInterventions,
                  runUsd,
                  remainingUsd: maxUsd === undefined ? null : Math.max(0, maxUsd - runUsd),
                  requestMaxTokens: requestParams.maxTokens ?? null,
                  toolChoice: requestParams.toolChoice ?? "auto",
                  ...(orchestration.toolMode === undefined ? {} : { toolMode: orchestration.toolMode }),
                  ...(orchestration.validationTurnsRemaining === undefined
                    ? {}
                    : { validationTurnsRemaining: orchestration.validationTurnsRemaining }),
                  ...(orchestration.finalResponseReserved === undefined
                    ? {}
                    : { finalResponseReserved: orchestration.finalResponseReserved }),
                  ...(orchestration.preserveValidationOnUnresolvedCompletion === undefined
                    ? {}
                    : {
                        preserveValidationOnUnresolvedCompletion:
                          orchestration.preserveValidationOnUnresolvedCompletion,
                      }),
                  ...(orchestration.requireSpecificationAnchoredValidation === undefined
                    ? {}
                    : {
                        requireSpecificationAnchoredValidation:
                          orchestration.requireSpecificationAnchoredValidation,
                      }),
                  ...(orchestration.requireIndependentPostMutationValidation === undefined
                    ? {}
                    : {
                        requireIndependentPostMutationValidation:
                          orchestration.requireIndependentPostMutationValidation,
                      }),
                  ...(orchestration.rejectOngoingActionCompletion === undefined
                    ? {}
                    : {
                        rejectOngoingActionCompletion:
                          orchestration.rejectOngoingActionCompletion,
                      }),
                  ...(orchestration.classifyValidationEnvironmentBlockers === undefined
                    ? {}
                    : {
                        classifyValidationEnvironmentBlockers:
                          orchestration.classifyValidationEnvironmentBlockers,
                      }),
                  ...(orchestration.allowUnvalidatedCompletionAfterEnvironmentBlock === undefined
                    ? {}
                    : {
                        allowUnvalidatedCompletionAfterEnvironmentBlock:
                          orchestration.allowUnvalidatedCompletionAfterEnvironmentBlock,
                      }),
                  ...(orchestration.excludePathPolicyValidationEnvironmentBlockers === undefined
                    ? {}
                    : {
                        excludePathPolicyValidationEnvironmentBlockers:
                          orchestration.excludePathPolicyValidationEnvironmentBlockers,
                      }),
                  ...(orchestration.validationDependencyRecoveryTurnsRemaining === undefined
                    ? {}
                    : {
                        validationDependencyRecoveryTurnsRemaining:
                          orchestration.validationDependencyRecoveryTurnsRemaining,
                      }),
                  ...(orchestration.deferTextCompletionToFinalResponse === undefined
                    ? {}
                    : {
                        deferTextCompletionToFinalResponse:
                          orchestration.deferTextCompletionToFinalResponse,
                      }),
                  ...(orchestration.validationFailureRetriesRemaining === undefined
                    ? {}
                    : {
                        consecutiveValidationFailureTurns,
                        validationFailureRetriesRemaining:
                          orchestration.validationFailureRetriesRemaining,
                        preserveValidationOnToolFailure:
                          orchestration.preserveValidationOnToolFailure ?? false,
                        rejectTruncatedToolCalls:
                          orchestration.rejectTruncatedToolCalls ?? false,
                        requireNonEmptyTextCompletion:
                          orchestration.requireNonEmptyTextCompletion ?? false,
                        ...(orchestration.requireValidationEvidence === undefined
                          ? {}
                          : { requireValidationEvidence: orchestration.requireValidationEvidence }),
                        ...(orchestration.rejectUnresolvedCompletion === undefined
                          ? {}
                          : { rejectUnresolvedCompletion: orchestration.rejectUnresolvedCompletion }),
                        ...(orchestration.requireAffirmativeValidationEvidence === undefined
                          ? {}
                          : {
                              requireAffirmativeValidationEvidence:
                                orchestration.requireAffirmativeValidationEvidence,
                            }),
                        ...(orchestration.requireRequestedDeliverables === undefined
                          ? {}
                          : {
                              requireRequestedDeliverables:
                                orchestration.requireRequestedDeliverables,
                            }),
                        ...(orchestration.rejectIncompleteCompletion === undefined
                          ? {}
                          : {
                              rejectIncompleteCompletion:
                                orchestration.rejectIncompleteCompletion,
                            }),
                        ...(orchestration.completionRequiresAffirmativeValidation === undefined
                          ? {}
                          : {
                              completionRequiresAffirmativeValidation:
                                orchestration.completionRequiresAffirmativeValidation,
                            }),
                        ...(orchestration.requireCommandPositionValidationEvidence === undefined
                          ? {}
                          : {
                              requireCommandPositionValidationEvidence:
                                orchestration.requireCommandPositionValidationEvidence,
                            }),
                        ...(orchestration.constrainRequestedDeliverablePaths === undefined
                          ? {}
                          : {
                              constrainRequestedDeliverablePaths:
                                orchestration.constrainRequestedDeliverablePaths,
                            }),
                        ...(orchestration.requireMaterialRequestedDeliverableProgress === undefined
                          ? {}
                          : {
                              requireMaterialRequestedDeliverableProgress:
                                orchestration.requireMaterialRequestedDeliverableProgress,
                            }),
                      }),
                  ...(orchestration.emptyCompletionRetriesRemaining === undefined
                    ? {}
                    : {
                        emptyCompletionRetriesUsed,
                        emptyCompletionRetriesRemaining:
                          orchestration.emptyCompletionRetriesRemaining,
                      }),
                },
              }),
        },
      });

      let response: ChatResponse;
      try {
        response = await engine.chat(
          { system: this.#options.system, messages: requestMessages, tools: requestTools, params: requestParams },
          this.#options.signal,
        );
      } catch (error) {
        const aborted = this.#options.signal?.aborted === true || error instanceof AgentAbortError;
        const message = aborted ? abortReason(error, this.#options.signal) : readableError(error);
        await session.bus.emit({
          type: "model.error",
          payload: { message, retriable: false, ...(aborted ? { aborted: true } : {}) },
        });
        await this.#endTurn(
          turn,
          aborted ? "aborted" : "model_error",
          0,
          0,
          runUsd,
          orchestrationPolicy === undefined
            ? undefined
            : currentProgress(false),
        );
        await session.end(aborted ? "aborted" : "failed", message);
        return { runId: session.id, status: aborted ? "aborted" : "failed", turns: turn };
      }

      const modelEvent = await session.bus.emit({
        type: "model.response",
        payload: await responsePayload(session, response),
        cost: this.#options.costForResponse?.(response) ?? priceUsage(response.usage, this.#options.pricing),
      });
      if (
        supportsValidationDependencyRecovery
        && orchestration?.reason === "validation_dependency_recovery"
      ) {
        validationDependencyRecoveryTurnsUsed += 1;
      }
      const turnUsd = modelEvent.cost?.usd ?? 0;
      runUsd += turnUsd;
      messages.push(response.assistantMessage ?? assistantMessage(response));

      const calls = response.toolCalls ?? [];
      if (maxUsd !== undefined && runUsd > maxUsd) {
        const reason = budgetExceededReason(runUsd, maxUsd);
        await session.bus.emit({
          type: "budget.exceeded",
          payload: { kind: "run_usd", limit: maxUsd, observed: runUsd },
        });
        await this.#endTurn(
          turn,
          RUN_COST_LIMIT_STOP_REASON,
          0,
          turnUsd,
          runUsd,
          orchestrationPolicy === undefined
            ? undefined
            : currentProgress(false),
        );
        await session.end("aborted", reason);
        return { runId: session.id, status: "aborted", turns: turn };
      }
      const responseSignalsToolCall = response.stopReason === "tool_calls"
        || response.stopReason === "tool_use"
        || response.stopReason === "function_call";
      if (orchestration?.toolMode === "none" && (calls.length > 0 || responseSignalsToolCall)) {
        await this.#endTurn(
          turn,
          RESPONSE_ONLY_TOOL_CALL_STOP_REASON,
          0,
          turnUsd,
          runUsd,
          currentProgress(false),
        );
        await session.end("aborted", RESPONSE_ONLY_TOOL_CALL_REASON);
        return {
          runId: session.id,
          status: "aborted",
          turns: turn,
          ...(response.text === undefined ? {} : { text: response.text }),
        };
      }
      if (calls.length === 0) {
        if (response.stopReason === "max_tokens") {
          const truncatedCompletionRecoveryAvailable =
            orchestration?.recoverTruncatedFinalResponse === true
            && orchestration.toolMode === "none"
            && workspaceDiffersFromBaseline
            && turn < maxTurns
            && finalizationInterventions
              < (this.#options.orchestration?.maxFinalizationInterventions ?? 0);
          if (truncatedCompletionRecoveryAvailable) {
            consecutiveNoProgressTurns += 1;
            finalizationInterventions += 1;
            messages[messages.length - 1] = {
              role: "assistant",
              content: TRUNCATED_COMPLETION_ASSISTANT_MARKER,
            };
            messages.push({ role: "user", content: TRUNCATED_COMPLETION_RECOVERY_FEEDBACK });
            await this.#endTurn(
              turn,
              TRUNCATED_COMPLETION_RECOVERY_STOP_REASON,
              0,
              turnUsd,
              runUsd,
              currentProgress(false),
            );
            continue;
          }
          if (
            workspaceDiffersFromBaseline
            && orchestration?.preserveValidationOnToolFailure === true
            && orchestration.toolMode !== "none"
          ) {
            consecutiveValidationFailureTurns += 1;
            messages.push({ role: "user", content: TRUNCATED_VALIDATION_RESPONSE_FEEDBACK });
            await this.#endTurn(
              turn,
              TRUNCATED_VALIDATION_RESPONSE_STOP_REASON,
              0,
              turnUsd,
              runUsd,
              currentProgress(false),
            );
            continue;
          }
          await this.#endTurn(
            turn,
            response.stopReason,
            0,
            turnUsd,
            runUsd,
            orchestrationPolicy === undefined
              ? undefined
              : currentProgress(false),
          );
          await session.end("aborted", OUTPUT_LIMIT_REASON);
          return { runId: session.id, status: "aborted", turns: turn, text: response.text };
        }
        if (orchestration?.rejectTextCompletion === true) {
          consecutiveNoProgressTurns += 1;
          if (orchestration.countsAsFinalizationIntervention) finalizationInterventions += 1;
          const validationRequired = orchestration.completionRequiresAffirmativeValidation === true;
          messages.push({
            role: "user",
            content: validationRequired
              ? AFFIRMATIVE_VALIDATION_REQUIRED_FEEDBACK
              : WORKSPACE_PROGRESS_REQUIRED_FEEDBACK,
          });
          await this.#endTurn(
            turn,
            validationRequired
              ? AFFIRMATIVE_VALIDATION_REQUIRED_STOP_REASON
              : WORKSPACE_PROGRESS_REQUIRED_STOP_REASON,
            0,
            turnUsd,
            runUsd,
            currentProgress(false),
          );
          continue;
        }
        const completionText = nonEmptyResponseText(response);
        if (
          (
            orchestration?.rejectIncompleteCompletion === true
            || orchestration?.rejectUnresolvedCompletion === true
          )
          && completionText !== undefined
          && (
            orchestration.rejectIncompleteCompletion === true
              ? responseIsIncomplete(
                  completionText,
                  orchestration.rejectOngoingActionCompletion === true,
                )
              : responseIdentifiesUnfinishedWork(completionText)
          )
        ) {
          consecutiveNoProgressTurns += 1;
          if (orchestration.preserveValidationOnUnresolvedCompletion === true) {
            finalizationInterventions += 1;
          } else {
            consecutiveValidationFailureTurns += 1;
          }
          messages.push({ role: "user", content: UNRESOLVED_COMPLETION_RESPONSE_FEEDBACK });
          await this.#endTurn(
            turn,
            UNRESOLVED_COMPLETION_RESPONSE_STOP_REASON,
            0,
            turnUsd,
            runUsd,
            currentProgress(false),
          );
          continue;
        }
        if (orchestration?.deferTextCompletionToFinalResponse === true) {
          consecutiveNoProgressTurns += Math.max(
            1,
            (orchestration.validationTurnsRemaining ?? 0) + 1,
          );
          if (recordsValidationFailures) consecutiveValidationFailureTurns = 0;
          messages.push({ role: "user", content: FINAL_RESPONSE_RESERVED_FEEDBACK });
          await this.#endTurn(
            turn,
            FINAL_RESPONSE_RESERVED_STOP_REASON,
            0,
            turnUsd,
            runUsd,
            currentProgress(false),
          );
          continue;
        }
        if (
          orchestration?.requireNonEmptyTextCompletion === true
          && completionText === undefined
        ) {
          if (
            (orchestration.emptyCompletionRetriesRemaining ?? 0) > 0
            && emptyCompletionRetriesUsed < emptyCompletionRetryLimit
            && turn < maxTurns
          ) {
            consecutiveNoProgressTurns += 1;
            emptyCompletionRetriesUsed += 1;
            messages.push({ role: "user", content: EMPTY_COMPLETION_RETRY_FEEDBACK });
            await this.#endTurn(
              turn,
              EMPTY_COMPLETION_RETRY_STOP_REASON,
              0,
              turnUsd,
              runUsd,
              currentProgress(false),
            );
            continue;
          }
          await this.#endTurn(
            turn,
            EMPTY_COMPLETION_RESPONSE_STOP_REASON,
            0,
            turnUsd,
            runUsd,
            currentProgress(false),
          );
          await session.end("aborted", EMPTY_COMPLETION_RESPONSE_REASON);
          return { runId: session.id, status: "aborted", turns: turn };
        }
        await this.#endTurn(
          turn,
          response.stopReason,
          0,
          turnUsd,
          runUsd,
          orchestrationPolicy === undefined
            ? undefined
            : currentProgress(false),
        );
        await session.end("completed");
        return {
          runId: session.id,
          status: "completed",
          turns: turn,
          text: orchestration?.requireNonEmptyTextCompletion === true ? completionText : response.text,
        };
      }

      const toolResults: MsgPart[] = [];
      let workspaceChangedThisTurn = false;
      let successfulToolCallsThisTurn = 0;
      let failedToolCallsThisTurn = 0;
      let validationEnvironmentBlockedToolCallsThisTurn = 0;
      let validationNonEnvironmentFailedToolCallsThisTurn = 0;
      let validationEvidenceRejectedThisTurn = false;
      let affirmativeValidationEvidenceThisTurn = false;
      let requestedDeliverableChangedThisTurn = false;
      let requestedDeliverableMateriallyChangedThisTurn = false;
      const rejectTruncatedCalls = orchestration?.rejectTruncatedToolCalls === true
        && response.stopReason === "max_tokens";
      for (const call of calls) {
        const rejectNonMaterialForcedWrite =
          rejectsAllCommentOnlyRequestedDeliverableContent
          && requiredDeliverablesSatisfied
          && orchestration?.toolMode === "direct_write_required"
          && this.#definitions.get(call.name)?.progressRole === "direct_workspace_write"
          && !directWriteContainsMaterialContent(call, true, true);
        const result = await this.#executeTool(
          call,
          turnStart.seq,
          rejectTruncatedCalls,
          rejectNonMaterialForcedWrite,
        );
        workspaceChangedThisTurn ||= result.workspaceChanged;
        if (result.isError) {
          if (!rejectNonMaterialForcedWrite) {
            failedToolCallsThisTurn += 1;
            if (
              orchestration?.classifyValidationEnvironmentBlockers === true
              && validationBlockedByEnvironment(
                result,
                orchestration.excludePathPolicyValidationEnvironmentBlockers === true,
              )
            ) {
              validationEnvironmentBlockedToolCallsThisTurn += 1;
            } else {
              validationNonEnvironmentFailedToolCallsThisTurn += 1;
            }
          }
        }
        else {
          successfulToolCallsThisTurn += 1;
          const progressRole = this.#definitions.get(call.name)?.progressRole;
          if (
            tracksRequestedDeliverables
            && (
              progressRole === "direct_workspace_write"
              || (call.name === "bash" && result.workspaceChanged)
            )
          ) {
            const touchedDeliverables = requestedDeliverablesTouchedByCall(
              call,
              requestedDeliverables,
              session.workspace,
            );
            requestedDeliverableChangedThisTurn ||= touchedDeliverables.length > 0;
            requestedDeliverableMateriallyChangedThisTurn ||=
              touchedDeliverables.length > 0
              && (!requiresActualRequestedDeliverableChange || result.workspaceChanged)
              && directWriteContainsMaterialContent(
                call,
                usesCommentAwarePlaceholderDetection,
                rejectsAllCommentOnlyRequestedDeliverableContent,
              );
            for (const deliverable of touchedDeliverables) {
              satisfiedDeliverablePaths.add(deliverable.displayPath);
            }
          }
          validationEvidenceRejectedThisTurn ||= orchestration?.requireValidationEvidence === true
            && rejectsValidationEvidence(call, result.output);
          affirmativeValidationEvidenceThisTurn ||=
            orchestration?.requireAffirmativeValidationEvidence === true
            && (
              orchestration.requireCommandPositionValidationEvidence === true
                ? acceptsCommandPositionValidationEvidence(call, result.output)
                : acceptsAffirmativeValidationEvidence(call, result.output)
            );
        }
        if (result.gitTree !== undefined) currentTree = result.gitTree;
        toolResults.push({
          type: "tool_result",
          callId: call.callId,
          content: result.output,
          ...(result.isError ? { isError: true } : {}),
        });
      }
      workspaceDiffersFromBaseline = baselineTree !== undefined && currentTree !== undefined
        ? baselineTree !== currentTree
        : workspaceDiffersFromBaseline || workspaceChangedThisTurn;
      if (tracksRequestedDeliverables) {
        requiredDeliverablesSatisfied = requestedDeliverables.length === 0
          ? workspaceDiffersFromBaseline
          : requestedDeliverables.every(
              (deliverable) => satisfiedDeliverablePaths.has(deliverable.displayPath),
            );
      }
      if (tracksVerifiedCompletion) {
        requestedDeliverableChangedThisTurn ||= requestedDeliverables.length === 0
          && workspaceChangedThisTurn;
        if (requestedDeliverableChangedThisTurn) affirmativeValidationCompleted = false;
        const mutationInvalidatesSameTurnValidation =
          orchestration?.requireIndependentPostMutationValidation === true
          && requestedDeliverableChangedThisTurn;
        if (mutationInvalidatesSameTurnValidation) affirmativeValidationEvidenceThisTurn = false;
        if (affirmativeValidationEvidenceThisTurn) affirmativeValidationCompleted = true;
      }
      const qualifyingWorkspaceProgress = tracksRequestedDeliverables
        ? requiredDeliverablesSatisfied
        : workspaceDiffersFromBaseline;
      const strictValidationRejected =
        orchestration?.requireAffirmativeValidationEvidence === true
        && !workspaceChangedThisTurn
        && !affirmativeValidationEvidenceThisTurn
        && (!tracksVerifiedCompletion || validationEvidenceRejectedThisTurn);
      validationEvidenceRejectedThisTurn ||= strictValidationRejected
        && successfulToolCallsThisTurn > 0;
      const environmentBlockedValidationTurn = qualifyingWorkspaceProgress
        && orchestration?.classifyValidationEnvironmentBlockers === true
        && successfulToolCallsThisTurn === 0
        && validationEnvironmentBlockedToolCallsThisTurn > 0
        && validationNonEnvironmentFailedToolCallsThisTurn === 0;
      const failedValidationTurn = !environmentBlockedValidationTurn
        && qualifyingWorkspaceProgress
        && orchestration?.preserveValidationOnToolFailure === true
        && (
          strictValidationRejected
          || validationEvidenceRejectedThisTurn
          || (failedToolCallsThisTurn > 0 && successfulToolCallsThisTurn === 0)
        );
      const substantiveWorkspaceChange = requiresMaterialRequestedDeliverableProgress
        ? requestedDeliverableMateriallyChangedThisTurn
        : workspaceChangedThisTurn && (!tracksRequestedDeliverables || requiredDeliverablesSatisfied);
      if (substantiveWorkspaceChange) {
        consecutiveNoProgressTurns = 0;
        consecutiveValidationFailureTurns = 0;
        consecutiveValidationEnvironmentBlockTurns = 0;
      } else if (environmentBlockedValidationTurn) {
        consecutiveNoProgressTurns += 1;
        consecutiveValidationFailureTurns = 0;
        consecutiveValidationEnvironmentBlockTurns += 1;
      } else if (failedValidationTurn) {
        consecutiveValidationFailureTurns += 1;
        consecutiveValidationEnvironmentBlockTurns = 0;
      } else {
        consecutiveNoProgressTurns += 1;
        consecutiveValidationFailureTurns = 0;
        consecutiveValidationEnvironmentBlockTurns = 0;
      }
      if (qualifyingWorkspaceProgress) finalizationInterventions = 0;
      else if (orchestration?.countsAsFinalizationIntervention === true) finalizationInterventions += 1;
      messages.push({ role: "user", content: toolResults });
      await this.#endTurn(
        turn,
        response.stopReason,
        calls.length,
        turnUsd,
        runUsd,
        orchestrationPolicy === undefined
          ? undefined
          : currentProgress(workspaceChangedThisTurn, validationEvidenceRejectedThisTurn),
      );
    }

    await session.end("aborted", `Maximum turn count (${maxTurns}) reached`);
    return { runId: session.id, status: "aborted", turns: maxTurns };
  }

  async #endTurn(
    turn: number,
    stopReason: string,
    toolCalls: number,
    turnUsd: number,
    runUsd: number,
    progress?: TurnProgress,
  ): Promise<void> {
    const { session, checkpointManager } = this.#options;
    await session.endTurn(turn, stopReason, toolCalls, progress);
    if (checkpointManager !== undefined) await session.checkpoint(checkpointManager);
    if (this.#options.shouldEmitBudgetTick?.() === false) return;
    await session.bus.emit({
      type: "budget.tick",
      payload: {
        turnUsd,
        runUsd,
        capUsd: this.#options.maxUsd ?? Number.MAX_SAFE_INTEGER,
        byTool: {},
      },
    });
  }

  async #executeTool(
    call: { name: string; argsJson: string; callId: string },
    planStepId: number,
    rejectTruncated = false,
    rejectNonMaterialDirectWrite = false,
  ): Promise<ToolExecutionOutcome> {
    const { session } = this.#options;
    const definition = this.#definitions.get(call.name);
    let parsedArguments: unknown;
    let canonicalArguments = call.argsJson;
    let validationError: ToolExecutionError | undefined;

    try {
      const decoded = JSON.parse(call.argsJson) as unknown;
      if (definition === undefined) {
        throw new ToolExecutionError(`Unknown tool: ${call.name}`, {
          failureClass: "not_found",
          code: "UNKNOWN_TOOL",
          hint: "Choose one of the offered tool names.",
        });
      }
      const validated = definition.inputSchema.safeParse(decoded);
      if (!validated.success) throw schemaFailure(validated.error);
      parsedArguments = validated.data;
      canonicalArguments = canonicalJson(validated.data);
    } catch (error) {
      validationError = error instanceof SyntaxError
        ? new ToolExecutionError(`Invalid JSON arguments for ${call.name}: ${error.message}`, {
            failureClass: "schema",
            code: "INVALID_ARGUMENT_JSON",
            hint: "Return one valid JSON object matching the offered schema.",
            cause: error,
          })
        : toToolExecutionError(error);
    }
    if (rejectTruncated) {
      validationError = new ToolExecutionError(
        `Refused to execute ${call.name} because the model response ended at max_tokens`,
        {
          failureClass: "schema",
          code: "TRUNCATED_MODEL_TOOL_CALL",
          retriable: true,
          hint: "Retry with one compact, complete tool call before adding explanatory text.",
        },
      );
    } else if (rejectNonMaterialDirectWrite) {
      validationError = new ToolExecutionError(
        `Refused to replace the requested deliverable with non-material ${call.name} content`,
        {
          failureClass: "semantic",
          code: "NON_MATERIAL_REQUESTED_DELIVERABLE_WRITE",
          retriable: true,
          hint:
            "Write substantive implementation content. Comment-only scratch, investigation, placeholder, TODO, WIP, and stub text is not accepted on a forced progress turn.",
        },
      );
    }

    const intentKey = createToolIntentKey(
      call.name,
      validationError === undefined ? parsedArguments : call.argsJson,
      planStepId,
    );
    const sideEffect = definition?.sideEffect ?? "none";
    const prior = rejectTruncated || rejectNonMaterialDirectWrite || sideEffect === "none"
      ? undefined
      : this.#ledger.find(session.id, intentKey)?.result;

    if (prior !== undefined) {
      await session.bus.emit({
        type: "tool.call",
        payload: { callId: call.callId, tool: call.name, argsJson: canonicalArguments, intentKey },
        sideEffect,
      });
      await session.bus.emit({ type: "tool.recovery", payload: { callId: call.callId, strategy: "dedup" } });
      await session.bus.emit({
        type: "tool.result",
        payload: { callId: call.callId, ok: true, output: prior.storedOutput, durationMs: prior.durationMs },
      });
      return { output: prior.output, isError: false, workspaceChanged: false };
    }

    let beforeCheckpoint: Checkpoint | undefined;
    if (
      !rejectTruncated
      && !rejectNonMaterialDirectWrite
      && this.#options.checkpointManager !== undefined
      && sideEffect !== "none"
    ) {
      beforeCheckpoint = await session.checkpoint(this.#options.checkpointManager);
    }

    await session.bus.emit({
      type: "tool.call",
      payload: { callId: call.callId, tool: call.name, argsJson: canonicalArguments, intentKey },
      sideEffect,
    });

    if (validationError !== undefined || definition === undefined) {
      const failure = validationError ?? new ToolExecutionError(`Unknown tool: ${call.name}`, {
        failureClass: "not_found",
        code: "UNKNOWN_TOOL",
      });
      await session.bus.emit({
        type: "tool.error",
        payload: await toolErrorPayload(session, call.callId, failure),
      });
      return {
        output: modelVisibleToolError(failure),
        isError: true,
        failureClass: failure.failureClass,
        failureCode: failure.code,
        workspaceChanged: false,
        ...(beforeCheckpoint?.gitTree === undefined ? {} : { gitTree: beforeCheckpoint.gitTree }),
      };
    }

    const context: ToolExecutionContext = {
      workspace: session.workspace,
      signal: this.#options.signal,
      allowNetwork: this.#options.allowNetwork ?? false,
    };
    const started = performance.now();
    let outcome: Omit<ToolExecutionOutcome, "workspaceChanged" | "gitTree">;
    try {
      const result = await definition.execute(parsedArguments, context);
      const durationMs = durationFromMetadata(result.metadata, performance.now() - started);
      const storedOutput = await session.blobs.storeText(result.output);
      const priorResult = { output: result.output, durationMs, storedOutput };
      if (sideEffect !== "none") this.#ledger.record(session.id, intentKey, priorResult);
      await session.bus.emit({
        type: "tool.result",
        payload: { callId: call.callId, ok: true, output: storedOutput, durationMs },
      });
      outcome = { output: result.output, isError: false };
    } catch (error) {
      const failure = toToolExecutionError(error);
      await session.bus.emit({
        type: "tool.error",
        payload: await toolErrorPayload(session, call.callId, failure),
      });
      outcome = {
        output: modelVisibleToolError(failure),
        isError: true,
        failureClass: failure.failureClass,
        failureCode: failure.code,
      };
    }

    const afterCheckpoint = this.#options.checkpointManager !== undefined && sideEffect !== "none"
      ? await session.checkpoint(this.#options.checkpointManager)
      : undefined;
    const treesChanged = beforeCheckpoint?.gitTree !== undefined
      && afterCheckpoint?.gitTree !== undefined
      && beforeCheckpoint.gitTree !== afterCheckpoint.gitTree;
    const directWriteFallback = beforeCheckpoint?.gitTree === undefined
      && afterCheckpoint?.gitTree === undefined
      && outcome.isError === false
      && definition.progressRole === "direct_workspace_write";
    return {
      ...outcome,
      workspaceChanged: treesChanged || directWriteFallback,
      ...(afterCheckpoint?.gitTree === undefined ? {} : { gitTree: afterCheckpoint.gitTree }),
    };
  }
}
