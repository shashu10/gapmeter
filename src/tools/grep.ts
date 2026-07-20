import { readdir, readFile, stat } from "node:fs/promises";
import { relative, sep } from "node:path";
import { z } from "zod";
import { WorkspaceJail } from "./sandbox.ts";
import { defineTool, ToolExecutionError, toToolExecutionError, type ToolExecutionContext, type ToolResult } from "./types.ts";

export const GrepInputSchema = z
  .object({
    pattern: z.string().min(1).max(16_384).describe("Regular expression, or literal text when fixed_strings is true."),
    path: z.string().min(1).max(4_096).default(".").describe("Workspace file or directory to search."),
    fixed_strings: z.boolean().default(false).describe("Treat pattern as literal text rather than a regular expression."),
    case_sensitive: z.boolean().default(true),
    max_results: z.number().int().positive().max(1_000).default(200),
  })
  .strict();

export type GrepInput = z.output<typeof GrepInputSchema>;

interface GrepMatches {
  readonly lines: string[];
  readonly truncated: boolean;
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function displayPath(root: string, path: string): string {
  const result = relative(root, path).split(sep).join("/");
  return result === "" ? "." : result;
}

async function collectFiles(path: string): Promise<string[]> {
  const info = await stat(path);
  if (info.isFile()) return [path];
  if (!info.isDirectory()) return [];

  const files: string[] = [];
  const entries = await readdir(path, { withFileTypes: true });
  entries.sort((left, right) => compareCodePoints(left.name, right.name));
  for (const entry of entries) {
    const child = `${path}${sep}${entry.name}`;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) files.push(...(await collectFiles(child)));
    else if (entry.isFile()) files.push(child);
  }
  return files;
}

function compileMatcher(input: GrepInput): (line: string) => number {
  if (input.fixed_strings) {
    const needle = input.case_sensitive ? input.pattern : input.pattern.toLocaleLowerCase("en-US");
    return (line) => (input.case_sensitive ? line : line.toLocaleLowerCase("en-US")).indexOf(needle);
  }
  try {
    const expression = new RegExp(input.pattern, input.case_sensitive ? "u" : "iu");
    return (line) => expression.exec(line)?.index ?? -1;
  } catch (error) {
    throw new ToolExecutionError(`Invalid grep regular expression: ${error instanceof Error ? error.message : String(error)}`, {
      failureClass: "schema",
      code: "INVALID_GREP_PATTERN",
      hint: "Correct the regular expression, or set fixed_strings to true for literal text.",
      cause: error,
    });
  }
}

/** Deterministic, dependency-free fallback used when `rg` is unavailable. */
export async function executeGrepJavaScript(input: GrepInput, jail: WorkspaceJail, signal?: AbortSignal): Promise<GrepMatches> {
  const target = await jail.resolveExisting(input.path);
  const matcher = compileMatcher(input);
  const files = await collectFiles(target);
  files.sort((left, right) => compareCodePoints(displayPath(jail.root, left), displayPath(jail.root, right)));

  const matches: string[] = [];
  for (const file of files) {
    if (signal?.aborted === true) {
      throw new ToolExecutionError("Grep was aborted by the run", {
        failureClass: "semantic",
        code: "GREP_ABORTED",
        hint: "Resume the run before searching again.",
      });
    }
    const bytes = await readFile(file);
    if (bytes.includes(0)) continue;
    const lines = bytes.toString("utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line === undefined) continue;
      const column = matcher(line);
      if (column === -1) continue;
      if (matches.length === input.max_results) return { lines: matches, truncated: true };
      matches.push(`${displayPath(jail.root, file)}:${index + 1}:${column + 1}:${line}`);
    }
  }
  return { lines: matches, truncated: false };
}

async function collectRipgrepLines(
  stream: ReadableStream<Uint8Array>,
  maxResults: number,
  stop: () => void,
): Promise<GrepMatches> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let pending = "";
  let truncated = false;

  const consume = (line: string): boolean => {
    if (lines.length === maxResults) {
      truncated = true;
      stop();
      return false;
    }
    lines.push(line);
    return true;
  };

  try {
    read: for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline === -1) break;
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        if (!consume(line)) break read;
      }
    }
    pending += decoder.decode();
    if (!truncated && pending.length > 0) consume(pending.replace(/\r$/, ""));
  } finally {
    if (truncated) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return { lines, truncated };
}

function normalizeRipgrepLine(line: string): string {
  return line.startsWith(`.${sep}`) ? line.slice(2) : line;
}

async function executeRipgrep(input: GrepInput, jail: WorkspaceJail, executable: string, signal?: AbortSignal): Promise<GrepMatches> {
  const target = await jail.resolveExisting(input.path);
  const argumentPath = displayPath(jail.root, target);
  const command = [
    executable,
    "--line-number",
    "--column",
    "--with-filename",
    "--no-heading",
    "--color=never",
    "--sort=path",
    "--hidden",
    "--no-ignore",
    input.case_sensitive ? "--case-sensitive" : "--ignore-case",
  ];
  if (input.fixed_strings) command.push("--fixed-strings");
  command.push("--", input.pattern, argumentPath);

  const processHandle = Bun.spawn({
    cmd: command,
    cwd: jail.root,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: jail.root,
      LC_ALL: "C",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal,
    killSignal: "SIGKILL",
  });
  let stoppedForLimit = false;
  const outputPromise = collectRipgrepLines(processHandle.stdout, input.max_results, () => {
    stoppedForLimit = true;
    processHandle.kill("SIGKILL");
  });
  const stderrPromise = new Response(processHandle.stderr).text();
  const [exitCode, matches, stderr] = await Promise.all([processHandle.exited, outputPromise, stderrPromise]);

  if (!stoppedForLimit && exitCode !== 0 && exitCode !== 1) {
    const invalidPattern = /regex parse error|error parsing regex/i.test(stderr);
    throw new ToolExecutionError(stderr.trim() || `ripgrep exited with code ${exitCode}`, {
      failureClass: invalidPattern ? "schema" : "semantic",
      code: invalidPattern ? "INVALID_GREP_PATTERN" : "RIPGREP_FAILED",
      hint: invalidPattern
        ? "Correct the regular expression, or set fixed_strings to true for literal text."
        : "Check that the search path is readable and retry with a simpler pattern.",
    });
  }
  return { lines: matches.lines.map(normalizeRipgrepLine), truncated: matches.truncated };
}

export async function executeGrep(input: GrepInput, context: ToolExecutionContext): Promise<ToolResult> {
  try {
    const jail = await WorkspaceJail.create(context.workspace);
    const ripgrep = Bun.which("rg");
    const matches = ripgrep === null
      ? await executeGrepJavaScript(input, jail, context.signal)
      : await executeRipgrep(input, jail, ripgrep, context.signal);
    const output = matches.lines.length === 0
      ? "No matches found."
      : `${matches.lines.join("\n")}${matches.truncated ? "\n[results truncated]" : ""}`;
    return {
      output,
      metadata: {
        engine: ripgrep === null ? "javascript" : "ripgrep",
        matches: matches.lines.length,
        truncated: matches.truncated,
      },
    };
  } catch (error) {
    throw toToolExecutionError(error, {
      failureClass: "semantic",
      code: "GREP_FAILED",
      hint: "Check the search pattern and workspace path.",
    });
  }
}

export const grepTool = defineTool({
  name: "grep",
  description: "Search workspace text with ripgrep or a deterministic JavaScript fallback.",
  sideEffect: "none",
  progressRole: "none",
  inputSchema: GrepInputSchema,
  execute: executeGrep,
});
