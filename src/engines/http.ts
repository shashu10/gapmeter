import {
  EngineHttpError,
  EngineResponseError,
  EngineTransportError,
} from "./errors.ts";
import type { EngineAuth, FetchLike } from "./types.ts";

const MAX_ERROR_BODY_CHARS = 2_048;
const DEFAULT_TRANSPORT_MAX_ATTEMPTS = 3;
const DEFAULT_TRANSPORT_RETRY_BASE_DELAY_MS = 500;

export interface ServerSentEvent {
  event?: string;
  data: string;
}

export interface JsonPostOptions {
  engineId: string;
  endpoint: string;
  body: unknown;
  headers: Headers;
  fetch: FetchLike;
  signal?: AbortSignal;
  secrets?: ReadonlyArray<string | undefined>;
  transportRetry?: TransportRetryOptions;
  /** Called before retrying a transport error to reset partial stream accumulators. */
  onRetry?: (attempt: number, error: EngineTransportError) => void;
}


export interface TransportRetryOptions {
  /** Total attempts, including the initial request. Defaults to 3. */
  maxAttempts?: number;
  /** Delay before the second attempt; later delays double. Defaults to 500ms. */
  baseDelayMs?: number;
}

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

function transportError(
  options: JsonPostOptions,
  safeEndpoint: string,
  error: unknown,
): EngineTransportError {
  const detail = error instanceof Error ? `: ${error.message}` : "";
  return new EngineTransportError(
    options.engineId,
    safeEndpoint,
    redactSecrets(
      `Engine ${options.engineId} could not reach ${safeEndpoint}${detail}`,
      options.secrets ?? [],
    ),
  );
}

async function postJson(options: JsonPostOptions): Promise<{
  response: Response;
  safeEndpoint: string;
}> {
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
    throw transportError(options, safeEndpoint, error);
  }

  return { response, safeEndpoint };
}

async function readResponseText(
  options: JsonPostOptions,
  response: Response,
  safeEndpoint: string,
): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    throw transportError(options, safeEndpoint, error);
  }
}

async function assertHttpOk(
  options: JsonPostOptions,
  response: Response,
  safeEndpoint: string,
): Promise<void> {
  if (response.ok) return;

  const responseText = await readResponseText(options, response, safeEndpoint);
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

function normalizedRetryOptions(options: TransportRetryOptions | undefined): {
  maxAttempts: number;
  baseDelayMs: number;
} {
  return {
    maxAttempts: Math.max(
      1,
      Math.floor(options?.maxAttempts ?? DEFAULT_TRANSPORT_MAX_ATTEMPTS),
    ),
    baseDelayMs: Math.max(
      0,
      options?.baseDelayMs ?? DEFAULT_TRANSPORT_RETRY_BASE_DELAY_MS,
    ),
  };
}

async function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error("Request aborted");
  if (delayMs === 0) return;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function exhaustedTransportError(
  error: EngineTransportError,
  attempts: number,
): EngineTransportError {
  if (attempts === 1) return error;
  return new EngineTransportError(
    error.engineId,
    error.endpoint,
    `${error.message} (after ${attempts} attempts)`,
  );
}

function parseServerSentEvent(frame: string): ServerSentEvent | undefined {
  let event: string | undefined;
  const data: string[] = [];
  const normalized = frame.replace(/^\uFEFF/, "");

  for (const line of normalized.split(/\r\n|\r|\n/)) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") event = value;
    if (field === "data") data.push(value);
  }

  if (data.length === 0) return undefined;
  return {
    ...(event === undefined ? {} : { event }),
    data: data.join("\n"),
  };
}

function nextEventFrame(buffer: string): {
  frame: string;
  rest: string;
} | undefined {
  const boundary = /(?:\r\n|\r|\n)(?:\r\n|\r|\n)/.exec(buffer);
  if (!boundary || boundary.index === undefined) return undefined;
  return {
    frame: buffer.slice(0, boundary.index),
    rest: buffer.slice(boundary.index + boundary[0].length),
  };
}

