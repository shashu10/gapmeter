import { z } from "zod";

import { AnthropicMessagesEngine } from "./anthropic.ts";
import {
  EngineConfigurationError,
  EngineProfileError,
} from "./errors.ts";
import { OpenAIChatCompletionsEngine } from "./openai.ts";
import type {
  Engine,
  EngineDialect,
  EngineFactoryOptions,
  EngineProfile,
  GenParams,
  JsonObject,
  JsonValue,
  ToolChoice,
} from "./types.ts";

const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

const JsonObjectSchema: z.ZodType<JsonObject> = z.record(
  z.string(),
  JsonValueSchema,
);

const ToolChoiceSchema = z.union([
  z.enum(["auto", "none", "required"]),
  z.object({ name: z.string().min(1) }).strict(),
]);

const DefaultsSchema = z.object({
  max_tokens: z.number().int().positive().optional(),
  temperature: z.number().finite().optional(),
  top_p: z.number().finite().optional(),
  top_k: z.number().int().positive().optional(),
  stop: z.array(z.string()).optional(),
  reasoning_effort: z.string().min(1).optional(),
  parallel_tool_calls: z.boolean().optional(),
  tool_choice: ToolChoiceSchema.optional(),
  extra: JsonObjectSchema.optional(),
}).strict().default({});

const PricingSchema = z.object({
  input_per_mtok: z.number().nonnegative(),
  output_per_mtok: z.number().nonnegative(),
  cache_read_per_mtok: z.number().nonnegative().optional(),
  cache_write_per_mtok: z.number().nonnegative().optional(),
  source_url: z.string().url().optional(),
  retrieved_at: z.string().date().optional(),
  valid_until: z.string().date().optional(),
}).strict();

const DialectValueSchema = z.union([z.string(), z.number(), z.boolean()]);

const RawEngineProfileSchema = z.object({
  id: z.string().min(1).regex(/^[a-z0-9][a-z0-9._-]*$/),
  label: z.string().min(1).optional(),
  provider: z.string().min(1).regex(/^[a-z0-9][a-z0-9._-]*$/),
  adapter: z.enum(["anthropic", "openai"]),
  model: z.string().min(1),
  base_url: z.string().url(),
  endpoint: z.string().min(1).optional(),
  api_key_env: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
  auth: z.enum(["bearer", "x-api-key", "none"]).optional(),
  auth_header: z.string().min(1).optional(),
  auth_prefix: z.string().optional(),
  api_version: z.string().min(1).optional(),
  effective_context_tokens: z.number().int().positive(),
  chars_per_token: z.number().positive().default(3.6),
  default_max_tokens: z.number().int().positive().default(4_096),
  headers: z.record(z.string(), z.string()).default({}),
  defaults: DefaultsSchema,
  dialect: z.record(z.string(), DialectValueSchema).default({}),
  pricing: PricingSchema.optional(),
}).strict();

type RawEngineProfile = z.infer<typeof RawEngineProfileSchema>;

function normalizeDefaults(defaults: RawEngineProfile["defaults"]): GenParams {
  return {
    ...(defaults.max_tokens === undefined ? {} : { maxTokens: defaults.max_tokens }),
    ...(defaults.temperature === undefined ? {} : { temperature: defaults.temperature }),
    ...(defaults.top_p === undefined ? {} : { topP: defaults.top_p }),
    ...(defaults.top_k === undefined ? {} : { topK: defaults.top_k }),
    ...(defaults.stop === undefined ? {} : { stop: defaults.stop }),
    ...(defaults.reasoning_effort === undefined
      ? {}
      : { reasoningEffort: defaults.reasoning_effort }),
    ...(defaults.parallel_tool_calls === undefined
      ? {}
      : { parallelToolCalls: defaults.parallel_tool_calls }),
    ...(defaults.tool_choice === undefined
      ? {}
      : { toolChoice: defaults.tool_choice as ToolChoice }),
    ...(defaults.extra === undefined ? {} : { extra: defaults.extra }),
  };
}

