import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASH_OUTPUT_CAP_BYTES,
  BashInputSchema,
  EditFileInputSchema,
  GrepInputSchema,
  READ_FILE_MAX_BYTES,
  ReadFileInputSchema,
  ToolExecutionError,
  type ToolFailureClass,
  TOOL_NAMES,
  WorkspaceJail,
  executeBash,
  executeEditFile,
  executeGrepJavaScript,
  executeReadFile,
  executeWriteFile,
  toolRegistry,
} from "../../src/tools/index.ts";

let temporaryRoot: string;
let workspace: string;
let outside: string;

beforeEach(async () => {
  temporaryRoot = await mkdtemp(join(tmpdir(), "gapmeter-tools-"));
  workspace = join(temporaryRoot, "workspace");
  outside = join(temporaryRoot, "outside");
  await Promise.all([mkdir(workspace), mkdir(outside)]);
});

afterEach(async () => {
  await rm(temporaryRoot, { recursive: true, force: true });
});

async function expectToolFailure(promise: Promise<unknown>, code: string, failureClass?: ToolFailureClass): Promise<ToolExecutionError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ToolExecutionError);
    const failure = error as ToolExecutionError;
    expect(failure.code).toBe(code);
    if (failureClass !== undefined) expect(failure.failureClass).toBe(failureClass);
    expect(failure.hint?.length ?? 0).toBeGreaterThan(0);
    return failure;
  }
  throw new Error(`Expected ${code} tool failure`);
}

describe("v0.1 tool registry", () => {
  test("contains exactly the five frozen tools and emits JSON schemas", () => {
    expect(toolRegistry.names()).toEqual([...TOOL_NAMES]);
    expect(toolRegistry.schemas()).toHaveLength(5);
    for (const schema of toolRegistry.schemas()) {
      expect(schema.inputSchema.type).toBe("object");
      expect(schema.description.length).toBeGreaterThan(0);
    }
  });

  test("classifies zod argument failures without invoking a handler", async () => {
    await expectToolFailure(
      toolRegistry.execute("read_file", { path: "file.txt", limit: READ_FILE_MAX_BYTES + 1 }, { workspace }),
      "INVALID_TOOL_ARGUMENTS",
      "schema",
    );
    await expectToolFailure(toolRegistry.execute("sixth_tool", {}, { workspace }), "UNKNOWN_TOOL", "schema");
    await expectToolFailure(
      toolRegistry.execute("bash", { command: "printf ok", env: { SECRET_TOKEN: "nope" } }, { workspace }),
      "INVALID_TOOL_ARGUMENTS",
      "schema",
    );
  });
});

