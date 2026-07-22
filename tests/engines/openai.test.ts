import { describe, expect, test } from "bun:test";

import {
  EngineResponseError,
  OpenAIChatCompletionsEngine,
  type FetchLike,
} from "../../src/engines/index.ts";

function openAISseResponse(data: unknown[]): Response {
  const payload = data
    .map((item) => `data: ${item === "[DONE]" ? item : JSON.stringify(item)}\n\n`)
    .join("");
  const encoded = new TextEncoder().encode(payload);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < encoded.length; offset += 13) {
        controller.enqueue(encoded.slice(offset, offset + 13));
      }
      controller.close();
    },
  }), {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("OpenAI Chat Completions adapter", () => {
  test("serializes tools without streaming and preserves provider arg strings", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const rawResponse = {
      id: "chatcmpl_1",
      choices: [{
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: "I will inspect it.",
          tool_calls: [{
            id: "call-2",
            type: "function",
            function: { name: "read_file", arguments: "{not-valid-yet" },
          }],
        },
      }],
      usage: {
        prompt_tokens: 31,
        completion_tokens: 12,
        prompt_tokens_details: { cached_tokens: 8 },
        completion_tokens_details: { reasoning_tokens: 5 },
      },
    };
    const fetch: FetchLike = async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return Response.json(rawResponse);
    };
    const engine = new OpenAIChatCompletionsEngine({
      id: "openai-test",
      model: "compat-model",
      baseUrl: "https://openai.test/v1/",
      endpoint: "/chat/completions",
      apiKey: "openai-secret",
      strictToolSchemas: true,
      maxTokensParam: "max_completion_tokens",
      fetch,
    });

    const response = await engine.chat({
      system: "Be precise.",
      messages: [
        { role: "user", content: "Read it" },
        {
          role: "assistant",
          content: [{
            type: "tool_call",
            callId: "prior",
            name: "read_file",
            argsJson: "{\"path\":\"old.txt\"}",
          }],
        },
        {
          role: "user",
          content: [{
            type: "tool_result",
            callId: "prior",
            content: "old contents",
          }],
        },
      ],
      tools: [{
        name: "read_file",
        description: "Read one file",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      }],
      params: {
        maxTokens: 900,
        temperature: 0.3,
        parallelToolCalls: false,
        toolChoice: "required",
      },
    });

    expect(capturedUrl).toBe("https://openai.test/v1/chat/completions");
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("authorization")).toBe("Bearer openai-secret");
    const body = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
    expect(body.stream).toBe(false);
    expect(body.max_completion_tokens).toBe(900);
    expect(body.parallel_tool_calls).toBe(false);
    expect(body.tool_choice).toBe("required");
    expect(body.messages).toEqual([
      { role: "system", content: "Be precise." },
      { role: "user", content: "Read it" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: "prior",
          type: "function",
          function: { name: "read_file", arguments: "{\"path\":\"old.txt\"}" },
        }],
      },
      { role: "tool", tool_call_id: "prior", content: "old contents" },
    ]);
    expect(body.tools).toEqual([{
      type: "function",
      function: {
        name: "read_file",
        description: "Read one file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
        strict: true,
      },
    }]);

    expect(response.toolCalls?.[0]?.argsJson).toBe("{not-valid-yet");
    expect(response.usage).toEqual({
      inputTokens: 23,
      outputTokens: 12,
      cacheReadTokens: 8,
      reasoningTokens: 5,
    });
    expect(response.stopReason).toBe("tool_calls");
    expect(response.raw).toEqual(rawResponse);
  });

  test("keeps an empty-tools request tool-free when extra fields try to inject tool controls", async () => {
    let capturedBody: Record<string, unknown> = {};
    const engine = new OpenAIChatCompletionsEngine({
      id: "openai-no-tools",
      model: "openai-no-tools-model",
      baseUrl: "https://openai.test/v1",
      apiKey: "secret",
      defaultParams: {
        extra: {
          tools: [{ type: "function", function: { name: "injected" } }],
          tool_choice: "required",
          parallel_tool_calls: true,
          user: "preserved",
        },
      },
      fetch: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          choices: [{
            finish_reason: "stop",
            message: { role: "assistant", content: "No tools used." },
          }],
          usage: { prompt_tokens: 2, completion_tokens: 3 },
        });
      },
    });

    await engine.chat({
      system: "Finish without tools.",
      messages: [{ role: "user", content: "Summarize." }],
      tools: [],
      params: {
        toolChoice: "none",
        parallelToolCalls: false,
        extra: {
          tool_choice: "required",
          parallel_tool_calls: true,
        },
      },
    });

    expect("tools" in capturedBody).toBe(false);
    expect("tool_choice" in capturedBody).toBe(false);
    expect("parallel_tool_calls" in capturedBody).toBe(false);
    expect(capturedBody.user).toBe("preserved");
  });

  test("validates the Chat Completions response envelope", async () => {
    const engine = new OpenAIChatCompletionsEngine({
      id: "bad-openai",
      model: "bad-model",
      baseUrl: "https://openai.test/v1",
      apiKey: "secret",
      fetch: async () => Response.json({ choices: [] }),
    });

    await expect(engine.chat({
      system: "",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      params: {},
    })).rejects.toBeInstanceOf(EngineResponseError);
  });

  test("honors profiles that disable temperature", async () => {
    let capturedBody: Record<string, unknown> = {};
    const engine = new OpenAIChatCompletionsEngine({
      id: "reasoning-openai",
      model: "reasoning-model",
      baseUrl: "https://openai.test/v1",
      apiKey: "secret",
      supportsTemperature: false,
      fetch: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          choices: [{
            finish_reason: "length",
            message: { role: "assistant", content: "partial" },
          }],
          usage: { prompt_tokens: 1, completion_tokens: 2 },
        });
      },
    });

    const response = await engine.chat({
      system: "",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      params: { temperature: 0.7 },
    });

    expect("temperature" in capturedBody).toBe(false);
    expect(response.stopReason).toBe("max_tokens");
  });

  test("adds separately reported reasoning tokens for providers that bill them outside completion", async () => {
    const engine = new OpenAIChatCompletionsEngine({
      id: "additive-reasoning-openai",
      model: "reasoning-model",
      baseUrl: "https://reasoning.test/v1",
      apiKey: "secret",
      additiveReasoningTokens: true,
      fetch: async () => Response.json({
        choices: [{
          finish_reason: "stop",
          message: { role: "assistant", content: "303" },
        }],
        usage: {
          prompt_tokens: 32,
          completion_tokens: 9,
          completion_tokens_details: { reasoning_tokens: 94 },
        },
      }),
    });

    const response = await engine.chat({
      system: "",
      messages: [{ role: "user", content: "What is 101*3?" }],
      tools: [],
      params: {},
    });

    expect(response.usage).toEqual({
      inputTokens: 32,
      outputTokens: 103,
      reasoningTokens: 94,
    });
  });

  test("round-trips Kimi reasoning_content through the assistant continuation", async () => {
    const requestBodies: Record<string, unknown>[] = [];
    let call = 0;
    const engine = new OpenAIChatCompletionsEngine({
      id: "kimi-k3-test",
      model: "kimi-k3",
      baseUrl: "https://api.moonshot.test/v1",
      apiKey: "secret",
      fetch: async (_url, init) => {
        requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        call += 1;
        if (call === 1) {
          return Response.json({
            choices: [{
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                reasoning_content: "I need to inspect the file first.",
                provider_extension: { continuation_id: "continue-k3" },
                tool_calls: [{
                  id: "call-k3",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: "{\"path\":\"README.md\"}",
                  },
                }],
              },
            }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          });
        }
        return Response.json({
          choices: [{
            finish_reason: "stop",
            message: { role: "assistant", content: "Done" },
          }],
          usage: { prompt_tokens: 15, completion_tokens: 1 },
        });
      },
    });
    const tools = [{
      name: "read_file",
      inputSchema: {
        type: "object" as const,
        properties: { path: { type: "string" as const } },
      },
    }];

    const first = await engine.chat({
      system: "Use tools.",
      messages: [{ role: "user", content: "Inspect the readme" }],
      tools,
      params: { reasoningEffort: "max" },
    });
    expect(first.assistantMessage).toEqual({
      role: "assistant",
      content: [{
        type: "tool_call",
        callId: "call-k3",
        name: "read_file",
        argsJson: "{\"path\":\"README.md\"}",
      }],
      providerData: {
        openai: {
          reasoning_content: "I need to inspect the file first.",
          provider_extension: { continuation_id: "continue-k3" },
        },
      },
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
            callId: "call-k3",
            content: "contents",
          }],
        },
      ],
      tools,
      params: { reasoningEffort: "max" },
    });

    const secondMessages = requestBodies[1]?.messages as Array<Record<string, unknown>>;
    expect(secondMessages[2]).toEqual({
      role: "assistant",
      content: null,
      reasoning_content: "I need to inspect the file first.",
      provider_extension: { continuation_id: "continue-k3" },
      tool_calls: [{
        id: "call-k3",
        type: "function",
        function: {
          name: "read_file",
          arguments: "{\"path\":\"README.md\"}",
        },
      }],
    });
  });

  test("accumulates streamed reasoning, tool arguments, and final usage", async () => {
    let capturedBody: Record<string, unknown> = {};
    const engine = new OpenAIChatCompletionsEngine({
      id: "streaming-openai",
      model: "reasoning-model",
      baseUrl: "https://streaming.test/v1",
      apiKey: "secret",
      stream: true,
      additiveReasoningTokens: true,
      fetch: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return openAISseResponse([
          {
            choices: [{
              index: 0,
              finish_reason: null,
              delta: { role: "assistant", reasoning_content: "Inspect first. " },
            }],
          },
          {
            choices: [{
              index: 0,
              finish_reason: null,
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "call-stream",
                  type: "function",
                  function: { name: "read_file", arguments: "{\"path\":" },
                }],
              },
            }],
          },
          {
            choices: [{
              index: 0,
              finish_reason: "tool_calls",
              delta: {
                reasoning_content: "Then respond.",
                tool_calls: [{
                  index: 0,
                  function: { arguments: "\"README.md\"}" },
                }],
              },
            }],
          },
          {
            choices: [],
            usage: {
              prompt_tokens: 20,
              completion_tokens: 6,
              prompt_tokens_details: { cached_tokens: 2 },
              completion_tokens_details: { reasoning_tokens: 4 },
            },
          },
          "[DONE]",
        ]);
      },
    });

    const response = await engine.chat({
      system: "Use tools.",
      messages: [{ role: "user", content: "Inspect the readme" }],
      tools: [{
        name: "read_file",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      }],
      params: {},
    });

    expect(capturedBody.stream).toBe(true);
    expect(capturedBody.stream_options).toEqual({ include_usage: true });
    expect(response).toMatchObject({
      stopReason: "tool_calls",
      toolCalls: [{
        callId: "call-stream",
        name: "read_file",
        argsJson: "{\"path\":\"README.md\"}",
      }],
      usage: {
        inputTokens: 18,
        outputTokens: 10,
        cacheReadTokens: 2,
        reasoningTokens: 4,
      },
      assistantMessage: {
        role: "assistant",
        content: [{
          type: "tool_call",
          callId: "call-stream",
          name: "read_file",
          argsJson: "{\"path\":\"README.md\"}",
        }],
        providerData: {
          openai: { reasoning_content: "Inspect first. Then respond." },
        },
      },
    });
    expect(Array.isArray(response.raw)).toBe(true);
  });

  test("reconnects cleanly after mid-stream transport drop without duplicating chunks", async () => {
    let attempts = 0;
    const engine = new OpenAIChatCompletionsEngine({
      id: "openai-stream-retry",
      model: "grok-4.5",
      baseUrl: "https://openai.test/v1/",
      apiKey: "secret",
      stream: true,
      fetch: async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                const text = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Partial text " } }] })}\n\n`;
                controller.enqueue(new TextEncoder().encode(text));
                controller.error(new TypeError("The socket connection was closed unexpectedly"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return openAISseResponse([
          { choices: [{ index: 0, finish_reason: null, delta: { content: "Complete response" } }] },
          { choices: [{ index: 0, finish_reason: "stop", delta: {} }] },
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
          "[DONE]",
        ]);
      },
    });

    const response = await engine.chat({
      system: "System prompt",
      messages: [{ role: "user", content: "Hello" }],
      tools: [],
      params: {},
    });

    expect(attempts).toBe(2);
    expect(response.text).toBe("Complete response");
  });
});