function normalizeDialect(raw: RawEngineProfile["dialect"]): EngineDialect {
  const dialect: EngineDialect = {};
  for (const [key, value] of Object.entries(raw)) {
    if (
      key !== "strict_tool_schemas"
      && key !== "max_tokens_param"
      && key !== "supports_temperature"
      && key !== "system_as_user_message"
      && key !== "additive_reasoning_tokens"
      && key !== "stream"
    ) {
      dialect[key] = value;
    }
  }

  const strictToolSchemas = raw.strict_tool_schemas;
  if (typeof strictToolSchemas === "boolean") {
    dialect.strictToolSchemas = strictToolSchemas;
  }
  const maxTokensParam = raw.max_tokens_param;
  if (
    maxTokensParam === "max_tokens"
    || maxTokensParam === "max_completion_tokens"
  ) {
    dialect.maxTokensParam = maxTokensParam;
  } else if (maxTokensParam !== undefined) {
    throw new Error(
      "dialect.max_tokens_param must be max_tokens or max_completion_tokens",
    );
  }
  const supportsTemperature = raw.supports_temperature;
  if (typeof supportsTemperature === "boolean") {
    dialect.supportsTemperature = supportsTemperature;
  }
  const systemAsUserMessage = raw.system_as_user_message;
  if (typeof systemAsUserMessage === "boolean") {
    dialect.systemAsUserMessage = systemAsUserMessage;
  }
  const additiveReasoningTokens = raw.additive_reasoning_tokens;
  if (typeof additiveReasoningTokens === "boolean") {
    dialect.additiveReasoningTokens = additiveReasoningTokens;
  }
  const stream = raw.stream;
  if (typeof stream === "boolean") {
    dialect.stream = stream;
  }
  return dialect;
}

function normalizeProfile(raw: RawEngineProfile): EngineProfile {
  const endpoint = raw.endpoint
    ?? (raw.adapter === "anthropic" ? "/v1/messages" : "/v1/chat/completions");
  const auth = raw.auth ?? (raw.adapter === "anthropic" ? "x-api-key" : "bearer");

  return {
    id: raw.id,
    ...(raw.label === undefined ? {} : { label: raw.label }),
    provider: raw.provider,
    adapter: raw.adapter,
    model: raw.model,
    baseUrl: raw.base_url,
    endpoint,
    ...(raw.api_key_env === undefined ? {} : { apiKeyEnv: raw.api_key_env }),
    auth,
    ...(raw.auth_header === undefined ? {} : { authHeader: raw.auth_header }),
    ...(raw.auth_prefix === undefined ? {} : { authPrefix: raw.auth_prefix }),
    ...(raw.api_version === undefined ? {} : { apiVersion: raw.api_version }),
    effectiveContextTokens: raw.effective_context_tokens,
    charsPerToken: raw.chars_per_token,
    defaultMaxTokens: raw.default_max_tokens,
    headers: raw.headers,
    defaults: normalizeDefaults(raw.defaults),
    dialect: normalizeDialect(raw.dialect),
    ...(raw.pricing === undefined
      ? {}
      : {
          pricing: {
            inputPerMtok: raw.pricing.input_per_mtok,
            outputPerMtok: raw.pricing.output_per_mtok,
            ...(raw.pricing.cache_read_per_mtok === undefined
              ? {}
              : { cacheReadPerMtok: raw.pricing.cache_read_per_mtok }),
            ...(raw.pricing.cache_write_per_mtok === undefined
              ? {}
              : { cacheWritePerMtok: raw.pricing.cache_write_per_mtok }),
            ...(raw.pricing.source_url === undefined
              ? {}
              : { sourceUrl: raw.pricing.source_url }),
            ...(raw.pricing.retrieved_at === undefined
              ? {}
              : { retrievedAt: raw.pricing.retrieved_at }),
            ...(raw.pricing.valid_until === undefined
              ? {}
              : { validUntil: raw.pricing.valid_until }),
          },
        }),
  };
}