describe("workspace jail and filesystem tools", () => {
  test("rejects parent, outside absolute, and symlink traversal", async () => {
    const secret = join(outside, "secret.txt");
    await writeFile(secret, "secret", "utf8");
    await symlink(outside, join(workspace, "linked"));

    for (const path of ["../outside/secret.txt", secret, "linked/secret.txt"]) {
      const input = ReadFileInputSchema.parse({ path });
      const error = await expectToolFailure(executeReadFile(input, { workspace }), path.includes("linked") ? "SYMLINK_DENIED" : path.startsWith("../") ? "PARENT_PATH_DENIED" : "WORKSPACE_ESCAPE", "permission");
      expect(error.retriable).toBe(false);
    }

    await expectToolFailure(
      executeWriteFile({ path: "linked/new.txt", content: "escape" }, { workspace }),
      "SYMLINK_DENIED",
      "permission",
    );
    expect(await readFile(secret, "utf8")).toBe("secret");
  });

  test("reads byte windows with a hard 16 KiB cap", async () => {
    const source = "a".repeat(READ_FILE_MAX_BYTES + 1_000);
    const path = join(workspace, "large.txt");
    await writeFile(path, source, "utf8");

    const capped = await executeReadFile(ReadFileInputSchema.parse({ path: "large.txt" }), { workspace });
    expect(Buffer.byteLength(capped.output)).toBe(READ_FILE_MAX_BYTES);
    expect(capped.metadata?.truncated).toBe(true);
    expect(capped.metadata?.nextOffset).toBe(READ_FILE_MAX_BYTES);

    const window = await executeReadFile(ReadFileInputSchema.parse({ path, offset: 7, limit: 5 }), { workspace });
    expect(window.output).toBe("aaaaa");
    expect(window.metadata?.offset).toBe(7);
  });

  test("writes nested files and edits one unique exact match", async () => {
    const written = await executeWriteFile({ path: "nested/file.txt", content: "alpha\nbeta\n" }, { workspace });
    expect(written.output).toContain("nested/file.txt");
    expect(await readFile(join(workspace, "nested/file.txt"), "utf8")).toBe("alpha\nbeta\n");

    const edited = await executeEditFile(
      EditFileInputSchema.parse({ path: "nested/file.txt", old_text: "beta", new_text: "gamma" }),
      { workspace },
    );
    expect(edited.metadata?.replacements).toBe(1);
    expect(await readFile(join(workspace, "nested/file.txt"), "utf8")).toBe("alpha\ngamma\n");
  });

  test("edit refuses absent, duplicate, and overlapping matches", async () => {
    await writeFile(join(workspace, "duplicate.txt"), "one one", "utf8");
    await expectToolFailure(
      executeEditFile(EditFileInputSchema.parse({ path: "duplicate.txt", old_text: "missing", new_text: "x" }), { workspace }),
      "EDIT_MATCH_NOT_FOUND",
      "semantic",
    );
    await expectToolFailure(
      executeEditFile(EditFileInputSchema.parse({ path: "duplicate.txt", old_text: "one", new_text: "x" }), { workspace }),
      "EDIT_MATCH_NOT_UNIQUE",
      "semantic",
    );

    await writeFile(join(workspace, "overlap.txt"), "aaa", "utf8");
    await expectToolFailure(
      executeEditFile(EditFileInputSchema.parse({ path: "overlap.txt", old_text: "aa", new_text: "x" }), { workspace }),
      "EDIT_MATCH_NOT_UNIQUE",
      "semantic",
    );
  });
});

describe("bash containment-lite", () => {
  test("runs from the workspace with an allowlisted environment", async () => {
    const result = await executeBash(BashInputSchema.parse({ command: "printf '%s' \"$PWD\"", env: { LANG: "C" } }), { workspace });
    expect(result.output).toContain(workspace);
    expect(result.metadata?.exitCode).toBe(0);

    const discarded = await executeBash(
      BashInputSchema.parse({ command: "printf hidden >/dev/null; printf visible" }),
      { workspace },
    );
    expect(discarded.output).toContain("visible");
    expect(discarded.output).not.toContain("hidden");
  });

  test("denies privilege, destructive, network, parent, absolute, and symlink paths", async () => {
    await symlink(outside, join(workspace, "linked"));
    const cases: Array<[string, string]> = [
      ["sudo printf nope", "BASH_DENIED_SUDO"],
      ["rm -rf /", "BASH_DENIED_DESTRUCTIVE"],
      ["curl https://example.com", "BASH_DENIED_NETWORK"],
      ["printf x > ../outside/x", "BASH_PATH_DENIED"],
      ["printf x > /tmp/x", "WORKSPACE_ESCAPE"],
      ["printf x > linked/x", "SYMLINK_DENIED"],
    ];
    for (const [command, code] of cases) {
      await expectToolFailure(executeBash(BashInputSchema.parse({ command }), { workspace }), code, "permission");
    }
  });

  test("treats quoted heredoc payloads as data while checking surrounding shell commands", async () => {
    const pythonHeredoc = [
      "python3 << 'EOF'",
      "import re",
      "test_pattern = r'(?<![0-9a-zA-Z])test'",
      "test_strings = ['atest', ' test', '\\ttest']",
      "print([bool(re.search(test_pattern, value)) for value in test_strings])",
      "EOF",
    ].join("\n");

    const result = await executeBash(BashInputSchema.parse({ command: pythonHeredoc }), { workspace });
    expect(result.output).toContain("[False, True, True]");

    await expectToolFailure(
      executeBash(BashInputSchema.parse({ command: `${pythonHeredoc}\nprintf x > ../outside/x` }), { workspace }),
      "BASH_PATH_DENIED",
      "permission",
    );
    await expectToolFailure(
      executeBash(BashInputSchema.parse({ command: "cat <<EOF\n$(curl https://example.com)\nEOF" }), { workspace }),
      "BASH_DENIED_NETWORK",
      "permission",
    );
  });

  test("treats quoted leading-backslash grep patterns as regex data", async () => {
    await writeFile(join(workspace, "sample.scm"), "(- 4 1)\n", "utf8");
    const result = await executeBash(
      BashInputSchema.parse({ command: "grep -nE '\\(- [0-9]' sample.scm" }),
      { workspace },
    );
    expect(result.output).toContain("(- 4 1)");
  });

  test("treats multiline and oversized quoted interpreter source as data", async () => {
    const multilineProgram = [
      'python3 -c "',
      "print('MULTILINE_CODE_OK')",
      `# ${"x".repeat(300)}`,
      '"',
    ].join("\n");
    const multiline = await executeBash(
      BashInputSchema.parse({ command: multilineProgram }),
      { workspace },
    );
    expect(multiline.output).toContain("MULTILINE_CODE_OK");

    const oneLineProgram = `python3 -c "print('LONG_CODE_OK') # ${"y".repeat(300)}"`;
    const oneLine = await executeBash(
      BashInputSchema.parse({ command: oneLineProgram }),
      { workspace },
    );
    expect(oneLine.output).toContain("LONG_CODE_OK");

    await expectToolFailure(
      executeBash(
        BashInputSchema.parse({ command: `${multilineProgram}\nprintf x > ../outside/x` }),
        { workspace },
      ),
      "BASH_PATH_DENIED",
      "permission",
    );
  });

  test("tail-truncates combined output to 64 KiB", async () => {
    const result = await executeBash(BashInputSchema.parse({ command: "printf '%070000dTAIL' 0" }), { workspace });
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(BASH_OUTPUT_CAP_BYTES);
    expect(result.output).toStartWith("[output truncated;");
    expect(result.output).toEndWith("TAIL");
    expect(result.metadata?.outputTruncated).toBe(true);
  });

  test("classifies timeout and missing commands deterministically", async () => {
    await expectToolFailure(
      executeBash(BashInputSchema.parse({ command: "sleep 1", timeout_ms: 10 }), { workspace }),
      "BASH_TIMEOUT",
      "transient",
    );
    await expectToolFailure(
      executeBash(BashInputSchema.parse({ command: "definitely-not-a-gapmeter-command" }), { workspace }),
      "BASH_COMMAND_NOT_FOUND",
      "not_found",
    );
  });
});

