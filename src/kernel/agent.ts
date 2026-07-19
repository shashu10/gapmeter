import { z } from "zod";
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
} from "../tools/types.ts";
import { createToolIntentKey, ToolIntentLedger } from "../policies/tool.ts";
import { canonicalJson } from "./canonical.ts";
import type { Cost, EventPayload, MessageRef, StoredContent } from "./events.ts";
import type { CheckpointProvider } from "./checkpoint.ts";
import type { RunSession } from "./run.ts";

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

export class AgentRunner {
  readonly #options: AgentRunnerOptions;
  readonly #definitions: Map<string, ToolDefinition>;
  readonly #toolSchemas: ToolSchema[];
  readonly #ledger = new ToolIntentLedger<PriorToolResult>();

  constructor(options: AgentRunnerOptions) {
    this.#options = options;
    this.#definitions = new Map(options.tools.map((tool) => [tool.name, tool]));
    if (this.#definitions.size !== options.tools.length) throw new Error("Tool names must be unique");
    this.#toolSchemas = engineToolSchemas(options.tools);
  }

  async run(): Promise<AgentRunResult> {
    const { session, engine } = this.#options;
    const maxTurns = this.#options.maxTurns ?? 40;
    const params = this.#options.params ?? {};
    const messages: Msg[] = [{ role: "user", content: this.#options.instruction }];

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      if (this.#options.signal?.aborted) {
        await session.end("aborted", SIGNAL_ABORT_REASON);
        return { runId: session.id, status: "aborted", turns: turn - 1 };
      }

      const turnStart = await session.startTurn(turn);
      const storedSystem = await session.blobs.storeText(this.#options.system);
      await session.bus.emit({
        type: "model.request",
        payload: {
          engine: engine.id,
          model: engine.model,
          messages: await messageRefs(session, messages),
          toolsOffered: this.#toolSchemas.map((tool) => tool.name),
          params: compactRecord(params as Record<string, unknown>),
          system: storedSystem,
        },
      });

      let response: ChatResponse;
      try {
        response = await engine.chat(
          { system: this.#options.system, messages, tools: this.#toolSchemas, params },
          this.#options.signal,
        );
      } catch (error) {
        const aborted = this.#options.signal?.aborted === true || error instanceof AgentAbortError;
        const message = aborted ? abortReason(error, this.#options.signal) : readableError(error);
        await session.bus.emit({
          type: "model.error",
          payload: { message, retriable: false, ...(aborted ? { aborted: true } : {}) },
        });
        await this.#endTurn(turn, aborted ? "aborted" : "model_error", 0);
        await session.end(aborted ? "aborted" : "failed", message);
        return { runId: session.id, status: aborted ? "aborted" : "failed", turns: turn };
      }

      await session.bus.emit({
        type: "model.response",
        payload: await responsePayload(session, response),
        cost: this.#options.costForResponse?.(response) ?? priceUsage(response.usage, this.#options.pricing),
      });
      messages.push(response.assistantMessage ?? assistantMessage(response));

      const calls = response.toolCalls ?? [];
      if (calls.length === 0) {
        await this.#endTurn(turn, response.stopReason, 0);
        await session.end("completed");
        return { runId: session.id, status: "completed", turns: turn, text: response.text };
      }

      const toolResults: MsgPart[] = [];
      for (const call of calls) {
        const result = await this.#executeTool(call, turnStart.seq);
        toolResults.push({
          type: "tool_result",
          callId: call.callId,
          content: result.output,
          ...(result.isError ? { isError: true } : {}),
        });
      }
      messages.push({ role: "user", content: toolResults });
      await this.#endTurn(turn, response.stopReason, calls.length);
    }

    await session.end("aborted", `Maximum turn count (${maxTurns}) reached`);
    return { runId: session.id, status: "aborted", turns: maxTurns };
  }

  async #endTurn(turn: number, stopReason: string, toolCalls: number): Promise<void> {
    const { session, checkpointManager } = this.#options;
    await session.endTurn(turn, stopReason, toolCalls);
    if (checkpointManager !== undefined) await session.checkpoint(checkpointManager);
  }

  async #executeTool(call: { name: string; argsJson: string; callId: string }, planStepId: number): Promise<{ output: string; isError: boolean }> {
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

    const intentKey = createToolIntentKey(
      call.name,
      validationError === undefined ? parsedArguments : call.argsJson,
      planStepId,
    );
    const sideEffect = definition?.sideEffect ?? "none";
    const prior = sideEffect === "none" ? undefined : this.#ledger.find(session.id, intentKey)?.result;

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
      return { output: prior.output, isError: false };
    }

    if (this.#options.checkpointManager !== undefined && sideEffect !== "none") {
      await session.checkpoint(this.#options.checkpointManager);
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
        payload: {
          callId: call.callId,
          ok: false,
          failureClass: failure.failureClass,
          message: failure.message,
          retriable: failure.retriable,
          attempt: 1,
        },
      });
      return { output: failure.message, isError: true };
    }

    const context: ToolExecutionContext = {
      workspace: this.#options.workspace,
      signal: this.#options.signal,
    };
    const started = performance.now();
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
      return { output: result.output, isError: false };
    } catch (error) {
      const failure = toToolExecutionError(error);
      await session.bus.emit({
        type: "tool.error",
        payload: {
          callId: call.callId,
          ok: false,
          failureClass: failure.failureClass,
          message: failure.message,
          retriable: failure.retriable,
          attempt: 1,
        },
      });
      return { output: failure.message, isError: true };
    } finally {
      if (this.#options.checkpointManager !== undefined && sideEffect !== "none") {
        await session.checkpoint(this.#options.checkpointManager);
      }
    }
  }
}
