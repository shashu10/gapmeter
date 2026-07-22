import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_LOCAL_SYSTEM_PROMPT,
  LOCAL_RUN_GUIDANCE,
  NETWORK_ENABLED_GUIDANCE,
  resolveSystemPrompt,
} from "../../src/run/prompt.ts";

const ACCEPTANCE_GUIDANCE = [
  "Before finishing, derive an acceptance checklist from every explicit task requirement and validate every item against the final workspace.",
  "For each checklist item, test relevant positive, negative, and boundary cases, including start, end, empty, minimum, and maximum when applicable.",
  "When the task does not constrain the relative order of two required elements, test both orders.",
  "Exercise the exact interface named by the task and assert exact expected values, types, shapes, and ordering; a script that only prints observations is not validation.",
  "Make validation commands exit nonzero whenever any acceptance assertion fails, and treat every mismatch as unfinished work.",
] as const;

describe("local agent guidance", () => {
  test("keeps scratch work contained and requires task-derived acceptance validation", async () => {
    expect(LOCAL_RUN_GUIDANCE).toContain(
      "Keep scratch files inside the workspace and invoke installed programs by name through PATH instead of probing absolute system paths.",
    );
    for (const guidance of ACCEPTANCE_GUIDANCE) {
      expect(LOCAL_RUN_GUIDANCE).toContain(guidance);
      expect(DEFAULT_LOCAL_SYSTEM_PROMPT).toContain(`- ${guidance}`);
    }
    expect(DEFAULT_LOCAL_SYSTEM_PROMPT).toContain(
      "instead of repeating equivalent failed probes.",
    );
    expect(DEFAULT_LOCAL_SYSTEM_PROMPT).toContain(
      "Prioritize the required deliverables early and leave time to inspect and validate the final result.",
    );

    const resolved = await resolveSystemPrompt({ engineId: "claude-haiku" });
    expect(resolved.source).toBe("default");
    expect(resolved.content).toBe(DEFAULT_LOCAL_SYSTEM_PROMPT);
  });

  test("includes task-derived acceptance validation in canonical-spec prompts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gapmeter-prompt-test-"));
    const specPath = join(directory, "agent-spec.yaml");
    try {
      await writeFile(specPath, 'version: "1"\nmission: Complete the requested task.\n', "utf8");
      const resolved = await resolveSystemPrompt({ engineId: "claude-haiku", specPath });

      expect(resolved.source).toBe("canonical_spec");
      for (const guidance of ACCEPTANCE_GUIDANCE) {
        expect(resolved.content).toContain(`- ${guidance}`);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("appends ordered run-specific fragments without changing the default prompt", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gapmeter-prompt-fragment-test-"));
    const firstPath = join(directory, "first.md");
    const secondPath = join(directory, "second.md");
    try {
      await Promise.all([
        writeFile(firstPath, "Stay inside the benchmark workspace.\n", "utf8"),
        writeFile(secondPath, "Skip irrelevant environment probes.\n", "utf8"),
      ]);
      const plain = await resolveSystemPrompt({ engineId: "claude-haiku" });
      const resolved = await resolveSystemPrompt({
        engineId: "claude-haiku",
        systemPromptFragmentPaths: [firstPath, secondPath],
      });

      expect(plain.content).toBe(DEFAULT_LOCAL_SYSTEM_PROMPT);
      expect(plain.fragments).toEqual([]);
      expect(resolved.content).toStartWith(DEFAULT_LOCAL_SYSTEM_PROMPT);
      expect(resolved.content).toContain("## Additional run-specific guidance");
      expect(resolved.content.indexOf("Stay inside")).toBeLessThan(
        resolved.content.indexOf("Skip irrelevant"),
      );
      expect(resolved.fragments.map((fragment) => fragment.path)).toEqual([firstPath, secondPath]);
      expect(resolved.fragments.every((fragment) => fragment.contentHash.length === 64)).toBe(true);
      expect(resolved.systemHash).not.toBe(plain.systemHash);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("advertises dependency recovery only when network access is explicitly enabled", async () => {
    const disabled = await resolveSystemPrompt({
      engineId: "grok-4.5",
      allowNetwork: false,
    });
    const enabled = await resolveSystemPrompt({
      engineId: "grok-4.5",
      allowNetwork: true,
    });

    expect(disabled.content).toBe(DEFAULT_LOCAL_SYSTEM_PROMPT);
    expect(disabled.content).not.toContain("## Enabled run capabilities");
    expect(enabled.content).toContain("## Enabled run capabilities");
    for (const guidance of NETWORK_ENABLED_GUIDANCE) {
      expect(enabled.content).toContain(`- ${guidance}`);
    }
    expect(enabled.content).toContain("such as `uv` through PATH");
    expect(enabled.content).toContain("prefer a transient `uv run --with PACKAGE ...`");
    expect(enabled.content).toContain("bounded `timeout_ms` (up to 600000)");
    expect(enabled.content).toContain("Do not use network access to search for benchmark solutions");
    expect(enabled.systemHash).not.toBe(disabled.systemHash);
  });

  test("keeps specification-derived interface validation in the removable benchmark fragment", async () => {
    const fragmentPath = join(process.cwd(), "evals/harbor/prompts/terminal-bench.md");
    const fragment = await readFile(fragmentPath, "utf8");
    const resolved = await resolveSystemPrompt({
      engineId: "grok-4.5",
      systemPromptFragmentPaths: [fragmentPath],
    });

    expect(fragment).toContain("public identifier");
    expect(fragment).toContain("immutable literal");
    expect(fragment).toContain("independently from the original task text");
    expect(fragment).toContain("do not derive their identifiers or arguments from your generated schemas");
    expect(fragment).toContain("Use `python3`");
    expect(fragment).toContain("do not assume a `python` alias exists");
    expect(DEFAULT_LOCAL_SYSTEM_PROMPT).not.toContain("do not assume a `python` alias exists");
    expect(DEFAULT_LOCAL_SYSTEM_PROMPT).not.toContain("generated schemas");
    expect(resolved.content).toContain(fragment.trim());
  });
});
