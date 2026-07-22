import { basename } from "node:path";
import { z } from "zod";
import { WorkspaceJail } from "./sandbox.ts";
import { defineTool, ToolExecutionError, toToolExecutionError, type ToolExecutionContext, type ToolResult } from "./types.ts";

export const BASH_DEFAULT_TIMEOUT_MS = 120_000;
export const BASH_OUTPUT_CAP_BYTES = 64 * 1024;

export const BashEnvKeySchema = z.enum([
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
]);

export const BASH_ENV_ALLOWLIST = BashEnvKeySchema.options;

export const BashInputSchema = z
  .object({
    command: z.string().min(1).max(100_000).describe("Bash command to run from the workspace root."),
    timeout_ms: z
      .number()
      .int()
      .positive()
      .max(600_000)
      .default(BASH_DEFAULT_TIMEOUT_MS)
      .describe("Wall-clock timeout in milliseconds (default 120000)."),
    env: z.partialRecord(BashEnvKeySchema, z.string().max(32_768)).optional().describe("Allowlisted environment overrides only."),
  })
  .strict();

export type BashInput = z.output<typeof BashInputSchema>;

const NETWORK_COMMANDS = new Set(["curl", "wget", "nc", "ncat", "netcat", "ssh", "scp", "sftp", "ftp", "telnet"]);
const PORTABLE_PATH_MAX_BYTES = 4_096;
const PORTABLE_NAME_MAX_BYTES = 255;

interface CapturedTail {
  readonly bytes: Uint8Array;
  readonly truncated: boolean;
}

interface HereDocument {
  readonly delimiter: string;
  readonly quoted: boolean;
  readonly stripTabs: boolean;
}

function denied(message: string, code: string, hint: string): ToolExecutionError {
  return new ToolExecutionError(message, {
    failureClass: "permission",
    code,
    hint,
  });
}

/** A deliberately conservative lexer used only for containment-lite deny checks. */
export function approximateShellWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: "single" | "double" | undefined;
  let escaped = false;
  let atWordBoundary = true;

  const flush = (): void => {
    if (word.length > 0) words.push(word);
    word = "";
    atWordBoundary = true;
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (character === undefined) continue;

    if (escaped) {
      word += character;
      escaped = false;
      atWordBoundary = false;
      continue;
    }
    if (quote === "single") {
      if (character === "'") quote = undefined;
      else word += character;
      atWordBoundary = false;
      continue;
    }
    if (quote === "double") {
      if (character === '"') quote = undefined;
      else if (character === "\\") escaped = true;
      else word += character;
      atWordBoundary = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === "'") {
      quote = "single";
      atWordBoundary = false;
      continue;
    }
    if (character === '"') {
      quote = "double";
      atWordBoundary = false;
      continue;
    }
    if (character === "#" && atWordBoundary) {
      while (index < command.length && command[index] !== "\n") index += 1;
      flush();
      continue;
    }
    if (/\s/.test(character) || ";&|()<>".includes(character)) {
      flush();
      continue;
    }
    word += character;
    atWordBoundary = false;
  }
  if (escaped) word += "\\";
  flush();
  return words;
}

function hereDocumentsDeclaredBy(line: string): HereDocument[] {
  const declarations: HereDocument[] = [];
  let quote: "single" | "double" | undefined;
  let escaped = false;

  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === undefined) continue;

    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "single") {
      if (character === "'") quote = undefined;
      continue;
    }
    if (quote === "double") {
      if (character === '"') quote = undefined;
      else if (character === "\\") escaped = true;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === "'") {
      quote = "single";
      continue;
    }
    if (character === '"') {
      quote = "double";
      continue;
    }
    if (character === "#" && (index === 0 || /\s/.test(line[index - 1] ?? "") || ";&|()<>".includes(line[index - 1] ?? ""))) break;
    if (character !== "<" || line[index + 1] !== "<" || line[index + 2] === "<") continue;

    index += 2;
    const stripTabs = line[index] === "-";
    if (stripTabs) index += 1;
    while (index < line.length && /[ \t]/.test(line[index] ?? "")) index += 1;

    let delimiter = "";
    let delimiterQuote: "single" | "double" | undefined;
    let delimiterEscaped = false;
    let quoted = false;
    for (; index < line.length; index += 1) {
      const delimiterCharacter = line[index];
      if (delimiterCharacter === undefined) continue;
      if (delimiterEscaped) {
        delimiter += delimiterCharacter;
        delimiterEscaped = false;
        continue;
      }
      if (delimiterQuote === "single") {
        if (delimiterCharacter === "'") delimiterQuote = undefined;
        else delimiter += delimiterCharacter;
        continue;
      }
      if (delimiterQuote === "double") {
        if (delimiterCharacter === '"') delimiterQuote = undefined;
        else if (delimiterCharacter === "\\") {
          quoted = true;
          delimiterEscaped = true;
        } else delimiter += delimiterCharacter;
        continue;
      }
      if (delimiterCharacter === "\\") {
        quoted = true;
        delimiterEscaped = true;
        continue;
      }
      if (delimiterCharacter === "'") {
        quoted = true;
        delimiterQuote = "single";
        continue;
      }
      if (delimiterCharacter === '"') {
        quoted = true;
        delimiterQuote = "double";
        continue;
      }
      if (/\s/.test(delimiterCharacter) || ";&|()<>".includes(delimiterCharacter)) break;
      delimiter += delimiterCharacter;
    }

    if (delimiter.length > 0) declarations.push({ delimiter, quoted, stripTabs });
    index -= 1;
  }
  return declarations;
}

