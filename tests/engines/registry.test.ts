import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  EngineRegistry,
  engineEnvironmentPrefix,
} from "../../src/engines/index.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

describe("TOML engine registry", () => {
  test("loads the checked-in profiles", async () => {
    const profileDirectory = fileURLToPath(
      new URL("../../profiles/", import.meta.url),
    );
    const registry = await EngineRegistry.fromDirectory(profileDirectory);

    expect(registry.list().map((profile) => profile.id)).toEqual(expect.arrayContaining([
      "claude-haiku",
      "claude-sonnet",
      "deepseek",
      "glm-5.2",
      "grok-4.5",
      "kimi-k2.7",
      "kimi-k3",
    ]));
    expect(registry.getProfile("claude-haiku")).toMatchObject({
      model: "claude-haiku-4-5-20251001",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      auth: "x-api-key",
      effectiveContextTokens: 200000,
      defaultMaxTokens: 4096,
      pricing: {
        inputPerMtok: 1,
        outputPerMtok: 5,
        cacheReadPerMtok: 0.1,
        cacheWritePerMtok: 1.25,
      },
    });
    expect(registry.getProfile("claude-sonnet")).toMatchObject({
      effectiveContextTokens: 1000000,
      charsPerToken: 2.7,
      defaultMaxTokens: 128000,
      defaults: { extra: { output_config: { effort: "max" } } },
      pricing: {
        inputPerMtok: 2,
        outputPerMtok: 10,
        cacheReadPerMtok: 0.2,
        cacheWritePerMtok: 2.5,
        sourceUrl: "https://platform.claude.com/docs/en/about-claude/pricing",
        retrievedAt: "2026-07-19",
        validUntil: "2026-08-31",
      },
    });
    expect(registry.getProfile("kimi-k3").defaults.reasoningEffort).toBe("max");
    expect(registry.getProfile("kimi-k3")).toMatchObject({
      provider: "moonshot",
      effectiveContextTokens: 1000000,
      defaultMaxTokens: 131072,
      dialect: { maxTokensParam: "max_completion_tokens" },
    });
    expect(registry.getProfile("kimi-k2.7").model).toBe("kimi-k2.7-code");
    expect(registry.getProfile("grok-4.5")).toMatchObject({
      provider: "xai",
      model: "grok-4.5",
      apiKeyEnv: "XAI_API_KEY",
      effectiveContextTokens: 200000,
      defaults: { reasoningEffort: "high" },
      dialect: {
        supportsTemperature: false,
        additiveReasoningTokens: true,
        stream: true,
      },
      pricing: {
        inputPerMtok: 2,
        outputPerMtok: 6,
        cacheReadPerMtok: 0.3,
      },
    });
  });

  test("adding a compatible model is TOML-only", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gapmeter-profiles-"));
    temporaryDirectories.push(directory);
    await Bun.write(join(directory, "local.toml"), `
id = "local-model"
provider = "local"
adapter = "openai"
model = "local/model"
base_url = "http://127.0.0.1:11434/v1"
endpoint = "/chat/completions"
auth = "none"
effective_context_tokens = 16000
default_max_tokens = 1024

[dialect]
strict_tool_schemas = true
`);

    const registry = await EngineRegistry.fromDirectory(directory);
    let requestedUrl = "";
    const engine = registry.create("local-model", {
      env: {},
      fetch: async (url) => {
        requestedUrl = String(url);
        return Response.json({
          choices: [{
            finish_reason: "stop",
            message: { role: "assistant", content: "local response" },
          }],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        });
      },
    });

    expect(engine.id).toBe("local-model");
    expect(engine.model).toBe("local/model");
    expect((await engine.chat({
      system: "",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      params: {},
    })).text).toBe("local response");
    expect(requestedUrl).toBe("http://127.0.0.1:11434/v1/chat/completions");
  });

  test("generic environment variables override profile connection values", async () => {
    const profileDirectory = fileURLToPath(
      new URL("../../profiles/", import.meta.url),
    );
    const registry = await EngineRegistry.fromDirectory(profileDirectory);
    let requestedUrl = "";
    const engine = registry.create("glm-5.2", {
      env: {
        ENGINE_GLM_5_2_API_KEY: "generic-secret",
        ENGINE_GLM_5_2_BASE_URL: "https://override.test/api/v4",
      },
      fetch: async (url, init) => {
        requestedUrl = String(url);
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer generic-secret",
        );
        return Response.json({
          choices: [{
            finish_reason: "stop",
            message: { role: "assistant", content: "ok" },
          }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      },
    });

    await engine.chat({
      system: "",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      params: {},
    });

    expect(requestedUrl).toBe("https://override.test/api/v4/chat/completions");
    expect(engineEnvironmentPrefix("glm-5.2")).toBe("ENGINE_GLM_5_2");
  });
});
