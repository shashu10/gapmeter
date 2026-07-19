import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "../kernel/canonical.ts";
import { CanonicalSpecSchema, canonicalSpecHash, type CanonicalSpec } from "./spec.ts";

export interface ModelRenditionProfile {
  id: string;
  guidance?: readonly string[];
}

export interface Rendition {
  consumer: string;
  content: string;
  specVersion: string;
  specHash: string;
  renditionHash: string;
}

const TARGET_GUIDANCE = {
  "CLAUDE.md": "Follow these project instructions for the entire Claude Code session.",
  "AGENTS.md": "Treat these instructions as repository-scoped guidance for coding agents.",
  "GEMINI.md": "Follow these project instructions for the entire Gemini CLI session.",
} as const;

export type InstructionFile = keyof typeof TARGET_GUIDANCE;

function section(title: string, values: readonly string[]): string[] {
  if (values.length === 0) return [];
  return [`## ${title}`, "", ...values.map((value) => `- ${value}`), ""];
}

function render(specInput: CanonicalSpec, title: string, guidance: readonly string[]): string {
  const spec = CanonicalSpecSchema.parse(specInput);
  return [
    `# ${title}`,
    "",
    "<!-- Generated from the canonical Gapmeter agent spec. Do not edit by hand. -->",
    "",
    "## Mission",
    "",
    spec.mission,
    "",
    ...section("Constraints", spec.constraints),
    ...section("Tool guidance", spec.tools_guidance),
    ...section("Style", spec.style),
    ...section("Project facts", spec.project_facts),
    ...section("Definition of done", spec.definitions_of_done),
    ...section("Consumer guidance", guidance),
  ].join("\n").trimEnd() + "\n";
}

function rendition(consumer: string, content: string, spec: CanonicalSpec): Rendition {
  return {
    consumer,
    content,
    specVersion: spec.version,
    specHash: canonicalSpecHash(spec),
    renditionHash: sha256(content),
  };
}

export function compileSystemPrompt(specInput: CanonicalSpec, profile: ModelRenditionProfile): Rendition {
  const spec = CanonicalSpecSchema.parse(specInput);
  const guidance = profile.guidance ?? [];
  return rendition(`system:${profile.id}`, render(spec, "Agent instructions", guidance), spec);
}

export function compileInstructionFile(specInput: CanonicalSpec, target: InstructionFile): Rendition {
  const spec = CanonicalSpecSchema.parse(specInput);
  return rendition(target, render(spec, "Project agent instructions", [TARGET_GUIDANCE[target]]), spec);
}

export function compileAllInstructionFiles(spec: CanonicalSpec): Record<InstructionFile, Rendition> {
  return {
    "CLAUDE.md": compileInstructionFile(spec, "CLAUDE.md"),
    "AGENTS.md": compileInstructionFile(spec, "AGENTS.md"),
    "GEMINI.md": compileInstructionFile(spec, "GEMINI.md"),
  };
}

export async function emitInstructionFiles(spec: CanonicalSpec, outputDirectory: string): Promise<Record<InstructionFile, Rendition>> {
  const renditions = compileAllInstructionFiles(spec);
  await mkdir(outputDirectory, { recursive: true });
  await Promise.all(
    Object.entries(renditions).map(([filename, value]) => writeFile(join(outputDirectory, filename), value.content, "utf8")),
  );
  return renditions;
}
