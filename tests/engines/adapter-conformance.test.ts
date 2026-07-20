import { describe, expect, test } from "bun:test";

import {
  AnthropicMessagesEngine,
  OpenAIChatCompletionsEngine,
  type ChatResponse,
} from "../../src/engines/index.ts";

function observable(response: ChatResponse): Omit<ChatResponse, "raw"> {
  const { raw: _raw, ...rest } = response;
  if (rest.assistantMessage === undefined) return rest;
  const { providerData: _providerData, ...assistantMessage } = rest.assistantMessage;
  return { ...rest, assistantMessage };
}

describe("engine adapter conformance", () => {
  test("identical provider outcomes produce identical harness-visible results", async () => {
    const anthropic = new AnthropicMessagesEngine({
      id: "anthropic-conformance",
      model: "model-a",
      baseUrl: "https://anthropic.test",
      apiKey: "secret-a",
      stream: false,
      fetch: async () => Response.json({
        content: [
          { type: "text", text: "Inspecting." },
          {
            type: "tool_use",
            id: "call-1",
            name: "read_file",
            input: { path: "README.md" },
          },
        ],
        stop_reason: "tool_use",
        usage: {
          input_tokens: 40,
          output_tokens: 10,
          cache_read_input_tokens: 4,
        },
      }),
    });
    const openai = new OpenAIChatCompletionsEngine({
      id: "openai-conformance",
      model: "model-b",
      baseUrl: "https://openai.test/v1",
      apiKey: "secret-b",
      fetch: async () => Response.json({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "Inspecting.",
            tool_calls: [{
              id: "call-1",
              type: "function",
              function: {
                name: "read_file",
                arguments: "{\"path\":\"README.md\"}",
              },
            }],
          },
        }],
        usage: {
          prompt_tokens: 44,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 4 },
        },
      }),
    });
    const request = {
      system: "Use tools.",
      messages: [{ role: "user" as const, content: "Inspect the readme" }],
      tools: [{
        name: "read_file",
        inputSchema: {
          type: "object" as const,
          properties: { path: { type: "string" as const } },
          required: ["path"],
        },
      }],
      params: {},
    };

    const [anthropicResult, openAIResult] = await Promise.all([
      anthropic.chat(request),
      openai.chat(request),
    ]);

    expect(observable(anthropicResult)).toEqual(observable(openAIResult));
  });

  test("terminal text responses normalize stop reasons", async () => {
    const anthropic = new AnthropicMessagesEngine({
      id: "anthropic-stop",
      model: "model-a",
      baseUrl: "https://anthropic.test",
      apiKey: "secret-a",
      stream: false,
      fetch: async () => Response.json({
        content: [{ type: "text", text: "Done" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 2, output_tokens: 1 },
      }),
    });
    const openai = new OpenAIChatCompletionsEngine({
      id: "openai-stop",
      model: "model-b",
      baseUrl: "https://openai.test/v1",
      apiKey: "secret-b",
      fetch: async () => Response.json({
        choices: [{
          finish_reason: "stop",
          message: { role: "assistant", content: "Done" },
        }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      }),
    });
    const request = {
      system: "",
      messages: [{ role: "user" as const, content: "finish" }],
      tools: [],
      params: {},
    };

    expect(observable(await anthropic.chat(request))).toEqual(
      observable(await openai.chat(request)),
    );
  });
});