function profileIssue(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "profile"}: ${issue.message}`)
    .join("; ");
}

export async function loadEngineProfile(profilePath: string): Promise<EngineProfile> {
  let text: string;
  try {
    text = await Bun.file(profilePath).text();
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new EngineProfileError(
      profilePath,
      `Could not read engine profile ${profilePath}${detail}`,
    );
  }

  let value: unknown;
  try {
    value = Bun.TOML.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new EngineProfileError(
      profilePath,
      `Could not parse engine profile ${profilePath}${detail}`,
    );
  }

  const parsed = RawEngineProfileSchema.safeParse(value);
  if (!parsed.success) {
    throw new EngineProfileError(
      profilePath,
      `Invalid engine profile ${profilePath}: ${profileIssue(parsed.error)}`,
    );
  }

  try {
    return normalizeProfile(parsed.data);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new EngineProfileError(
      profilePath,
      `Invalid engine profile ${profilePath}: ${detail}`,
    );
  }
}

export async function loadEngineProfiles(
  directory: string,
): Promise<EngineProfile[]> {
  const paths: string[] = [];
  const glob = new Bun.Glob("*.toml");
  for await (const profilePath of glob.scan({
    cwd: directory,
    absolute: true,
    onlyFiles: true,
  })) {
    paths.push(profilePath);
  }
  paths.sort();
  return Promise.all(paths.map(loadEngineProfile));
}

export function engineEnvironmentPrefix(id: string): string {
  return `ENGINE_${id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
}

function resolveConnection(
  profile: EngineProfile,
  env: Record<string, string | undefined>,
): { baseUrl: string; apiKey?: string } {
  const prefix = engineEnvironmentPrefix(profile.id);
  const baseUrl = env[`${prefix}_BASE_URL`] ?? profile.baseUrl;
  if (profile.auth === "none") return { baseUrl };

  const genericKeyEnv = `${prefix}_API_KEY`;
  const apiKey = env[genericKeyEnv]
    ?? (profile.apiKeyEnv === undefined ? undefined : env[profile.apiKeyEnv]);
  if (!apiKey) {
    const names = profile.apiKeyEnv === undefined
      ? genericKeyEnv
      : `${genericKeyEnv} or ${profile.apiKeyEnv}`;
    throw new EngineConfigurationError(
      profile.id,
      `Engine ${profile.id} requires an API key in ${names}`,
    );
  }
  return { baseUrl, apiKey };
}

export function createEngineFromProfile(
  profile: EngineProfile,
  options: EngineFactoryOptions = {},
): Engine {
  const env = options.env ?? process.env;
  const connection = resolveConnection(profile, env);
  const shared = {
    id: profile.id,
    model: profile.model,
    baseUrl: connection.baseUrl,
    endpoint: profile.endpoint,
    apiKey: connection.apiKey,
    auth: profile.auth,
    authHeader: profile.authHeader,
    authPrefix: profile.authPrefix,
    headers: profile.headers,
    defaultMaxTokens: profile.defaultMaxTokens,
    defaultParams: profile.defaults,
    charsPerToken: profile.charsPerToken,
    fetch: options.fetch,
  };

  if (profile.adapter === "anthropic") {
    return new AnthropicMessagesEngine({
      ...shared,
      apiVersion: profile.apiVersion,
    });
  }

  return new OpenAIChatCompletionsEngine({
    ...shared,
    strictToolSchemas: profile.dialect.strictToolSchemas,
    maxTokensParam: profile.dialect.maxTokensParam,
    supportsTemperature: profile.dialect.supportsTemperature,
    systemAsUserMessage: profile.dialect.systemAsUserMessage,
    additiveReasoningTokens: profile.dialect.additiveReasoningTokens,
    stream: profile.dialect.stream,
  });
}

export class EngineRegistry {
  readonly #profiles: Map<string, EngineProfile>;

  constructor(profiles: Iterable<EngineProfile>) {
    this.#profiles = new Map();
    for (const profile of profiles) {
      if (this.#profiles.has(profile.id)) {
        throw new EngineProfileError(
          profile.id,
          `Duplicate engine profile id: ${profile.id}`,
        );
      }
      this.#profiles.set(profile.id, profile);
    }
  }

  static async fromDirectory(directory: string): Promise<EngineRegistry> {
    return new EngineRegistry(await loadEngineProfiles(directory));
  }

  list(): EngineProfile[] {
    return [...this.#profiles.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  getProfile(id: string): EngineProfile {
    const profile = this.#profiles.get(id);
    if (!profile) {
      throw new EngineConfigurationError(id, `Unknown engine profile: ${id}`);
    }
    return profile;
  }

  create(id: string, options: EngineFactoryOptions = {}): Engine {
    return createEngineFromProfile(this.getProfile(id), options);
  }
}