/**
 * Hide literal, quoted here-document bodies from the containment lexer.
 *
 * Bash does not expand a here-document whose delimiter is quoted, so strings
 * such as Python regex fixtures are input data rather than shell arguments.
 * Unquoted bodies remain visible because they may contain command expansions.
 */
function shellTextForContainment(command: string): string {
  const lines = command.match(/[^\n]*(?:\n|$)/g)?.filter((line) => line.length > 0) ?? [];
  const pending: HereDocument[] = [];
  let result = "";

  for (const line of lines) {
    const hasNewline = line.endsWith("\n");
    const content = hasNewline ? line.slice(0, -1) : line;
    const active = pending[0];
    if (active !== undefined) {
      const candidate = active.stripTabs ? content.replace(/^\t+/, "") : content;
      if (candidate === active.delimiter) pending.shift();
      else if (!active.quoted) result += content;
      if (hasNewline) result += "\n";
      continue;
    }

    result += line;
    pending.push(...hereDocumentsDeclaredBy(content));
  }

  return result;
}

function possiblePathValues(word: string): string[] {
  const values = [word];
  const equals = word.indexOf("=");
  if (equals > 0) values.push(word.slice(equals + 1));
  return values.filter((value) => value.length > 0 && !value.startsWith("-"));
}

function hasParentSegment(value: string): boolean {
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value);
}

function isPlausibleExistingRelativePath(value: string): boolean {
  if (/[\0\r\n]/u.test(value)) return false;
  if (Buffer.byteLength(value, "utf8") > PORTABLE_PATH_MAX_BYTES) return false;
  return value.split(/[\\/]/u).every(
    (component) => Buffer.byteLength(component, "utf8") <= PORTABLE_NAME_MAX_BYTES,
  );
}

/**
 * Reject shell inputs that can be identified as obvious workspace escapes.
 *
 * This is containment-lite, not process isolation: shell expansions and a
 * hostile executable can evade argument inspection. Benchmark execution must
 * still run inside its Harbor container boundary.
 */
