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
} from "./http.ts";
import type {
  ChatRequest,
  ChatResponse,
  Engine,
  EngineAuth,
  FetchLike,
  GenParams,
  JsonObject,
  Msg,
  MsgPart,
  ToolChoice,
} from "./types.ts";

const OpenAIToolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal("function").optional(),
  function: z.object({
    name: z.string().min(1),
    arguments: z.string(),
  }).passthrough(),
}).passthrough();

const OpenAIUsageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  prompt_tokens_details: z.object({
    cached_tokens: z.number().int().nonnegative().optional(),
  }).passthrough().optional(),
  completion_tokens_details: z.object({
    reasoning_tokens: z.number().int().nonnegative().optional(),
  }).passthrough().optional(),
}).passthrough();

const OpenAIResponseSchema = z.object({
  choices: z.array(z.object({
    finish_reason: z.string().nullable(),
    message: z.object({
      role: z.literal("assistant").optional(),
      content: z.string().nullable().optional(),
      reasoning_content: z.string().nullable().optional(),
      tool_calls: z.array(OpenAIToolCallSchema).optional(),
    }).passthrough(),
  }).passthrough()).min(1),
  usage: OpenAIUsageSchema,
}).passthrough();

const OpenAIStreamChunkSchema = z.object({
  choices: z.array(z.object({
    index: z.number().int().nonnegative(),
    finish_reason: z.string().nullable().optional(),
    delta: z.object({
      role: z.literal("assistant").optional(),
      content: z.string().nullable().optional(),
      reasoning_content: z.string().nullable().optional(),
      tool_calls: z.array(z.object({
        index: z.number().int().nonnegative(),
        id: z.string().optional(),
        type: z.literal("function").optional(),
        function: z.object({
          name: z.string().optional(),
          arguments: z.string().optional(),
        }).passthrough().optional(),
      }).passthrough()).optional(),
    }).passthrough(),
  }).passthrough()),
  usage: OpenAIUsageSchema.nullable().optional(),
}).passthrough();

type OpenAIMessage = Record<string, unknown>;

export interface OpenAIEngineOptions {
  id: string;
  model: string;
  baseUrl: string;
  endpoint?: string;
  apiKey?: string;
  auth?: EngineAuth;
  authHeader?: string;
  authPrefix?: string;
  headers?: Record<string, string>;
  defaultMaxTokens?: number;
  defaultParams?: GenParams;
  charsPerToken?: number;
  strictToolSchemas?: boolean;
  maxTokensParam?: "max_tokens" | "max_completion_tokens";
  supportsTemperature?: boolean;
  systemAsUserMessage?: boolean;
  additiveReasoningTokens?: boolean;
  stream?: boolean;
  fetch?: FetchLike;
}

interface OpenAIRequestResult {
  envelope: unknown;
  raw: unknown;
}

async function fetchOpenAIStream(options: {
  engineId: string;
  endpoint: string;
  body: unknown;
  headers: Headers;
  fetch: FetchLike;
  signal?: AbortSignal;
  secrets?: ReadonlyArray<string | undefined>;
}): Promise<OpenAIRequestResult> {
  const chunks: unknown[] = [];
  const content: string[] = [];
  const reasoningContent: string[] = [];
  const toolCalls = new Map<number, {
    id: string;
    name: string;
    arguments: string;
  }>();
  let usage: z.infer<typeof OpenAIUsageSchema> | undefined;
  let finishReason: string | null | undefined;

  for await (
    const event of fetchServerSentEvents({
      ...options,
      onRetry: () => {
        chunks.length = 0;
        content.length = 0;
        reasoningContent.length = 0;
        toolCalls.clear();
        usage = undefined;
        finishReason = undefined;
      },
    })
  ) {
    if (event.data.trim() === "[DONE]") continue;

    let raw: unknown;
    try {
      raw = JSON.parse(event.data) as unknown;
    } catch {
      throw new EngineResponseError(
        options.engineId,
        `Engine ${options.engineId} returned invalid JSON in an OpenAI event stream`,
      );
    }

    // Compatibility fallback for endpoints that ignore stream=true.
    if (event.event === "response") return { envelope: raw, raw };

    const parsed = OpenAIStreamChunkSchema.safeParse(raw);
    if (!parsed.success) {
      throw new EngineResponseError(
        options.engineId,
        `Engine ${options.engineId} returned an invalid OpenAI stream chunk: ${formatIssues(parsed.error)}`,
      );
    }
    chunks.push(raw);
    if (parsed.data.usage) usage = parsed.data.usage;

    for (const choice of parsed.data.choices) {
      if (choice.index !== 0) continue;
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        finishReason = choice.finish_reason;
      }
      if (choice.delta.content) content.push(choice.delta.content);
      if (choice.delta.reasoning_content) {
        reasoningContent.push(choice.delta.reasoning_content);
      }
      for (const delta of choice.delta.tool_calls ?? []) {
        const accumulated = toolCalls.get(delta.index) ?? {
          id: "",
          name: "",
          arguments: "",
        };
        if (delta.id !== undefined) accumulated.id = delta.id;
        if (delta.function?.name !== undefined) {
          accumulated.name += delta.function.name;
        }
        if (delta.function?.arguments !== undefined) {
          accumulated.arguments += delta.function.arguments;
        }
        toolCalls.set(delta.index, accumulated);
      }
    }
  }

  if (!usage) {
    throw new EngineResponseError(
      options.engineId,
      `Engine ${options.engineId} ended an OpenAI event stream without usage`,
    );
  }
  if (finishReason === undefined || finishReason === null) {
    throw new EngineResponseError(
      options.engineId,
      `Engine ${options.engineId} ended an OpenAI event stream without a finish reason`,
    );
  }

  const text = content.join("");
  const thinking = reasoningContent.join("");
  const message = {
    role: "assistant" as const,
    content: text === "" ? null : text,
    ...(thinking === "" ? {} : { reasoning_content: thinking }),
    ...(toolCalls.size === 0
      ? {}
      : {
          tool_calls: [...toolCalls.entries()]
            .sort(([left], [right]) => left - right)
            .map(([, call]) => ({
              id: call.id,
              type: "function" as const,
              function: { name: call.name, arguments: call.arguments },
            })),
        }),
  };
  return {
    envelope: {
      choices: [{ index: 0, finish_reason: finishReason, message }],
      usage,
    },
    raw: chunks,
  };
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

