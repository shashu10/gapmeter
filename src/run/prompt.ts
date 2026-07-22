import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { sha256 } from "../kernel/canonical.ts";
import {
  compileSystemPrompt,
  parseCanonicalSpec,
} from "../speccompiler/index.ts";

export const LOCAL_RUN_GUIDANCE = [
  "Work autonomously on the requested task inside the selected workspace.",
  "Inspect existing files before changing them and use only the offered tools.",
  "Prefer a small dependency-free implementation when it satisfies the task.",
  "Prioritize the required deliverables early and leave time to inspect and validate the final result.",
  "Before finishing, derive an acceptance checklist from every explicit task requirement and validate every item against the final workspace.",
  "For each checklist item, test relevant positive, negative, and boundary cases, including start, end, empty, minimum, and maximum when applicable.",
  "When the task does not constrain the relative order of two required elements, test both orders.",
  "Exercise the exact interface named by the task and assert exact expected values, types, shapes, and ordering; a script that only prints observations is not validation.",
  "Make validation commands exit nonzero whenever any acceptance assertion fails, and treat every mismatch as unfinished work.",
  "Keep scratch files inside the workspace and invoke installed programs by name through PATH instead of probing absolute system paths.",
  "If a command is unavailable, choose another installed tool or continue by reasoning instead of repeating equivalent failed probes.",
  "Do not claim completion until you have inspected or tested the result.",
  "Shell network access is unavailable unless the operator explicitly enables it.",
] as const;

export const DEFAULT_LOCAL_SYSTEM_PROMPT = [
  "You are Gapmeter, a careful coding agent.",
  "",
  ...LOCAL_RUN_GUIDANCE.map((guidance) => `- ${guidance}`),
  "- When the task is complete, respond with a concise summary and the checks you ran.",
].join("\n");

export const NETWORK_ENABLED_GUIDANCE = [
  "Shell network access is enabled for this run.",
  "If validation is blocked by a missing dependency that the task directly requires, use an installed package manager such as `uv` through PATH, install only that dependency, and rerun the failed validation.",
  "When `uv` is available, prefer a transient `uv run --with PACKAGE ...` validation command instead of adding a dependency manifest or virtual environment to the requested workspace.",
  "When the task is explicitly CPU-only, prefer official CPU-only dependency builds instead of downloading unused accelerator runtimes.",
  "For large required packages, give the Bash tool a sufficiently long bounded `timeout_ms` (up to 600000), and combine dependency bootstrap with the focused validation when the recovery window is limited.",
  "Do not use network access to search for benchmark solutions, hidden tests, verifier details, or reference answers.",
] as const;

export interface ResolvedSystemPrompt {
  content: string;
  source: "default" | "canonical_spec" | "custom";
  systemHash: string;
  fragments: readonly ResolvedSystemPromptFragment[];
  specPath?: string;
  specHash?: string;
  renditionHash?: string;
}

export interface ResolvedSystemPromptFragment {
  path: string;
  contentHash: string;
}

interface BaseSystemPrompt extends Omit<ResolvedSystemPrompt, "fragments"> {}

async function resolveBaseSystemPrompt(options: {
  engineId: string;
  specPath?: string;
  systemPrompt?: string;
}): Promise<BaseSystemPrompt> {
  if (options.systemPrompt !== undefined) {
    if (options.systemPrompt.trim().length === 0) throw new TypeError("systemPrompt must not be empty");
    return {
      content: options.systemPrompt,
      source: "custom",
      systemHash: sha256(options.systemPrompt),
    };
  }

  if (options.specPath === undefined) {
    return {
      content: DEFAULT_LOCAL_SYSTEM_PROMPT,
      source: "default",
      systemHash: sha256(DEFAULT_LOCAL_SYSTEM_PROMPT),
    };
  }

  const specPath = resolve(options.specPath);
  const spec = parseCanonicalSpec(await readFile(specPath, "utf8"));
  const rendition = compileSystemPrompt(spec, {
    id: options.engineId,
    guidance: LOCAL_RUN_GUIDANCE,
  });
  return {
    content: rendition.content,
    source: "canonical_spec",
    systemHash: sha256(rendition.content),
    specPath,
    specHash: rendition.specHash,
    renditionHash: rendition.renditionHash,
  };
}

export async function resolveSystemPrompt(options: {
  engineId: string;
  specPath?: string;
  systemPrompt?: string;
  systemPromptFragmentPaths?: readonly string[];
  allowNetwork?: boolean;
}): Promise<ResolvedSystemPrompt> {
  const base = await resolveBaseSystemPrompt(options);
  const fragments = await Promise.all((options.systemPromptFragmentPaths ?? []).map(async (path) => {
    const resolvedPath = resolve(path);
    const content = (await readFile(resolvedPath, "utf8")).trim();
    if (content.length === 0) throw new TypeError(`system prompt fragment must not be empty: ${resolvedPath}`);
    return {
      content,
      metadata: {
        path: resolvedPath,
        contentHash: sha256(content),
      },
    };
  }));
  const sections = [base.content];
  if (options.allowNetwork === true) {
    sections.push(
      "## Enabled run capabilities",
      NETWORK_ENABLED_GUIDANCE.map((guidance) => `- ${guidance}`).join("\n"),
    );
  }
  if (fragments.length > 0) {
    sections.push(
      "## Additional run-specific guidance",
      fragments.map((fragment) => fragment.content).join("\n\n"),
    );
  }
  const content = sections.join("\n\n");
  return {
    ...base,
    content,
    systemHash: sha256(content),
    fragments: fragments.map((fragment) => fragment.metadata),
  };
}