export async function validateBashCommand(command: string, jail: WorkspaceJail, allowNetwork = false): Promise<void> {
  const containmentText = shellTextForContainment(command);
  const words = approximateShellWords(containmentText);
  for (const word of words) {
    const commandName = basename(word);
    if (commandName === "sudo") {
      throw denied("sudo is not available in the workspace shell", "BASH_DENIED_SUDO", "Run an unprivileged command inside the workspace.");
    }
    if (!allowNetwork && NETWORK_COMMANDS.has(commandName)) {
      throw denied(
        `Network command is disabled: ${commandName}`,
        "BASH_DENIED_NETWORK",
        "Use local workspace inputs, or enable network access explicitly at the run boundary.",
      );
    }
  }

  // Keep an explicit root-destruction rule even though the absolute-path rule
  // below also catches the common spelling.
  if (/(?:^|[;&|()\s])rm\s+(?=[^\n;&|]*?(?:-[A-Za-z]*r[A-Za-z]*f|-[A-Za-z]*f[A-Za-z]*r|--recursive|--force))[^\n;&|]*?(?:\s|^)--?\s*\/?(?:\*?)\s*(?:$|[;&|])/i.test(containmentText) ||
      /(?:^|[;&|()\s])rm\s+-(?:rf|fr)\s+\/(?:\*?)(?:\s|$|[;&|])/i.test(containmentText)) {
    throw denied("Destructive root removal is not allowed", "BASH_DENIED_DESTRUCTIVE", "Restrict deletion to an explicit path inside the workspace.");
  }

  for (const word of words) {
    for (const value of possiblePathValues(word)) {
      // `/dev/null` is a non-persistent byte sink, not an external file target.
      // Allowing this exact device keeps ordinary stderr suppression usable
      // without weakening the workspace rule for any other absolute path.
      if (value === "/dev/null") continue;
      if (value === "~" || value.startsWith("~/") || /^~[^/]*\//.test(value)) {
        throw denied(`Home-directory expansion is outside the workspace jail: ${value}`, "BASH_PATH_DENIED", "Use a workspace-relative path.");
      }
      if (hasParentSegment(value)) {
        throw denied(`Parent-directory traversal is not allowed in shell arguments: ${value}`, "BASH_PATH_DENIED", "Use a path beneath the workspace.");
      }
      if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")) {
        jail.resolveLexical(value);
      }

      // Existing relative arguments are checked for symlink components. A
      // missing value may be plain text or a file that the command will create.
      if (
        !value.includes("$")
        && !value.includes("*")
        && !value.includes("?")
        && !value.startsWith("/")
        // Quoted interpreter source is shell data, not a path. Avoid passing
        // multiline or filesystem-impossible values to lstat while retaining
        // lexical traversal and absolute-path checks above.
        && isPlausibleExistingRelativePath(value)
        // A leading backslash in a Linux shell argument is commonly quoted
        // regex data (for example `\\(- [0-9]`), not a Windows rooted path.
        && !value.startsWith("\\")
      ) {
        try {
          await jail.resolveExisting(value);
        } catch (error) {
          if (error instanceof ToolExecutionError && error.failureClass === "not_found") continue;
          throw error;
        }
      }
    }
  }
}

function safeEnvironment(overrides: BashInput["env"], workspace: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    GAPMETER_WORKSPACE: workspace,
  };
  for (const name of BASH_ENV_ALLOWLIST) {
    const inherited = process.env[name];
    if (inherited !== undefined) env[name] = inherited;
  }
  if (overrides !== undefined) {
    for (const [name, value] of Object.entries(overrides)) {
      if (value !== undefined) env[name] = value;
    }
  }
  return env;
}

async function captureTail(stream: ReadableStream<Uint8Array>, cap: number): Promise<CapturedTail> {
  const reader = stream.getReader();
  let tail = new Uint8Array(0);
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (value.byteLength >= cap) {
        tail = value.slice(value.byteLength - cap);
        continue;
      }
      const keepFromTail = Math.min(tail.byteLength, cap - value.byteLength);
      const next = new Uint8Array(keepFromTail + value.byteLength);
      next.set(tail.subarray(tail.byteLength - keepFromTail));
      next.set(value, keepFromTail);
      tail = next;
    }
  } finally {
    reader.releaseLock();
  }
  return { bytes: tail, truncated: total > cap };
}

function decodeCapture(capture: CapturedTail, label: string): string {
  const decoded = new TextDecoder().decode(capture.bytes);
  return capture.truncated ? `[${label} truncated; showing tail]\n${decoded}` : decoded;
}

function truncateTextTail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };

  const marker = new TextEncoder().encode("[output truncated; showing 64 KiB tail]\n");
  const suffixLength = Math.max(0, maxBytes - marker.byteLength);
  const combined = new Uint8Array(marker.byteLength + suffixLength);
  combined.set(marker);
  combined.set(bytes.subarray(bytes.byteLength - suffixLength), marker.byteLength);
  return { text: new TextDecoder().decode(combined), truncated: true };
}

function formatOutput(exitCode: number, stdout: CapturedTail, stderr: CapturedTail): { text: string; truncated: boolean } {
  const sections = [`exit_code: ${exitCode}`];
  if (stdout.bytes.byteLength > 0) sections.push(`stdout:\n${decodeCapture(stdout, "stdout")}`);
  if (stderr.bytes.byteLength > 0) sections.push(`stderr:\n${decodeCapture(stderr, "stderr")}`);
  if (sections.length === 1) sections.push("(no output)");
  return truncateTextTail(sections.join("\n"), BASH_OUTPUT_CAP_BYTES);
}

