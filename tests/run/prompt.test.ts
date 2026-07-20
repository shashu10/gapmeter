import { describe, expect, test } from "bun:test";

import {
  DEFAULT_LOCAL_SYSTEM_PROMPT,
  LOCAL_RUN_GUIDANCE,
  resolveSystemPrompt,
} from "../../src/run/prompt.ts";

describe("local agent guidance", () => {
  test("keeps scratch work contained and requires task-derived boundary tests", async () => {
    expect(LOCAL_RUN_GUIDANCE).toContain(
      "Keep scratch files inside the workspace and invoke installed programs by name through PATH instead of probing absolute system paths.",
    );
    expect(DEFAULT_LOCAL_SYSTEM_PROMPT).toContain(
      "Exercise task-stated boundary cases, including start, end, empty, minimum, and maximum cases when relevant.",
    );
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
});