function flushText(
  messages: OpenAIMessage[],
  role: "user" | "assistant",
  text: string[],
): void {
  if (text.length === 0) return;
  messages.push({ role, content: text.join("") });
  text.length = 0;
}

function openAIMessages(engineId: string, message: Msg): OpenAIMessage[] {
  if (typeof message.content === "string") {
    return [{
      ...(message.role === "assistant" ? message.providerData?.openai : {}),
      role: message.role,
      content: message.content,
    }];
  }

  if (message.role === "assistant") {
    const text: string[] = [];
    const toolCalls: unknown[] = [];
    for (const part of message.content) {
      if (part.type === "text") {
        text.push(part.text);
      } else if (part.type === "tool_call") {
        toolCalls.push({
          id: part.callId,
          type: "function",
          function: { name: part.name, arguments: part.argsJson },
        });
      } else {
        throw new EngineRequestError(
          engineId,
          "A tool_result message part must have the user role",
        );
      }
    }
    return [{
      ...message.providerData?.openai,
      role: "assistant",
      content: text.length === 0 ? null : text.join(""),
      ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
    }];
  }

  const messages: OpenAIMessage[] = [];
  const text: string[] = [];
  for (const part of message.content) {
    if (part.type === "text") {
      text.push(part.text);
    } else if (part.type === "tool_result") {
      flushText(messages, "user", text);
      messages.push({
        role: "tool",
        tool_call_id: part.callId,
        content: part.content,
      });
    } else {
      throw new EngineRequestError(
        engineId,
        "A tool_call message part must have the assistant role",
      );
    }
  }
  flushText(messages, "user", text);
  return messages.length === 0 ? [{ role: "user", content: "" }] : messages;
}

function openAIToolChoice(choice: ToolChoice): unknown {
  if (typeof choice === "object") {
    return { type: "function", function: { name: choice.name } };
  }
  return choice;
}

function normalizeStopReason(reason: string | null): string {
  if (reason === "length") return "max_tokens";
  return reason ?? "unknown";
}

export class OpenAIChatCompletionsEngine implements Engine {
  readonly id: string;
  readonly model: string;

  readonly #endpoint: string;
  readonly #apiKey?: string;
  readonly #auth: EngineAuth;
  readonly #authHeader?: string;
  readonly #authPrefix?: string;
  readonly #headers: Record<string, string>;
  readonly #defaultMaxTokens: number;
  readonly #defaultParams: GenParams;
  readonly #charsPerToken: number;
  readonly #strictToolSchemas: boolean;
  readonly #maxTokensParam: "max_tokens" | "max_completion_tokens";
  readonly #supportsTemperature: boolean;
  readonly #systemAsUserMessage: boolean;
  readonly #additiveReasoningTokens: boolean;
  readonly #stream: boolean;
  readonly #fetch: FetchLike;

