export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

export interface JsonObject {
  [key: string]: JsonValue;
}

export type MsgRole = "user" | "assistant";

export interface TextPart {
  type: "text";
  text: string;
}

export interface ToolCallPart {
  type: "tool_call";
  callId: string;
  name: string;
  /** The provider's JSON argument string. Validation happens before dispatch. */
  argsJson: string;
}

export interface ToolResultPart {
  type: "tool_result";
  callId: string;
  content: string;
  isError?: boolean;
}

export type MsgPart = TextPart | ToolCallPart | ToolResultPart;

export interface MsgProviderData {
  /** Opaque, JSON-safe fields required to continue an Anthropic-compatible turn. */
  anthropic?: JsonObject;
  /** Opaque, JSON-safe fields required to continue an OpenAI-compatible turn. */
  openai?: JsonObject;
}

export interface Msg {
  role: MsgRole;
  content: string | MsgPart[];
  /** Namespacing keeps provider continuations out of cross-engine branches. */
  providerData?: MsgProviderData;
}

export interface ToolSchema {
  name: string;
  description?: string;
  inputSchema: JsonObject;
}

export interface ToolCall {
  [key: string]: unknown;
  name: string;
  argsJson: string;
  callId: string;
}

export interface Usage {
  /** Uncached input tokens. Total input is this value plus cache read/write tokens. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export type ToolChoice = "auto" | "none" | "required" | { name: string };

export interface GenParams {
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stop?: string[];
  reasoningEffort?: string;
  parallelToolCalls?: boolean;
  toolChoice?: ToolChoice;
  /** Provider-compatible, JSON-only escape hatch. Reserved request fields win. */
  extra?: JsonObject;
}

export interface ChatRequest {
  system: string;
  messages: Msg[];
  tools: ToolSchema[];
  params: GenParams;
}

export interface ChatResponse {
  text?: string;
  toolCalls?: ToolCall[];
  usage: Usage;
  stopReason: string;
  raw: unknown;
  /** The assistant turn to append verbatim for a continuation request. */
  assistantMessage?: Msg;
}

export interface Engine {
  id: string;
  model: string;
  chat(req: ChatRequest, signal?: AbortSignal): Promise<ChatResponse>;
  countTokens?(text: string): number;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type EngineAdapter = "anthropic" | "openai";

export type EngineAuth = "bearer" | "x-api-key" | "none";

export interface ModelPricing {
  inputPerMtok: number;
  outputPerMtok: number;
  cacheReadPerMtok?: number;
  cacheWritePerMtok?: number;
  sourceUrl?: string;
  retrievedAt?: string;
  validUntil?: string;
}

export interface EngineDialect {
  strictToolSchemas?: boolean;
  maxTokensParam?: "max_tokens" | "max_completion_tokens";
  supportsTemperature?: boolean;
  systemAsUserMessage?: boolean;
  /** Provider reports reasoning tokens outside its completion-token total. */
  additiveReasoningTokens?: boolean;
  /** Use incremental SSE Chat Completions instead of one buffered JSON response. */
  stream?: boolean;
  [key: string]: string | number | boolean | undefined;
}

export interface EngineProfile {
  id: string;
  label?: string;
  /** Vendor provenance; distinct from the wire-protocol adapter. */
  provider: string;
  adapter: EngineAdapter;
  model: string;
  baseUrl: string;
  endpoint: string;
  apiKeyEnv?: string;
  auth: EngineAuth;
  authHeader?: string;
  authPrefix?: string;
  apiVersion?: string;
  effectiveContextTokens: number;
  charsPerToken: number;
  defaultMaxTokens: number;
  headers: Record<string, string>;
  defaults: GenParams;
  dialect: EngineDialect;
  pricing?: ModelPricing;
}

export interface EngineFactoryOptions {
  fetch?: FetchLike;
  env?: Record<string, string | undefined>;
}
