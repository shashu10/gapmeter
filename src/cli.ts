#!/usr/bin/env bun

import { Command, CommanderError, InvalidArgumentError } from "commander";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  EngineConfigurationError,
  EngineProfileError,
} from "./engines/index.ts";
import type { KernelEvent } from "./kernel/events.ts";
import { readTraceFile } from "./kernel/trace.ts";
import {
  DEFAULT_ENGINE_ID,
  DEFAULT_MAX_TURNS,
  DEFAULT_MAX_USD,
  LocalRunConfigurationError,
  LocalRunExecutionError,
  executeLocalRun,
  type LocalRunOptions,
  type LocalRunSummary,
} from "./run/execute.ts";
import { WorkspacePreparationError } from "./run/workspace.ts";
import { emitInstructionFiles, parseCanonicalSpec } from "./speccompiler/index.ts";

export interface CliDependencies {
  executeRun?: typeof executeLocalRun;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  setExitCode?: (code: number) => void;
  signal?: AbortSignal;
}

function positiveInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new InvalidArgumentError("must be a positive integer");
  return parsed;
}

function nonNegativeNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new InvalidArgumentError("must be a non-negative number");
  return parsed;
}

function configurationError(error: unknown): boolean {
  return error instanceof LocalRunConfigurationError
    || error instanceof WorkspacePreparationError
    || error instanceof EngineConfigurationError
    || error instanceof EngineProfileError;
}

function progressLine(event: KernelEvent): string | undefined {
  switch (event.type) {
    case "run.start":
      return `gapmeter: run ${event.runId}`;
    case "turn.start":
      return `gapmeter: turn ${(event.payload as { turn: number }).turn}`;
    case "tool.call":
      return `gapmeter: tool ${(event.payload as { tool: string }).tool}`;
    case "tool.error":
      return `gapmeter: tool error ${(event.payload as { failureClass: string }).failureClass}`;
    case "budget.exceeded":
      return "gapmeter: cost limit reached";
    default:
      return undefined;
  }
}

function humanSummary(summary: LocalRunSummary, stdout: (text: string) => void, stderr: (text: string) => void): void {
  if (summary.text !== undefined && summary.text.length > 0) stdout(`${summary.text}\n`);
  const cost = `$${summary.costUsd.toFixed(6)}`;
  stderr(`gapmeter: ${summary.status} · ${summary.turns} turns · ${summary.toolCalls} tool calls · ${cost}\n`);
  stderr(`gapmeter: workspace ${summary.workspace}\n`);
  stderr(`gapmeter: trace ${summary.tracePath}\n`);
  if (summary.reason !== undefined) stderr(`gapmeter: ${summary.reason}\n`);
}

function exitCodeFor(summary: LocalRunSummary): number {
  if (summary.status === "completed") return 0;
  if (summary.status === "aborted") return 3;
  return 1;
}

function overrideCommandExits(command: Command): void {
  command.exitOverride();
  for (const child of command.commands) overrideCommandExits(child);
}

