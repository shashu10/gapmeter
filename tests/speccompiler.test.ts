import { describe, expect, test } from "bun:test";
import {
  compileAllInstructionFiles,
  compileSystemPrompt,
  parseCanonicalSpec,
} from "../src/speccompiler/index.ts";

const source = `
version: "2026-07-19"
mission: Measure harness policy deltas without competing on UI polish.
constraints:
  - Keep every run replayable.
  - Never mutate published traces.
tools_guidance:
  - Prefer narrow workspace tools.
style:
  - Report neutral comparisons.
project_facts:
  - Gapmeter uses Bun and strict TypeScript.
definitions_of_done:
  - Tests and typechecking pass.
`;

describe("spec compiler", () => {
  test("compiles one canonical spec into deterministic instruction files", () => {
    const spec = parseCanonicalSpec(source);
    const first = compileAllInstructionFiles(spec);
    const second = compileAllInstructionFiles(spec);

    expect(Object.keys(first).sort()).toEqual(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);
    expect(first["AGENTS.md"].renditionHash).toBe(second["AGENTS.md"].renditionHash);
    expect(first["AGENTS.md"].specVersion).toBe("2026-07-19");
    expect(first["AGENTS.md"].content).toContain("Do not edit by hand");
  });

  test("records distinct model-specific system prompt renditions", () => {
    const spec = parseCanonicalSpec(source);
    const standard = compileSystemPrompt(spec, { id: "claude" });
    const kimi = compileSystemPrompt(spec, {
      id: "kimi-k3",
      guidance: ["Reason concisely because reasoning tokens are billed."],
    });

    expect(kimi.renditionHash).not.toBe(standard.renditionHash);
    expect(kimi.specHash).toBe(standard.specHash);
    expect(kimi.content).toContain("Reason concisely");
  });
});
