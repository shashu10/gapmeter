import { z } from "zod";

import {
  EngineConfigurationError,
  EngineRequestError,
  EngineResponseError,
} from "./errors.ts";
import {
  approximateTokenCount,
  endpointUrl,
  fetchJson,
  fetchServerSentEvents,
  makeHeaders,
  redactSecrets,
} from "./http.ts";
import type {
  ChatRequest,
  ChatResponse,
  Engine,
  EngineAuth,
  FetchLike,
  GenParams,
  JsonObject,
  JsonValue,
  Msg,
  MsgPart,
  ToolChoice,
} from "./types.ts";

const AnthropicContentBlockSchema = z.object({
  type: z.string(),
}).passthrough();

const AnthropicTextBlockSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
}).passthrough();

const AnthropicToolUseBlockSchema = z.object({
  type: z.literal("tool_use"),
  id: z.string().min(1),
  name: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
}).passthrough();

const AnthropicResponseSchema = z.object({
  content: z.array(AnthropicContentBlockSchema),
  stop_reason: z.string().nullable(),
  usage: z.object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    cache_read_input_tokens: z.number().int().nonnegative().optional(),
    cache_creation_input_tokens: z.number().int().nonnegative().optional(),
  }).passthrough(),
}).passthrough();

const ToolInputSchema = z.record(z.string(), z.unknown());

const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(JsonValueSchema),
  z.record(z.string(), JsonValueSchema),
]));

const JsonObjectSchema = z.record(z.string(), JsonValueSchema);

const AnthropicStreamEnvelopeSchema = z.object({
  type: z.string(),
}).passthrough();