export async function fetchJson(options: {
  engineId: string;
  endpoint: string;
  body: unknown;
  headers: Headers;
  fetch: FetchLike;
  signal?: AbortSignal;
  secrets?: ReadonlyArray<string | undefined>;
  transportRetry?: TransportRetryOptions;
}): Promise<unknown> {
  const retry = normalizedRetryOptions(options.transportRetry);

  for (let attempt = 1; attempt <= retry.maxAttempts; attempt += 1) {
    try {
      const { response, safeEndpoint } = await postJson(options);
      await assertHttpOk(options, response, safeEndpoint);
      const responseText = await readResponseText(options, response, safeEndpoint);

      try {
        return JSON.parse(responseText) as unknown;
      } catch {
        throw new EngineResponseError(
          options.engineId,
          `Engine ${options.engineId} returned a non-JSON response from ${safeEndpoint}`,
        );
      }
    } catch (error) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? error;
      }
      const shouldRetry = error instanceof EngineTransportError
        && attempt < retry.maxAttempts;
      if (!shouldRetry) {
        if (error instanceof EngineTransportError) {
          throw exhaustedTransportError(error, attempt);
        }
        throw error;
      }

      const delayMs = retry.baseDelayMs * (2 ** (attempt - 1));
      await waitForRetry(delayMs, options.signal);
    }
  }

  throw new Error("Unreachable transport retry state");
}

/**
 * POST JSON and decode a server-sent event response incrementally. Reading the
 * body as it arrives prevents long model requests from looking like idle HTTP
 * connections to an intermediary. Network failures after response headers are
 * normalized to the same transport error used by `fetchJson`.
 */
async function* fetchServerSentEventsOnce(
  options: JsonPostOptions,
): AsyncGenerator<ServerSentEvent> {
  const { response, safeEndpoint } = await postJson(options);
  await assertHttpOk(options, response, safeEndpoint);

  // Some Anthropic-compatible endpoints ignore `stream: true` and return the
  // ordinary JSON envelope. Surface that as one internal response event so the
  // adapter can retain compatibility without buffering a real SSE response.
  const contentType = response.headers.get("content-type")?.toLowerCase();
  if (contentType?.includes("application/json")) {
    yield {
      event: "response",
      data: await readResponseText(options, response, safeEndpoint),
    };
    return;
  }

  if (!response.body) {
    throw new EngineResponseError(
      options.engineId,
      `Engine ${options.engineId} returned an empty event stream from ${safeEndpoint}`,
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;

  try {
    while (true) {
      let result: { done: boolean; value?: Uint8Array };
      try {
        result = await reader.read();
      } catch (error) {
        throw transportError(options, safeEndpoint, error);
      }

      if (result.done) {
        completed = true;
        break;
      }
      if (result.value) buffer += decoder.decode(result.value, { stream: true });

      while (true) {
        const next = nextEventFrame(buffer);
        if (!next) break;
        buffer = next.rest;
        const event = parseServerSentEvent(next.frame);
        if (event) yield event;
      }
    }

    buffer += decoder.decode();
    if (buffer.trim() !== "") {
      const event = parseServerSentEvent(buffer);
      if (event) yield event;
    }
  } finally {
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // Preserve the protocol/transport error that caused early termination.
      }
    }
    reader.releaseLock();
  }
}

export async function* fetchServerSentEvents(
  options: JsonPostOptions,
): AsyncGenerator<ServerSentEvent> {
  const retry = normalizedRetryOptions(options.transportRetry);

  for (let attempt = 1; attempt <= retry.maxAttempts; attempt += 1) {
    let emitted = false;
    try {
      for await (const event of fetchServerSentEventsOnce(options)) {
        emitted = true;
        yield event;
      }
      return;
    } catch (error) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? error;
      }
      const canReset = options.onRetry !== undefined || !emitted;
      const shouldRetry = error instanceof EngineTransportError
        && canReset
        && attempt < retry.maxAttempts;
      if (!shouldRetry) {
        if (error instanceof EngineTransportError && canReset) {
          throw exhaustedTransportError(error, attempt);
        }
        throw error;
      }

      options.onRetry?.(attempt, error);
      const backoff = retry.baseDelayMs * (2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * Math.min(backoff, 200));
      const delayMs = backoff + jitter;
      await waitForRetry(delayMs, options.signal);
    }
  }

  throw new Error("Unreachable event-stream retry state");
}

export function approximateTokenCount(text: string, charsPerToken: number): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / charsPerToken);
}
