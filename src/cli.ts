#!/usr/bin/env bun

import { Command } from "commander";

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

await program.parseAsync();
