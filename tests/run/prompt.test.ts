import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_LOCAL_SYSTEM_PROMPT,
  LOCAL_RUN_GUIDANCE,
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
});