function bashExitFailure(exitCode: number, output: string): ToolExecutionError {
  const lower = output.toLowerCase();
  if (exitCode === 126 || exitCode === 127) {
    return new ToolExecutionError(`Shell command could not be invoked (exit ${exitCode})`, {
      failureClass: "not_found",
      code: "BASH_COMMAND_NOT_FOUND",
      hint: "Check the executable name with an allowlisted PATH and choose an installed command.",
      output,
    });
  }
  if (lower.includes("permission denied") || lower.includes("operation not permitted")) {
    return new ToolExecutionError(`Shell command was denied (exit ${exitCode})`, {
      failureClass: "permission",
      code: "BASH_PERMISSION_DENIED",
      hint: "Keep the operation unprivileged and inside the workspace.",
      output,
    });
  }
  if (lower.includes("timed out") || lower.includes("connection reset") || lower.includes("temporarily unavailable")) {
    return new ToolExecutionError(`Shell command failed transiently (exit ${exitCode})`, {
      failureClass: "transient",
      code: "BASH_TRANSIENT_FAILURE",
      retriable: true,
      hint: "Retry once with bounded backoff if the run budget permits it.",
      output,
    });
  }
  return new ToolExecutionError(`Shell command failed with exit code ${exitCode}`, {
    failureClass: "semantic",
    code: "BASH_NONZERO_EXIT",
    hint: "Inspect the captured output, repair the command, or choose a different approach.",
    output,
  });
}

export async function executeBash(input: BashInput, context: ToolExecutionContext): Promise<ToolResult> {
  const jail = await WorkspaceJail.create(context.workspace);
  await validateBashCommand(input.command, jail, context.allowNetwork ?? false);
  if (context.signal?.aborted === true) {
    throw new ToolExecutionError("Shell command was aborted before launch", {
      failureClass: "semantic",
      code: "BASH_ABORTED",
      hint: "Resume the run before invoking another command.",
    });
  }

  let timedOut = false;
  let callerAborted = false;
  const controller = new AbortController();
  const onCallerAbort = (): void => {
    callerAborted = true;
    controller.abort(context.signal?.reason);
  };
  context.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("bash timeout"));
  }, input.timeout_ms);

  try {
    const processHandle = Bun.spawn({
      cmd: ["/bin/bash", "--noprofile", "--norc", "-c", input.command],
      cwd: jail.root,
      env: safeEnvironment(input.env, jail.root),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal: controller.signal,
      killSignal: "SIGKILL",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      processHandle.exited,
      captureTail(processHandle.stdout, BASH_OUTPUT_CAP_BYTES),
      captureTail(processHandle.stderr, BASH_OUTPUT_CAP_BYTES),
    ]);
    const formatted = formatOutput(exitCode, stdout, stderr);

    if (timedOut) {
      throw new ToolExecutionError(`Shell command exceeded ${input.timeout_ms} ms`, {
        failureClass: "transient",
        code: "BASH_TIMEOUT",
        retriable: true,
        hint: "Narrow the command or increase the timeout within the configured limit.",
        output: formatted.text,
      });
    }
    if (callerAborted) {
      throw new ToolExecutionError("Shell command was aborted by the run", {
        failureClass: "semantic",
        code: "BASH_ABORTED",
        hint: "Resume the run before invoking another command.",
        output: formatted.text,
      });
    }
    if (exitCode !== 0) throw bashExitFailure(exitCode, formatted.text);

    return {
      output: formatted.text,
      metadata: {
        exitCode,
        timedOut: false,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        outputTruncated: formatted.truncated,
      },
    };
  } catch (error) {
    if (timedOut && !(error instanceof ToolExecutionError && error.code === "BASH_TIMEOUT")) {
      throw new ToolExecutionError(`Shell command exceeded ${input.timeout_ms} ms`, {
        failureClass: "transient",
        code: "BASH_TIMEOUT",
        retriable: true,
        hint: "Narrow the command or increase the timeout within the configured limit.",
        cause: error,
      });
    }
    if (callerAborted && !(error instanceof ToolExecutionError && error.code === "BASH_ABORTED")) {
      throw new ToolExecutionError("Shell command was aborted by the run", {
        failureClass: "semantic",
        code: "BASH_ABORTED",
        hint: "Resume the run before invoking another command.",
        cause: error,
      });
    }
    throw toToolExecutionError(error, {
      failureClass: "semantic",
      code: "BASH_SPAWN_FAILED",
      hint: "Inspect the command and verify that bash is installed.",
    });
  } finally {
    clearTimeout(timeout);
    context.signal?.removeEventListener("abort", onCallerAbort);
  }
}

export const bashTool = defineTool({
  name: "bash",
  description: "Run a workspace-jailed shell command with bounded time and output.",
  sideEffect: "workspace",
  progressRole: "possible_workspace_write",
  inputSchema: BashInputSchema,
  execute: executeBash,
});