export interface AnthropicEngineOptions {
  id: string;
  model: string;
  baseUrl: string;
  endpoint?: string;
  apiKey?: string;
  auth?: EngineAuth;
  authHeader?: string;
  authPrefix?: string;
  apiVersion?: string;
  headers?: Record<string, string>;
  defaultMaxTokens?: number;
  defaultParams?: GenParams;
  charsPerToken?: number;
  fetch?: FetchLike;
  /** Use SSE internally and return one accumulated response. Defaults to true. */
  stream?: boolean;
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "response"}: ${issue.message}`)
    .join("; ");
}

function mergeParams(defaults: GenParams, request: GenParams): GenParams {
  return {
    ...defaults,
    ...request,
    extra: { ...defaults.extra, ...request.extra },
  };
}

function parseHistoricalToolInput(
  engineId: string,
  part: Extract<MsgPart, { type: "tool_call" }>,
): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(part.argsJson) as unknown;
  } catch {
    throw new EngineRequestError(
      engineId,
      `Historical tool call ${part.callId} has invalid JSON arguments`,
    );
  }

  const parsed = ToolInputSchema.safeParse(value);
  if (!parsed.success) {
    throw new EngineRequestError(
      engineId,
      `Historical tool call ${part.callId} arguments must be a JSON object`,
    );
  }
  return parsed.data;
}

function anthropicContent(engineId: string, message: Msg): string | unknown[] {
  const continuationContent = message.role === "assistant"
    ? message.providerData?.anthropic?.content
    : undefined;
  if (continuationContent !== undefined) {
    const parsed = z.array(JsonValueSchema).safeParse(continuationContent);
    if (!parsed.success) {
      throw new EngineRequestError(
        engineId,
        "Anthropic assistant continuation content must be a JSON array",
      );
    }
    const nonEmpty = parsed.data.filter((block) => {
      if (typeof block !== "object" || block === null || Array.isArray(block)) return true;
      if (block.type === "text") return typeof block.text !== "string" || block.text.length > 0;
      if (block.type === "thinking") {
        return typeof block.thinking !== "string" || block.thinking.length > 0;
      }
      return true;
    });
    return nonEmpty.length > 0
      ? nonEmpty
      : [{ type: "text", text: "[The previous assistant response contained no text.]" }];
  }

  if (typeof message.content === "string") return message.content;

  return message.content.map((part) => {
    switch (part.type) {
      case "text":
        return { type: "text", text: part.text };
      case "tool_call":
        if (message.role !== "assistant") {
          throw new EngineRequestError(
            engineId,
            "A tool_call message part must have the assistant role",
          );
        }
        return {
          type: "tool_use",
          id: part.callId,
          name: part.name,
          input: parseHistoricalToolInput(engineId, part),
        };
      case "tool_result":
        if (message.role !== "user") {
          throw new EngineRequestError(
            engineId,
            "A tool_result message part must have the user role",
          );
        }
        return {
          type: "tool_result",
          tool_use_id: part.callId,
          content: part.content,
          ...(part.isError === undefined ? {} : { is_error: part.isError }),
        };
    }
  });
}

function anthropicToolChoice(choice: ToolChoice): unknown {
  if (typeof choice === "object") return { type: "tool", name: choice.name };
  if (choice === "required") return { type: "any" };
  return { type: choice };
}

function normalizeStopReason(reason: string | null): string {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "max_tokens";
    case null:
      return "unknown";
    default:
      return reason;
  }
}

function streamResponseError(
  engineId: string,
  detail: string,
): EngineResponseError {
  return new EngineResponseError(
    engineId,
    `Engine ${engineId} returned an invalid Anthropic event stream: ${detail}`,
  );
}

function streamObject(
  engineId: string,
  value: unknown,
  label: string,
): JsonObject {
  const parsed = JsonObjectSchema.safeParse(value);
  if (!parsed.success) {
    throw streamResponseError(engineId, `${label} must be a JSON object`);
  }
  return parsed.data;
}

function streamIndex(
  engineId: string,
  value: unknown,
  eventType: string,
): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw streamResponseError(
      engineId,
      `${eventType} index must be a non-negative integer`,
    );
  }
  return value;
}

function appendStreamString(options: {
  engineId: string;
  block: JsonObject;
  field: string;
  value: JsonValue | undefined;
  deltaType: string;
}): void {
  if (typeof options.value !== "string") {
    throw streamResponseError(
      options.engineId,
      `${options.deltaType}.${options.field} must be a string`,
    );
  }
  const current = options.block[options.field];
  if (current !== undefined && typeof current !== "string") {
    throw streamResponseError(
      options.engineId,
      `content block ${options.field} must be a string`,
    );
  }
  options.block[options.field] = `${current ?? ""}${options.value}`;
}

async function fetchAnthropicStream(options: {
  engineId: string;
  endpoint: string;
  body: unknown;
  headers: Headers;
  fetch: FetchLike;
  signal?: AbortSignal;
  apiKey?: string;
}): Promise<unknown> {
  let message: JsonObject | undefined;
  const content: JsonObject[] = [];
  const openBlocks = new Set<number>();
  const toolInputJson = new Map<number, string>();
  let sawMessageStop = false;

  for await (const event of fetchServerSentEvents({
    engineId: options.engineId,
    endpoint: options.endpoint,
    body: options.body,
    headers: options.headers,
    fetch: options.fetch,
    signal: options.signal,
    secrets: [options.apiKey],
    onRetry: () => {
      message = undefined;
      content.length = 0;
      openBlocks.clear();
      toolInputJson.clear();
      sawMessageStop = false;
    },
  })) {
    let eventValue: unknown;
    try {
      eventValue = JSON.parse(event.data) as unknown;
    } catch {
      throw streamResponseError(options.engineId, "event data was not JSON");
    }

    if (event.event === "response") {
      if (message !== undefined || content.length > 0 || sawMessageStop) {
        throw streamResponseError(
          options.engineId,
          "received a JSON response after stream events",
        );
      }
      message = streamObject(
        options.engineId,
        eventValue,
        "JSON response",
      );
      if (!Array.isArray(message.content)) {
        throw streamResponseError(
          options.engineId,
          "JSON response content was not an array",
        );
      }
      for (const [index, block] of message.content.entries()) {
        content.push(streamObject(
          options.engineId,
          block,
          `JSON response content block ${index}`,
        ));
      }
      sawMessageStop = true;
      continue;
    }

    const envelope = AnthropicStreamEnvelopeSchema.safeParse(eventValue);
    if (!envelope.success) {
      throw streamResponseError(options.engineId, "event data had no string type");
    }
    const eventType = envelope.data.type;
    if (event.event !== undefined && event.event !== eventType) {
      throw streamResponseError(
        options.engineId,
        `SSE event ${event.event} contained payload type ${eventType}`,
      );
    }
    if (sawMessageStop && eventType !== "ping") {
      throw streamResponseError(
        options.engineId,
        `received ${eventType} after message_stop`,
      );
    }

    if (eventType === "ping") continue;
    if (eventType === "error") {
      const error = streamObject(
        options.engineId,
        envelope.data.error,
        "error event payload",
      );
      const errorType = typeof error.type === "string"
        ? error.type
        : "unknown_error";
      const errorMessage = typeof error.message === "string"
        ? error.message
        : "Unknown error";
      const detail = redactSecrets(
        `${errorType}: ${errorMessage}`.slice(0, 2_048),
        [options.apiKey],
      );
      throw new EngineResponseError(
        options.engineId,
        `Engine ${options.engineId} received an Anthropic stream error: ${detail}`,
      );
    }

    if (eventType === "message_start") {
      if (message !== undefined) {
        throw streamResponseError(
          options.engineId,
          "received duplicate message_start",
        );
      }
      message = streamObject(
        options.engineId,
        envelope.data.message,
        "message_start.message",
      );
      if (!Array.isArray(message.content) || message.content.length !== 0) {
        throw streamResponseError(
          options.engineId,
          "message_start.message.content must be an empty array",
        );
      }
      continue;
    }

    if (message === undefined) {
      // Future event types are allowed, but known message events cannot precede
      // the message envelope that they mutate.
      if (
        eventType === "content_block_start" ||
        eventType === "content_block_delta" ||
        eventType === "content_block_stop" ||
        eventType === "message_delta" ||
        eventType === "message_stop"
      ) {
        throw streamResponseError(
          options.engineId,
          `received ${eventType} before message_start`,
        );
      }
      continue;
    }

    if (eventType === "content_block_start") {
      const index = streamIndex(options.engineId, envelope.data.index, eventType);
      if (index !== content.length) {
        throw streamResponseError(
          options.engineId,
          `content block index ${index} was out of sequence`,
        );
      }
      const block = streamObject(
        options.engineId,
        envelope.data.content_block,
        "content_block_start.content_block",
      );
      if (typeof block.type !== "string") {
        throw streamResponseError(
          options.engineId,
          "content block had no string type",
        );
      }
      content.push(block);
      openBlocks.add(index);
      continue;
    }

    if (eventType === "content_block_delta") {
      const index = streamIndex(options.engineId, envelope.data.index, eventType);
      const block = content[index];
      if (!block || !openBlocks.has(index)) {
        throw streamResponseError(
          options.engineId,
          `content block delta referenced unopened index ${index}`,
        );
      }
      const delta = streamObject(
        options.engineId,
        envelope.data.delta,
        "content_block_delta.delta",
      );
      if (typeof delta.type !== "string") {
        throw streamResponseError(
          options.engineId,
          "content block delta had no string type",
        );
      }

      if (delta.type === "text_delta") {
        appendStreamString({
          engineId: options.engineId,
          block,
          field: "text",
          value: delta.text,
          deltaType: delta.type,
        });
      } else if (delta.type === "thinking_delta") {
        appendStreamString({
          engineId: options.engineId,
          block,
          field: "thinking",
          value: delta.thinking,
          deltaType: delta.type,
        });
      } else if (delta.type === "signature_delta") {
        appendStreamString({
          engineId: options.engineId,
          block,
          field: "signature",
          value: delta.signature,
          deltaType: delta.type,
        });
      } else if (delta.type === "input_json_delta") {
        if (typeof delta.partial_json !== "string") {
          throw streamResponseError(
            options.engineId,
            "input_json_delta.partial_json must be a string",
          );
        }
        toolInputJson.set(
          index,
          `${toolInputJson.get(index) ?? ""}${delta.partial_json}`,
        );
      } else if (delta.type === "citations_delta") {
        if (delta.citation === undefined) {
          throw streamResponseError(
            options.engineId,
            "citations_delta.citation was missing",
          );
        }
        const citations = block.citations;
        if (citations !== undefined && citations !== null && !Array.isArray(citations)) {
          throw streamResponseError(
            options.engineId,
            "content block citations was not an array",
          );
        }
        block.citations = [
          ...(Array.isArray(citations) ? citations : []),
          delta.citation,
        ];
      } else if (delta.type.endsWith("_delta")) {
        // Preserve simple future string deltas without rejecting a compatible
        // event added under Anthropic's versioning policy.
        const field = delta.type.slice(0, -"_delta".length);
        if (typeof delta[field] === "string") {
          appendStreamString({
            engineId: options.engineId,
            block,
            field,
            value: delta[field],
            deltaType: delta.type,
          });
        }
      }
      continue;
    }

    if (eventType === "content_block_stop") {
      const index = streamIndex(options.engineId, envelope.data.index, eventType);
      const block = content[index];
      if (!block || !openBlocks.delete(index)) {
        throw streamResponseError(
          options.engineId,
          `content block stop referenced unopened index ${index}`,
        );
      }
      const partialInput = toolInputJson.get(index);
      if (partialInput !== undefined) {
        let input: unknown;
        try {
          input = JSON.parse(partialInput || "{}") as unknown;
        } catch {
          throw streamResponseError(
            options.engineId,
            `tool input at content block ${index} was not complete JSON`,
          );
        }
        block.input = streamObject(
          options.engineId,
          input,
          `tool input at content block ${index}`,
        );
        toolInputJson.delete(index);
      }
      continue;
    }

    if (eventType === "message_delta") {
      const delta = streamObject(
        options.engineId,
        envelope.data.delta,
        "message_delta.delta",
      );
      Object.assign(message, delta);

      if (envelope.data.usage !== undefined) {
        const usage = streamObject(
          options.engineId,
          envelope.data.usage,
          "message_delta.usage",
        );
        const priorUsage = message.usage === undefined
          ? {}
          : streamObject(options.engineId, message.usage, "message usage");
        message.usage = { ...priorUsage, ...usage };
      }
      continue;
    }

    if (eventType === "message_stop") {
      sawMessageStop = true;
    }
    // Unknown event types are intentionally ignored for forward compatibility.
  }

  if (!message) {
    throw streamResponseError(
      options.engineId,
      "stream ended before message_start",
    );
  }
  if (!sawMessageStop) {
    throw streamResponseError(options.engineId, "stream ended before message_stop");
  }
  if (openBlocks.size > 0) {
    throw streamResponseError(
      options.engineId,
      "stream ended with an open content block",
    );
  }
  message.content = content;
  return message;
}

export class AnthropicMessagesEngine implements Engine {
  readonly id: string;
  readonly model: string;

  readonly #endpoint: string;
  readonly #apiKey?: string;
  readonly #auth: EngineAuth;
  readonly #authHeader?: string;
  readonly #authPrefix?: string;
  readonly #apiVersion: string;
  readonly #headers: Record<string, string>;
  readonly #defaultMaxTokens: number;
  readonly #defaultParams: GenParams;
  readonly #charsPerToken: number;
  readonly #fetch: FetchLike;
  readonly #stream: boolean;

  constructor(options: AnthropicEngineOptions) {
    this.id = options.id;
    this.model = options.model;
    this.#endpoint = endpointUrl(options.baseUrl, options.endpoint ?? "/v1/messages");
    this.#apiKey = options.apiKey;
    this.#auth = options.auth ?? "x-api-key";
    this.#authHeader = options.authHeader;
    this.#authPrefix = options.authPrefix;
    this.#apiVersion = options.apiVersion ?? "2023-06-01";
    this.#headers = options.headers ?? {};
    this.#defaultMaxTokens = options.defaultMaxTokens ?? 4_096;
    this.#defaultParams = options.defaultParams ?? {};
    this.#charsPerToken = options.charsPerToken ?? 3.6;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#stream = options.stream ?? true;

    if (this.#auth !== "none" && !this.#apiKey) {
      throw new EngineConfigurationError(
        this.id,
        `Engine ${this.id} requires an API key`,
      );
    }
  }

  countTokens(text: string): number {
    return approximateTokenCount(text, this.#charsPerToken);
  }

  async chat(req: ChatRequest, signal?: AbortSignal): Promise<ChatResponse> {
    const params = mergeParams(this.#defaultParams, req.params);
    const headers = makeHeaders(
      { ...this.#headers, "anthropic-version": this.#apiVersion },
      {
        type: this.#auth,
        apiKey: this.#apiKey,
        header: this.#authHeader,
        prefix: this.#authPrefix,
      },
    );

    const body: Record<string, unknown> = {
      ...params.extra,
      model: this.model,
      system: req.system,
      messages: req.messages.map((message) => ({
        role: message.role,
        content: anthropicContent(this.id, message),
      })),
      max_tokens: params.maxTokens ?? this.#defaultMaxTokens,
      stream: this.#stream,
    };

    // Typed request fields are authoritative over the provider escape hatch.
    // In particular, an empty tool list must not inherit tool definitions or a
    // tool choice from profile/request `extra` values.
    delete body.tools;
    delete body.tool_choice;

    if (req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        input_schema: tool.inputSchema,
      }));
    }
    if (params.temperature !== undefined) body.temperature = params.temperature;
    if (params.topP !== undefined) body.top_p = params.topP;
    if (params.topK !== undefined) body.top_k = params.topK;
    if (params.stop !== undefined) body.stop_sequences = params.stop;
    if (params.toolChoice !== undefined && req.tools.length > 0) {
      body.tool_choice = anthropicToolChoice(params.toolChoice);
    }

    const raw = this.#stream
      ? await fetchAnthropicStream({
          engineId: this.id,
          endpoint: this.#endpoint,
          body,
          headers,
          fetch: this.#fetch,
          signal,
          apiKey: this.#apiKey,
        })
      : await fetchJson({
          engineId: this.id,
          endpoint: this.#endpoint,
          body,
          headers,
          fetch: this.#fetch,
          signal,
          secrets: [this.#apiKey],
        });

    const parsed = AnthropicResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new EngineResponseError(
        this.id,
        `Engine ${this.id} returned an invalid Anthropic response: ${formatIssues(parsed.error)}`,
      );
    }

    const text: string[] = [];
    const toolCalls: NonNullable<ChatResponse["toolCalls"]> = [];
    const assistantContent: MsgPart[] = [];
    for (const block of parsed.data.content) {
      if (block.type === "text") {
        const textBlock = AnthropicTextBlockSchema.safeParse(block);
        if (!textBlock.success) {
          throw new EngineResponseError(
            this.id,
            `Engine ${this.id} returned an invalid Anthropic text block: ${formatIssues(textBlock.error)}`,
          );
        }
        text.push(textBlock.data.text);
        assistantContent.push({ type: "text", text: textBlock.data.text });
      } else if (block.type === "tool_use") {
        const toolBlock = AnthropicToolUseBlockSchema.safeParse(block);
        if (!toolBlock.success) {
          throw new EngineResponseError(
            this.id,
            `Engine ${this.id} returned an invalid Anthropic tool block: ${formatIssues(toolBlock.error)}`,
          );
        }
        toolCalls.push({
          callId: toolBlock.data.id,
          name: toolBlock.data.name,
          argsJson: JSON.stringify(toolBlock.data.input),
        });
        assistantContent.push({
          type: "tool_call",
          callId: toolBlock.data.id,
          name: toolBlock.data.name,
          argsJson: JSON.stringify(toolBlock.data.input),
        });
      }
    }
    const continuationContent = z.array(JsonValueSchema).safeParse(
      parsed.data.content,
    );
    if (!continuationContent.success) {
      throw new EngineResponseError(
        this.id,
        `Engine ${this.id} returned non-JSON Anthropic continuation content`,
      );
    }

    return {
      ...(text.length === 0 ? {} : { text: text.join("") }),
      ...(toolCalls.length === 0 ? {} : { toolCalls }),
      usage: {
        inputTokens: parsed.data.usage.input_tokens,
        outputTokens: parsed.data.usage.output_tokens,
        ...(parsed.data.usage.cache_read_input_tokens === undefined
          ? {}
          : { cacheReadTokens: parsed.data.usage.cache_read_input_tokens }),
        ...(parsed.data.usage.cache_creation_input_tokens === undefined
          ? {}
          : { cacheWriteTokens: parsed.data.usage.cache_creation_input_tokens }),
      },
      stopReason: normalizeStopReason(parsed.data.stop_reason),
      raw,
      assistantMessage: {
        role: "assistant",
        content: assistantContent,
        providerData: {
          anthropic: { content: continuationContent.data },
        },
      },
    };
  }
}

export function createAnthropicEngine(
  options: AnthropicEngineOptions,
): AnthropicMessagesEngine {
  return new AnthropicMessagesEngine(options);
}
