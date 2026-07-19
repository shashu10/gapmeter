import {
  EngineHttpError,
  EngineResponseError,
  EngineTransportError,
} from "./errors.ts";
import type { EngineAuth, FetchLike } from "./types.ts";

const MAX_ERROR_BODY_CHARS = 2_048;

export interface AuthOptions {
  type: EngineAuth;
  apiKey?: string;
  header?: string;
  prefix?: string;
}

export function endpointUrl(baseUrl: string, endpoint: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${endpoint.replace(/^\/+/, "")}`;
}

export function publicEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return endpoint.split("?", 1)[0] ?? endpoint;
  }
}

export function redactSecrets(
  value: string,
  secrets: ReadonlyArray<string | undefined>,
): string {
  let redacted = value;
  for (const secret of secrets) {
    if (secret) redacted = redacted.replaceAll(secret, "[REDACTED]");
  }
  return redacted;
}

export function makeHeaders(
  staticHeaders: Record<string, string>,
  auth: AuthOptions,
): Headers {
  const headers = new Headers(staticHeaders);
  headers.set("content-type", "application/json");

  if (auth.type === "none") return headers;

  const apiKey = auth.apiKey;
  if (!apiKey) return headers;

  if (auth.type === "x-api-key") {
    headers.set(auth.header ?? "x-api-key", `${auth.prefix ?? ""}${apiKey}`);
  } else {
    headers.set(
      auth.header ?? "authorization",
      `${auth.prefix ?? "Bearer "}${apiKey}`,
    );
  }

  return headers;
}

export async function fetchJson(options: {
  engineId: string;
  endpoint: string;
  body: unknown;
  headers: Headers;
  fetch: FetchLike;
  signal?: AbortSignal;
  secrets?: ReadonlyArray<string | undefined>;
}): Promise<unknown> {
  const safeEndpoint = publicEndpoint(options.endpoint);
  let response: Response;

  try {
    response = await options.fetch(options.endpoint, {
      method: "POST",
      headers: options.headers,
      body: JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new EngineTransportError(
      options.engineId,
      safeEndpoint,
      redactSecrets(
        `Engine ${options.engineId} could not reach ${safeEndpoint}${detail}`,
        options.secrets ?? [],
      ),
    );
  }

  const responseText = await response.text();
  if (!response.ok) {
    const snippet = redactSecrets(
      responseText.slice(0, MAX_ERROR_BODY_CHARS).trim(),
      options.secrets ?? [],
    );
    throw new EngineHttpError({
      engineId: options.engineId,
      status: response.status,
      statusText: response.statusText,
      endpoint: safeEndpoint,
      responseBody: snippet || undefined,
    });
  }

  try {
    return JSON.parse(responseText) as unknown;
  } catch {
    throw new EngineResponseError(
      options.engineId,
      `Engine ${options.engineId} returned a non-JSON response from ${safeEndpoint}`,
    );
  }
}

export function approximateTokenCount(text: string, charsPerToken: number): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / charsPerToken);
}
