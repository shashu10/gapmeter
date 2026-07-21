import { describe, expect, test } from "bun:test";

import {
  EngineHttpError,
  EngineResponseError,
  EngineTransportError,
} from "../../src/engines/errors.ts";
import { fetchJson } from "../../src/engines/http.ts";
import type { FetchLike } from "../../src/engines/types.ts";

function options(fetch: FetchLike) {
  return {
    engineId: "retry-test",
    endpoint: "https://provider.test/v1/chat/completions",
    body: { model: "test" },
    headers: new Headers({ "content-type": "application/json" }),
    fetch,
    transportRetry: { maxAttempts: 3, baseDelayMs: 0 },
  };
}

describe("engine HTTP transport retry", () => {
  test("retries transient transport failures and returns the eventual response", async () => {
    let calls = 0;
    const result = await fetchJson(options(async () => {
      calls += 1;
      if (calls < 3) throw new TypeError("socket closed");
      return Response.json({ ok: true });
    }));

    expect(calls).toBe(3);
    expect(result).toEqual({ ok: true });
  });

  test("reports how many transport attempts were exhausted", async () => {
    let calls = 0;
    let thrown: unknown;
    try {
      await fetchJson(options(async () => {
        calls += 1;
        throw new TypeError("socket closed");
      }));
    } catch (error) {
      thrown = error;
    }

    expect(calls).toBe(3);
    expect(thrown).toBeInstanceOf(EngineTransportError);
    expect((thrown as Error).message).toContain("after 3 attempts");
  });

  test("does not retry deterministic HTTP or response errors", async () => {
    let httpCalls = 0;
    await expect(fetchJson(options(async () => {
      httpCalls += 1;
      return new Response("bad key", { status: 401, statusText: "Unauthorized" });
    }))).rejects.toBeInstanceOf(EngineHttpError);
    expect(httpCalls).toBe(1);

    let responseCalls = 0;
    await expect(fetchJson(options(async () => {
      responseCalls += 1;
      return new Response("not JSON", { status: 200 });
    }))).rejects.toBeInstanceOf(EngineResponseError);
    expect(responseCalls).toBe(1);
  });

  test("does not retry after cancellation", async () => {
    const controller = new AbortController();
    let calls = 0;
    const pending = fetchJson({
      ...options(async () => {
        calls += 1;
        throw new TypeError("socket closed");
      }),
      signal: controller.signal,
      transportRetry: { maxAttempts: 3, baseDelayMs: 10_000 },
    });
    controller.abort(new Error("cancelled"));

    await expect(pending).rejects.toThrow("cancelled");
    expect(calls).toBe(1);
  });
});
