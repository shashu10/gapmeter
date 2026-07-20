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
});
