import { describe, expect, test } from "bun:test";

import {
  AnthropicMessagesEngine,
  EngineHttpError,
  EngineResponseError,
  type FetchLike,
  type JsonValue,
} from "../../src/engines/index.ts";

const request = {
  system: "Be precise.",
  messages: [
    { role: "user" as const, content: "Read a file" },
    {
      role: "assistant" as const,
      content: [{
        type: "tool_call" as const,
        callId: "prior-call",
        name: "read_file",
        argsJson: "{\"path\":\"old.txt\"}",
      }],
    },
    {
      role: "user" as const,
      content: [{
        type: "tool_result" as const,
        callId: "prior-call",
        content: "old contents",
      }],
    },
  ],
  tools: [{
    name: "read_file",
    description: "Read one file",
    inputSchema: {
      type: "object" as const,
      properties: { path: { type: "string" as const } },
      required: ["path"],
      additionalProperties: false,
    },
  }],
  params: {
    maxTokens: 700,
    temperature: 0.2,
    stop: ["DONE"],
    toolChoice: { name: "read_file" },
  },
};

function sseResponse(events: Array<{ event: string; data: unknown }>): Response {
  const payload = events
    .map(({ event, data }) => `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`)
    .join("");
  const encoded = new TextEncoder().encode(payload);

  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      // Small chunks exercise UTF-8 and SSE boundaries independently from the
      // logical event boundaries used by the fixture.
      for (let offset = 0; offset < encoded.length; offset += 17) {
        controller.enqueue(encoded.slice(offset, offset + 17));
      }
      controller.close();
    },
  }), {
    headers: { "content-type": "text/event-stream" },
  });
}

function textStreamResponse(text: string): Response {
  return sseResponse([
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: "msg_text",
          type: "message",
          role: "assistant",
          model: "claude-test-model",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 4, output_tokens: 1 },
        },
      },
    },
    {
      event: "content_block_start",
      data: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
    },
    {
      event: "content_block_delta",
      data: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      },
    },
    {
      event: "content_block_stop",
      data: { type: "content_block_stop", index: 0 },
    },
    {
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 3 },
      },
    },
    { event: "message_stop", data: { type: "message_stop" } },
  ]);
}