describe("grep", () => {
  test("JavaScript fallback is stable, bounded, and does not follow symlinks", async () => {
    await Promise.all([
      writeFile(join(workspace, "b.txt"), "Needle B\n", "utf8"),
      writeFile(join(workspace, "a.txt"), "first\nneedle A\n", "utf8"),
      writeFile(join(outside, "secret.txt"), "needle outside\n", "utf8"),
    ]);
    await symlink(outside, join(workspace, "linked"));
    const jail = await WorkspaceJail.create(workspace);
    const result = await executeGrepJavaScript(
      GrepInputSchema.parse({ pattern: "needle", case_sensitive: false, max_results: 1 }),
      jail,
    );
    expect(result.lines).toEqual(["a.txt:2:1:needle A"]);
    expect(result.truncated).toBe(true);
    expect(result.lines.join("\n")).not.toContain("outside");
  });

  test("JavaScript fallback classifies invalid regular expressions as schema failures", async () => {
    await writeFile(join(workspace, "file.txt"), "text\n", "utf8");
    const jail = await WorkspaceJail.create(workspace);
    await expectToolFailure(
      executeGrepJavaScript(GrepInputSchema.parse({ pattern: "[" }), jail),
      "INVALID_GREP_PATTERN",
      "schema",
    );
  });

  test("registry search returns deterministic file, line, and column records", async () => {
    await Promise.all([
      writeFile(join(workspace, "z.txt"), "target\n", "utf8"),
      writeFile(join(workspace, "a.txt"), "no\ntarget\n", "utf8"),
    ]);
    const result = await toolRegistry.execute("grep", { pattern: "target" }, { workspace });
    expect(result.output.split("\n").slice(0, 2)).toEqual(["a.txt:2:1:target", "z.txt:1:1:target"]);
    expect(result.metadata?.engine === "ripgrep" || result.metadata?.engine === "javascript").toBe(true);
  });
});
