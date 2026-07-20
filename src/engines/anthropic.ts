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
  makeHeaders,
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
    return parsed.data;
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
      stream: false,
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

    const raw = await fetchJson({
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
