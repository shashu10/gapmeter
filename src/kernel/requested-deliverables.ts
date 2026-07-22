import { isAbsolute, relative, resolve, sep } from "node:path";

export interface RequestedDeliverable {
  displayPath: string;
  absolutePath: string;
}

export interface RequestedDeliverableExtractionOptions {
  /** v16+: recognize imperative verbs followed directly by a concrete file path. */
  includeDirectPathDirectives?: boolean;
}

function pathIsWithin(parent: string, candidate: string): boolean {
  const path = relative(parent, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

export function extractRequestedDeliverables(
  instruction: string,
  workspace: string,
  options: RequestedDeliverableExtractionOptions = {},
): RequestedDeliverable[] {
  const patterns: Array<{ pattern: RegExp; rejectNegatedDirective: boolean }> = [
    {
      pattern: /\b(?:write|create|produce|generate|modify|update|implement|fix)\s+(?:an?\s+|the\s+)?(?:new\s+)?(?:file|directory|folder)\s+(?:(?:called|named|at)\s+)?[`'"]?([/A-Za-z0-9_.-]+)[`'"]?/gi,
      rejectNegatedDirective: false,
    },
    {
      pattern: /\b(?:save|write|create|produce|generate)\b[^.\n]{0,100}?\b(?:to|in|at)\s+[`'"]?((?:\/app\/|\.\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)[`'"]?/gi,
      rejectNegatedDirective: false,
    },
  ];
  if (options.includeDirectPathDirectives === true) {
    patterns.push({
      pattern: /\b(?:write(?:\s+me)?|create|produce|generate|modify|update|implement|fix)\s+(?:(?:an?|the|new)\s+)*(?:file\s+)?[`'"]?((?:\/app\/|\.\/)?[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9_-]+)[`'"]?/gi,
      rejectNegatedDirective: true,
    });
  }

  const root = resolve(workspace);
  const deliverables = new Map<string, RequestedDeliverable>();
  for (const candidate of patterns) {
    for (const match of instruction.matchAll(candidate.pattern)) {
      if (candidate.rejectNegatedDirective) {
        const prefix = instruction.slice(Math.max(0, (match.index ?? 0) - 24), match.index).trimEnd();
        if (/\b(?:do not|don't|never|must not)$/iu.test(prefix)) continue;
      }
      const raw = match[1]?.replace(/[),.;:]+$/u, "");
      if (!raw || raw === "." || raw === "..") continue;
      let absolutePath: string;
      if (raw === "/app") {
        absolutePath = root;
      } else if (raw.startsWith("/app/")) {
        absolutePath = resolve(root, raw.slice("/app/".length));
      } else if (isAbsolute(raw)) {
        absolutePath = resolve(raw);
      } else {
        absolutePath = resolve(root, raw.replace(/^\.\//u, ""));
      }
      if (!pathIsWithin(root, absolutePath) || absolutePath === root) continue;
      const displayPath = relative(root, absolutePath).split(sep).join("/");
      deliverables.set(absolutePath, { displayPath, absolutePath });
    }
  }
  return [...deliverables.values()];
}