describe("Anthropic Messages adapter", () => {
  test("serializes a non-streaming tool request and normalizes the response", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const rawResponseContent: JsonValue[] = [
      { type: "text", text: "Checking." },
      {
        type: "tool_use",
        id: "call-1",
        name: "read_file",
        input: { path: "notes.txt" },
      },
    ];
    const rawResponse = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: rawResponseContent,
      stop_reason: "tool_use",
      usage: {
        input_tokens: 21,
        output_tokens: 9,
        cache_read_input_tokens: 6,
        cache_creation_input_tokens: 2,
      },
    };
    const fetch: FetchLike = async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return Response.json(rawResponse);
    };
    const controller = new AbortController();
    const engine = new AnthropicMessagesEngine({
      id: "claude-test",
      model: "claude-test-model",
      baseUrl: "https://anthropic.test/root/",
      endpoint: "/v1/messages",
      apiKey: "anthropic-secret",
      fetch,
      stream: false,
    });

    const response = await engine.chat(request, controller.signal);

    expect(capturedUrl).toBe("https://anthropic.test/root/v1/messages");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.signal).toBe(controller.signal);
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("x-api-key")).toBe("anthropic-secret");
    expect(headers.get("anthropic-version")).toBe("2023-06-01");

    const body = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
    expect(body.model).toBe("claude-test-model");
    expect(body.max_tokens).toBe(700);
    expect(body.temperature).toBe(0.2);
    expect(body.stop_sequences).toEqual(["DONE"]);
    expect(body.tool_choice).toEqual({ type: "tool", name: "read_file" });
    expect(body.messages).toEqual([
      { role: "user", content: "Read a file" },
      {
        role: "assistant",
        content: [{
          type: "tool_use",
          id: "prior-call",
          name: "read_file",
          input: { path: "old.txt" },
        }],
      },
      {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "prior-call",
          content: "old contents",
        }],
      },
    ]);

    expect(response).toEqual({
      text: "Checking.",
      toolCalls: [{
        callId: "call-1",
        name: "read_file",
        argsJson: "{\"path\":\"notes.txt\"}",
      }],
      usage: {
        inputTokens: 21,
        outputTokens: 9,
        cacheReadTokens: 6,
        cacheWriteTokens: 2,
      },
      stopReason: "tool_calls",
      raw: rawResponse,
      assistantMessage: {
        role: "assistant",
        content: [
          { type: "text", text: "Checking." },
          {
            type: "tool_call",
            callId: "call-1",
            name: "read_file",
            argsJson: "{\"path\":\"notes.txt\"}",
          },
        ],
        providerData: { anthropic: { content: rawResponse.content } },
      },
    });
  });

  test("keeps an empty-tools request tool-free when extra fields try to inject tools", async () => {
    let capturedBody: Record<string, unknown> = {};
    const engine = new AnthropicMessagesEngine({
      id: "anthropic-no-tools",
      model: "anthropic-no-tools-model",
      baseUrl: "https://anthropic.test",
      apiKey: "secret",
      stream: false,
      defaultParams: {
        extra: {
          tools: [{ name: "injected", input_schema: { type: "object" } }],
          tool_choice: { type: "any" },
          metadata: { source: "preserved" },
        },
      },
      fetch: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          content: [{ type: "text", text: "No tools used." }],
          stop_reason: "end_turn",
          usage: { input_tokens: 2, output_tokens: 3 },
        });
      },
    });

    await engine.chat({
      system: "Finish without tools.",
      messages: [{ role: "user", content: "Summarize." }],
      tools: [],
      params: {
        toolChoice: "none",
        extra: { tool_choice: { type: "tool", name: "also-injected" } },
      },
    });

    expect("tools" in capturedBody).toBe(false);
    expect("tool_choice" in capturedBody).toBe(false);
    expect(capturedBody.metadata).toEqual({ source: "preserved" });
  });

  test("rejects malformed successful responses with a protocol error", async () => {
    const engine = new AnthropicMessagesEngine({
      id: "bad-anthropic",
      model: "bad-model",
      baseUrl: "https://anthropic.test",
      apiKey: "secret",
      stream: false,
      fetch: async () => Response.json({ content: [], stop_reason: "end_turn" }),
    });

    await expect(engine.chat({ ...request, messages: [] })).rejects.toBeInstanceOf(
      EngineResponseError,
    );
  });

  test("reports HTTP status and redacts the API key", async () => {
    const secret = "secret-never-print";
    const engine = new AnthropicMessagesEngine({
      id: "http-anthropic",
      model: "bad-model",
      baseUrl: "https://anthropic.test",
      apiKey: secret,
      fetch: async () => new Response(
        `upstream rejected ${secret}`,
        { status: 401, statusText: "Unauthorized" },
      ),
    });

    let thrown: unknown;
    try {
      await engine.chat({ ...request, messages: [] });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(EngineHttpError);
    expect(String(thrown)).toContain("HTTP 401 Unauthorized");
    expect(String(thrown)).not.toContain(secret);
  });

  test("round-trips signed thinking blocks on tool continuations", async () => {
    const requestBodies: Record<string, unknown>[] = [];
    const rawContent: JsonValue[] = [
      {
        type: "thinking",
        thinking: "I should inspect the file.",
        signature: "signed-thinking-block",
      },
      {
        type: "tool_use",
        id: "thinking-call",
        name: "read_file",
        input: { path: "README.md" },
      },
    ];
    let call = 0;
    const engine = new AnthropicMessagesEngine({
      id: "anthropic-thinking",
      model: "thinking-model",
      baseUrl: "https://anthropic.test",
      apiKey: "secret",
      stream: false,
      fetch: async (_url, init) => {
        requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        call += 1;
        return Response.json(call === 1
          ? {
              content: rawContent,
              stop_reason: "tool_use",
              usage: { input_tokens: 10, output_tokens: 5 },
            }
          : {
              content: [{ type: "text", text: "Done" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 15, output_tokens: 1 },
            });
      },
    });

    const first = await engine.chat({
      system: "Use tools.",
      messages: [{ role: "user", content: "Inspect the readme" }],
      tools: request.tools,
      params: {},
    });
    expect(first.assistantMessage?.providerData).toEqual({
      anthropic: { content: rawContent },
    });

    await engine.chat({
      system: "Use tools.",
      messages: [
        { role: "user", content: "Inspect the readme" },
        first.assistantMessage!,
        {
          role: "user",
          content: [{
            type: "tool_result",
            callId: "thinking-call",
            content: "contents",
          }],
        },
      ],
      tools: request.tools,
      params: {},
    });

    const secondMessages = requestBodies[1]?.messages as Array<Record<string, unknown>>;
    expect(secondMessages[1]?.content).toEqual(rawContent);
    expect(requestBodies[1]?.stream).toBe(false);
  });

  test("sanitizes empty provider continuation blocks for a bounded retry", async () => {
    let requestBody: Record<string, unknown> = {};
    const engine = new AnthropicMessagesEngine({
      id: "anthropic-empty-retry",
      model: "thinking-model",
      baseUrl: "https://anthropic.test",
      apiKey: "secret",
      stream: false,
      fetch: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          content: [{ type: "text", text: "Recovered" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 5, output_tokens: 1 },
        });
      },
    });

    await engine.chat({
      system: "Finish.",
      messages: [
        { role: "user", content: "Complete the task." },
        {
          role: "assistant",
          content: [{ type: "text", text: "" }],
          providerData: {
            anthropic: {
              content: [
                { type: "thinking", thinking: "", signature: "signed-empty" },
                { type: "text", text: "" },
              ],
            },
          },
        },
        { role: "user", content: "Return a non-empty summary." },
      ],
      tools: [],
      params: {},
    });

    const messages = requestBody.messages as Array<Record<string, unknown>>;
    expect(messages[1]?.content).toEqual([
      { type: "text", text: "[The previous assistant response contained no text.]" },
    ]);
  });

  test("streams and accumulates signed thinking, text, tool input, and usage", async () => {
    const requestBodies: Record<string, unknown>[] = [];
    let call = 0;
    const streamEvents: Array<{ event: string; data: unknown }> = [
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            id: "msg_stream",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: 21,
              output_tokens: 1,
              cache_read_input_tokens: 6,
              cache_creation_input_tokens: 2,
            },
          },
        },
      },
      { event: "ping", data: { type: "ping" } },
      {
        event: "future_event",
        data: { type: "future_event", ignored: true },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Inspect ✓ carefully." },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "signed-stream-block" },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 0 },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Checking." },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 1 },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 2,
          content_block: {
            type: "tool_use",
            id: "stream-call",
            name: "read_file",
            input: {},
          },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: "{\"path\":" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: "\"notes.txt\"}" },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 2 },
      },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { output_tokens: 19 },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ];
    const engine = new AnthropicMessagesEngine({
      id: "anthropic-streaming",
      model: "claude-sonnet-5",
      baseUrl: "https://anthropic.test",
      apiKey: "secret",
      fetch: async (_url, init) => {
        requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        call += 1;
        return call === 1 ? sseResponse(streamEvents) : textStreamResponse("Done");
      },
    });

    const first = await engine.chat({
      system: "Use tools.",
      messages: [{ role: "user", content: "Inspect notes.txt" }],
      tools: request.tools,
      params: { maxTokens: 128_000 },
    });

    const accumulatedContent: JsonValue[] = [
      {
        type: "thinking",
        thinking: "Inspect ✓ carefully.",
        signature: "signed-stream-block",
      },
      { type: "text", text: "Checking." },
      {
        type: "tool_use",
        id: "stream-call",
        name: "read_file",
        input: { path: "notes.txt" },
      },
    ];
    expect(requestBodies[0]?.stream).toBe(true);
    expect(requestBodies[0]?.max_tokens).toBe(128_000);
    expect(first.text).toBe("Checking.");
    expect(first.toolCalls).toEqual([{
      callId: "stream-call",
      name: "read_file",
      argsJson: "{\"path\":\"notes.txt\"}",
    }]);
    expect(first.usage).toEqual({
      inputTokens: 21,
      outputTokens: 19,
      cacheReadTokens: 6,
      cacheWriteTokens: 2,
    });
    expect(first.stopReason).toBe("tool_calls");
    expect(first.assistantMessage?.providerData).toEqual({
      anthropic: { content: accumulatedContent },
    });

    await engine.chat({
      system: "Use tools.",
      messages: [
        { role: "user", content: "Inspect notes.txt" },
        first.assistantMessage!,
        {
          role: "user",
          content: [{
            type: "tool_result",
            callId: "stream-call",
            content: "contents",
          }],
        },
      ],
      tools: request.tools,
      params: {},
    });

    const continuationMessages = requestBodies[1]?.messages as Array<Record<string, unknown>>;
    expect(continuationMessages[1]?.content).toEqual(accumulatedContent);
  });

  test("reports and redacts errors delivered inside a successful stream", async () => {
    const secret = "stream-secret-never-print";
    const engine = new AnthropicMessagesEngine({
      id: "anthropic-stream-error",
      model: "claude-sonnet-5",
      baseUrl: "https://anthropic.test",
      apiKey: secret,
      fetch: async () => sseResponse([{
        event: "error",
        data: {
          type: "error",
          error: {
            type: "overloaded_error",
            message: `Overloaded ${secret}`,
          },
        },
      }]),
    });

    let thrown: unknown;
    try {
      await engine.chat({ ...request, messages: [] });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(EngineResponseError);
    expect(String(thrown)).toContain("overloaded_error");
    expect(String(thrown)).not.toContain(secret);
  });

  test("rejects a stream that closes before message_stop", async () => {
    const engine = new AnthropicMessagesEngine({
      id: "anthropic-truncated-stream",
      model: "claude-sonnet-5",
      baseUrl: "https://anthropic.test",
      apiKey: "secret",
      fetch: async () => sseResponse([
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: {
              id: "msg_partial",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-5",
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 2, output_tokens: 1 },
            },
          },
        },
      ]),
    });

    await expect(engine.chat({ ...request, messages: [] })).rejects.toThrow(
      "stream ended before message_stop",
    );
  });

  test("rejects malformed JSON event data", async () => {
    const engine = new AnthropicMessagesEngine({
      id: "anthropic-malformed-stream",
      model: "claude-sonnet-5",
      baseUrl: "https://anthropic.test",
      apiKey: "secret",
      fetch: async () => new Response(
        "event: message_start\ndata: {not-json}\n\n",
        { headers: { "content-type": "text/event-stream" } },
      ),
    });

    await expect(engine.chat({ ...request, messages: [] })).rejects.toThrow(
      "event data was not JSON",
    );
  });

  test("accepts a JSON envelope when a compatible endpoint ignores streaming", async () => {
    let requestBody: Record<string, unknown> = {};
    const engine = new AnthropicMessagesEngine({
      id: "anthropic-json-fallback",
      model: "compatible-model",
      baseUrl: "https://anthropic-compatible.test",
      apiKey: "secret",
      fetch: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          id: "msg_json_fallback",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "Fallback complete." }],
          stop_reason: "end_turn",
          usage: { input_tokens: 3, output_tokens: 2 },
        });
      },
    });

    const response = await engine.chat({ ...request, messages: [] });

    expect(requestBody.stream).toBe(true);
    expect(response.text).toBe("Fallback complete.");
    expect(response.stopReason).toBe("stop");
  });

  test("reconnects cleanly after mid-stream transport drop without duplicating content", async () => {
    let attempts = 0;
    const engine = new AnthropicMessagesEngine({
      id: "anthropic-stream-retry",
      model: "claude-sonnet-5",
      baseUrl: "https://anthropic.test/v1/",
      apiKey: "secret",
      stream: true,
      fetch: async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                const chunk1 = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })}\n\n`;
                const chunk2 = `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`;
                const chunk3 = `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial " } })}\n\n`;
                controller.enqueue(new TextEncoder().encode(chunk1 + chunk2 + chunk3));
                controller.error(new TypeError("The socket connection was closed unexpectedly"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }

        const events = [
          { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Complete answer" } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
          { type: "message_stop" },
        ];
        const payload = events
          .map((item) => `event: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`)
          .join("");
        return new Response(payload, { headers: { "content-type": "text/event-stream" } });
      },
    });

    const response = await engine.chat({
      system: "Be helpful",
      messages: [{ role: "user", content: "Hello" }],
      tools: [],
      params: {},
    });

    expect(attempts).toBe(2);
    expect(response.text).toBe("Complete answer");
  });
});