export function createProgram(dependencies: CliDependencies = {}): Command {
  const stdout = dependencies.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = dependencies.stderr ?? ((text: string) => process.stderr.write(text));
  const setExitCode = dependencies.setExitCode ?? ((code: number) => {
    process.exitCode = code;
  });
  const executeRun = dependencies.executeRun ?? executeLocalRun;

  const program = new Command()
    .name("gapmeter")
    .description("Trace-first agent harness parity instrument")
    .version("0.1.0")
    .showHelpAfterError()
    .configureOutput({ writeOut: stdout, writeErr: stderr });

  program
    .command("doctor")
    .description("Check the local runtime")
    .action(() => {
      stdout(`${JSON.stringify({ runtime: "bun", version: Bun.version, ok: true }, null, 2)}\n`);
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
          stdout(`${JSON.stringify(event)}\n`);
        } else {
          stdout(`${String(event.seq).padStart(4, "0")} ${event.ts} ${event.type} ${JSON.stringify(event.payload)}\n`);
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
      stdout(`${JSON.stringify(
        Object.fromEntries(Object.entries(renditions).map(([name, value]) => [name, value.renditionHash])),
        null,
        2,
      )}\n`);
    });

  program
    .command("run")
    .description("Run one coding task inside an isolated Git workspace")
    .argument("<instruction...>", "plain-English task for the agent")
    .requiredOption("-w, --workspace <directory>", "dedicated workspace Git root")
    .option("--init", "create a missing/empty workspace and initialize Git")
    .option("-e, --engine <id>", "engine profile id", DEFAULT_ENGINE_ID)
    .option("--profiles <directory>", "engine profile directory")
    .option("--data-dir <directory>", "trace/blob directory outside the workspace")
    .option("--spec <path>", "canonical YAML agent spec")
    .option("--max-turns <number>", "maximum model turns", positiveInteger, DEFAULT_MAX_TURNS)
    .option("--max-tokens <number>", "maximum output tokens per model call", positiveInteger)
    .option("--max-usd <amount>", "stop after crossing this estimated USD cost", nonNegativeNumber, DEFAULT_MAX_USD)
    .option("--allow-network", "relax containment-lite shell network checks")
    .option("--json", "emit one JSON summary on stdout")
    .action(async (
      instructionParts: string[],
      options: {
        workspace: string;
        init?: boolean;
        engine: string;
        profiles?: string;
        dataDir?: string;
        spec?: string;
        maxTurns: number;
        maxTokens?: number;
        maxUsd: number;
        allowNetwork?: boolean;
        json?: boolean;
      },
    ) => {
      const runOptions: LocalRunOptions = {
        instruction: instructionParts.join(" "),
        workspace: options.workspace,
        initializeWorkspace: options.init ?? false,
        engineId: options.engine,
        maxTurns: options.maxTurns,
        maxUsd: options.maxUsd,
        allowNetwork: options.allowNetwork ?? false,
        signal: dependencies.signal,
        onEvent: (event) => {
          const line = progressLine(event);
          if (line !== undefined) stderr(`${line}\n`);
        },
        ...(options.profiles === undefined ? {} : { profilesDirectory: options.profiles }),
        ...(options.dataDir === undefined ? {} : { dataDirectory: options.dataDir }),
        ...(options.spec === undefined ? {} : { specPath: options.spec }),
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      };

      try {
        const summary = await executeRun(runOptions);
        if (options.json) stdout(`${JSON.stringify(summary)}\n`);
        else humanSummary(summary, stdout, stderr);
        setExitCode(exitCodeFor(summary));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        stderr(`gapmeter: ${message}\n`);
        if (error instanceof LocalRunExecutionError) stderr(`gapmeter: trace ${error.tracePath}\n`);
        setExitCode(configurationError(error) ? 2 : 1);
      }
    });

  return program;
}

export async function main(argv: readonly string[] = process.argv): Promise<number> {
  const controller = new AbortController();
  let signalExitCode: number | undefined;
  const interrupt = (): void => {
    signalExitCode = 130;
    if (!controller.signal.aborted) controller.abort(new Error("Interrupted by SIGINT"));
  };
  const terminate = (): void => {
    signalExitCode = 143;
    if (!controller.signal.aborted) controller.abort(new Error("Interrupted by SIGTERM"));
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);

  let exitCode = 0;
  try {
    const program = createProgram({
      signal: controller.signal,
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    overrideCommandExits(program);
    try {
      await program.parseAsync([...argv]);
    } catch (error) {
      if (error instanceof CommanderError) {
        exitCode = error.exitCode === 0 ? 0 : 2;
      } else {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`gapmeter: ${message}\n`);
        exitCode = 1;
      }
    }
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
  return signalExitCode ?? exitCode;
}

if (import.meta.main) process.exitCode = await main();
