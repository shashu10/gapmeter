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
  const content = fragments.length === 0
    ? base.content
    : [
        base.content,
        "## Additional run-specific guidance",
        fragments.map((fragment) => fragment.content).join("\n\n"),
      ].join("\n\n");
  return {
    ...base,
    content,
    systemHash: sha256(content),
    fragments: fragments.map((fragment) => fragment.metadata),
  };
}