  constructor(options: OpenAIEngineOptions) {
    this.id = options.id;
    this.model = options.model;
    this.#endpoint = endpointUrl(options.baseUrl, options.endpoint ?? "/v1/chat/completions");
    this.#apiKey = options.apiKey;
    this.#auth = options.auth ?? "bearer";
    this.#authHeader = options.authHeader;
    this.#authPrefix = options.authPrefix;
    this.#headers = options.headers ?? {};
    this.#defaultMaxTokens = options.defaultMaxTokens ?? 4_096;
    this.#defaultParams = options.defaultParams ?? {};
    this.#charsPerToken = options.charsPerToken ?? 3.6;
    this.#strictToolSchemas = options.strictToolSchemas ?? false;
    this.#maxTokensParam = options.maxTokensParam ?? "max_tokens";
    this.#supportsTemperature = options.supportsTemperature ?? true;
    this.#systemAsUserMessage = options.systemAsUserMessage ?? false;
    this.#additiveReasoningTokens = options.additiveReasoningTokens ?? false;
    this.#stream = options.stream ?? false;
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
    const messages: OpenAIMessage[] = [];
    if (req.system.length > 0) {
      messages.push({
        role: this.#systemAsUserMessage ? "user" : "system",
        content: req.system,
      });
    }
    for (const message of req.messages) {
      messages.push(...openAIMessages(this.id, message));
    }

    const body: Record<string, unknown> = {
      ...params.extra,
      model: this.model,
      messages,
      stream: this.#stream,
      [this.#maxTokensParam]: params.maxTokens ?? this.#defaultMaxTokens,
    };

    // Typed request fields are authoritative over the provider escape hatch.
    // In particular, an empty tool list must not inherit tool controls from
    // profile/request `extra` values.
    delete body.tools;
    delete body.tool_choice;
    delete body.parallel_tool_calls;
    delete body.stream_options;
    if (this.#stream) body.stream_options = { include_usage: true };

    if (req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          ...(tool.description === undefined ? {} : { description: tool.description }),
          parameters: tool.inputSchema,
          ...(this.#strictToolSchemas ? { strict: true } : {}),
        },
      }));
    }
    if (params.temperature !== undefined && this.#supportsTemperature) {
      body.temperature = params.temperature;
    }
    if (params.topP !== undefined) body.top_p = params.topP;
    if (params.stop !== undefined) body.stop = params.stop;
    if (params.reasoningEffort !== undefined) {
      body.reasoning_effort = params.reasoningEffort;
    }
    if (params.parallelToolCalls !== undefined && req.tools.length > 0) {
      body.parallel_tool_calls = params.parallelToolCalls;
    }
    if (params.toolChoice !== undefined && req.tools.length > 0) {
      body.tool_choice = openAIToolChoice(params.toolChoice);
    }

    const requestOptions = {
      engineId: this.id,
      endpoint: this.#endpoint,
      body,
      headers: makeHeaders(this.#headers, {
        type: this.#auth,
        apiKey: this.#apiKey,
        header: this.#authHeader,
        prefix: this.#authPrefix,
      }),
      fetch: this.#fetch,
      signal,
      secrets: [this.#apiKey],
    };
    const request = this.#stream
      ? await fetchOpenAIStream(requestOptions)
      : {
          envelope: await fetchJson(requestOptions),
          raw: undefined,
        };
    const raw = request.raw ?? request.envelope;

    const parsed = OpenAIResponseSchema.safeParse(request.envelope);
    if (!parsed.success) {
      throw new EngineResponseError(
        this.id,
        `Engine ${this.id} returned an invalid OpenAI response: ${formatIssues(parsed.error)}`,
      );
    }

    const choice = parsed.data.choices[0];
    if (!choice) {
      throw new EngineResponseError(this.id, `Engine ${this.id} returned no choices`);
    }
    const toolCalls = choice.message.tool_calls?.map((call) => ({
      callId: call.id,
      name: call.function.name,
      argsJson: call.function.arguments,
    }));
    const assistantContent: MsgPart[] = [];
    if (choice.message.content !== null && choice.message.content !== undefined) {
      assistantContent.push({ type: "text", text: choice.message.content });
    }
    for (const call of toolCalls ?? []) {
      assistantContent.push({
        type: "tool_call",
        callId: call.callId,
        name: call.name,
        argsJson: call.argsJson,
      });
    }
    const {
      role: _role,
      content: _content,
      tool_calls: _toolCalls,
      ...opaqueAssistantFields
    } = choice.message;
    const providerData = Object.keys(opaqueAssistantFields).length === 0
      ? undefined
      : { openai: opaqueAssistantFields as JsonObject };

    const reportedInputTokens = parsed.data.usage.prompt_tokens;
    const reasoningTokens = parsed.data.usage.completion_tokens_details?.reasoning_tokens;
    const cacheReadTokens = parsed.data.usage.prompt_tokens_details?.cached_tokens === undefined
      ? undefined
      : Math.min(reportedInputTokens, parsed.data.usage.prompt_tokens_details.cached_tokens);

    return {
      ...(choice.message.content === null || choice.message.content === undefined
        ? {}
        : { text: choice.message.content }),
      ...(toolCalls === undefined || toolCalls.length === 0 ? {} : { toolCalls }),
      usage: {
        // OpenAI-compatible APIs report cached tokens as a subset of prompt_tokens.
        inputTokens: reportedInputTokens - (cacheReadTokens ?? 0),
        outputTokens: parsed.data.usage.completion_tokens
          + (this.#additiveReasoningTokens ? reasoningTokens ?? 0 : 0),
        ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
        ...(reasoningTokens === undefined
          ? {}
          : { reasoningTokens }),
      },
      stopReason: normalizeStopReason(choice.finish_reason),
      raw,
      assistantMessage: {
        role: "assistant",
        content: assistantContent,
        ...(providerData === undefined ? {} : { providerData }),
      },
    };
  }
}

export function createOpenAIEngine(
  options: OpenAIEngineOptions,
): OpenAIChatCompletionsEngine {
  return new OpenAIChatCompletionsEngine(options);
}
