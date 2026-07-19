#!/usr/bin/env bun

import { Command } from "commander";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { readTraceFile } from "./kernel/trace.ts";
import { emitInstructionFiles, parseCanonicalSpec } from "./speccompiler/index.ts";

const program = new Command()
  .name("gapmeter")
  .description("Trace-first agent harness parity instrument")
  .version("0.1.0");

program
  .command("doctor")
  .description("Check the local runtime")
  .action(() => {
    console.log(JSON.stringify({ runtime: "bun", version: Bun.version, ok: true }, null, 2));
  });

program
  .command("trace")
  .description("Read and validate an append-only run trace")
  .argument("<path>", "path to a JSONL trace")
  .option("--json", "emit one normalized JSON object per event")
  .action(async (path: string, options: { json?: boolean }) => {
    const events = await readTraceFile(resolve(path));
    for (const event of events) {
      if (options.json) {
        console.log(JSON.stringify(event));
      } else {
        console.log(`${String(event.seq).padStart(4, "0")} ${event.ts} ${event.type} ${JSON.stringify(event.payload)}`);
      }
    }
  });

program
  .command("compile-spec")
  .description("Compile a canonical YAML spec into CLAUDE.md, AGENTS.md, and GEMINI.md")
  .argument("<spec>", "canonical spec.yaml path")
  .requiredOption("-o, --out <directory>", "output directory")
  .action(async (specPath: string, options: { out: string }) => {
    const spec = parseCanonicalSpec(await readFile(resolve(specPath), "utf8"));
    const renditions = await emitInstructionFiles(spec, resolve(options.out));
    console.log(
      JSON.stringify(
        Object.fromEntries(Object.entries(renditions).map(([name, value]) => [name, value.renditionHash])),
        null,
        2,
      ),
    );
  });

await program.parseAsync();
