import { z } from "zod";
import { parse as parseYaml } from "yaml";
import { canonicalJson, sha256 } from "../kernel/canonical.ts";

export const CanonicalSpecSchema = z
  .object({
    version: z.string().min(1).default("1"),
    mission: z.string().min(1),
    constraints: z.array(z.string().min(1)).default([]),
    tools_guidance: z.array(z.string().min(1)).default([]),
    style: z.array(z.string().min(1)).default([]),
    project_facts: z.array(z.string().min(1)).default([]),
    definitions_of_done: z.array(z.string().min(1)).default([]),
  })
  .passthrough();

export type CanonicalSpec = z.output<typeof CanonicalSpecSchema>;

export function parseCanonicalSpec(source: string): CanonicalSpec {
  return CanonicalSpecSchema.parse(parseYaml(source));
}

export function canonicalSpecHash(spec: CanonicalSpec): string {
  return sha256(canonicalJson(CanonicalSpecSchema.parse(spec)));
}
