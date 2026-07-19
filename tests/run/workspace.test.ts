import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  WorkspacePreparationError,
  prepareWorkspace,
} from "../../src/run/workspace.ts";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "gapmeter-run-workspace-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function git(workspace: string, args: readonly string[]): Promise<string> {
  const process = Bun.spawn(["git", ...args], {
    cwd: workspace,
    env: {
      ...Bun.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) throw new Error(stderr || stdout);
  return stdout.trim();
}

async function expectPreparationFailure(
  promise: Promise<unknown>,
  code: WorkspacePreparationError["code"],
): Promise<WorkspacePreparationError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(WorkspacePreparationError);
    expect((error as WorkspacePreparationError).code).toBe(code);
    return error as WorkspacePreparationError;
  }
  throw new Error(`Expected workspace preparation to fail with ${code}`);
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("prepareWorkspace", () => {
  test("creates a missing directory as an independent main-branch repository", async () => {
    const root = await temporaryDirectory();
    const parent = join(root, "parent");
    await mkdir(parent);
    await git(parent, ["init", "-b", "main"]);
    await writeFile(join(parent, "parent.txt"), "parent\n");
    await git(parent, ["add", "parent.txt"]);
    await git(parent, ["commit", "-m", "parent"]);
    const parentHead = await git(parent, ["rev-parse", "HEAD"]);
    const parentConfig = await readFile(join(parent, ".git", "config"), "utf8");

    const requested = join(parent, "new", "workspace");
    const prepared = await prepareWorkspace(requested, { initialize: true });

    expect(prepared).toEqual({ workspace: await realpath(resolve(requested)), initialized: true });
    expect(await git(prepared.workspace, ["rev-parse", "--show-toplevel"])).toBe(prepared.workspace);
    expect(await git(prepared.workspace, ["symbolic-ref", "--short", "HEAD"])).toBe("main");
    expect(await git(parent, ["rev-parse", "HEAD"])).toBe(parentHead);
    expect(await readFile(join(parent, ".git", "config"), "utf8")).toBe(parentConfig);
  });

  test("initializes an existing empty directory and resolves symlink spelling", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    const alias = join(root, "alias");
    await mkdir(workspace);
    await symlink(workspace, alias);

    const prepared = await prepareWorkspace(alias, { initialize: true });

    const canonicalWorkspace = await realpath(workspace);
    expect(prepared).toEqual({ workspace: canonicalWorkspace, initialized: true });
    expect(await realpath(await git(workspace, ["rev-parse", "--show-toplevel"]))).toBe(canonicalWorkspace);
  });

  test("accepts an existing repository only at its exact top-level", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    await git(workspace, ["init", "-b", "main"]);
    await writeFile(join(workspace, "file.txt"), "content\n");

    await expect(prepareWorkspace(workspace)).resolves.toEqual({ workspace: await realpath(workspace), initialized: false });
  });

  test("requires explicit initialization for missing and empty workspaces", async () => {
    const root = await temporaryDirectory();
    const missing = join(root, "missing");
    const empty = join(root, "empty");
    await mkdir(empty);

    await expectPreparationFailure(prepareWorkspace(missing), "WORKSPACE_INITIALIZATION_REQUIRED");
    await expectPreparationFailure(prepareWorkspace(empty), "WORKSPACE_INITIALIZATION_REQUIRED");
    await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(empty, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("refuses a populated child of another repository without adding nested Git metadata", async () => {
    const root = await temporaryDirectory();
    const parent = join(root, "parent");
    const child = join(parent, "child");
    await mkdir(child, { recursive: true });
    await git(parent, ["init", "-b", "main"]);
    await writeFile(join(child, "keep.txt"), "keep\n");
    await git(parent, ["add", "child/keep.txt"]);
    await git(parent, ["commit", "-m", "parent"]);
    const parentHead = await git(parent, ["rev-parse", "HEAD"]);
    const parentConfig = await readFile(join(parent, ".git", "config"), "utf8");

    const failure = await expectPreparationFailure(prepareWorkspace(child), "WORKSPACE_NOT_GIT_ROOT");

    expect(failure.message).toContain(parent);
    expect(await stat(join(child, "keep.txt"))).toBeTruthy();
    await expect(stat(join(child, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(parent, ["rev-parse", "HEAD"])).toBe(parentHead);
    expect(await readFile(join(parent, ".git", "config"), "utf8")).toBe(parentConfig);
  });

  test("refuses a populated non-repository and a file path", async () => {
    const root = await temporaryDirectory();
    const populated = join(root, "populated");
    const file = join(root, "file.txt");
    await mkdir(populated);
    await Promise.all([
      writeFile(join(populated, "keep.txt"), "keep\n"),
      writeFile(file, "not a directory\n"),
    ]);

    await expectPreparationFailure(prepareWorkspace(populated), "WORKSPACE_NOT_GIT_REPOSITORY");
    await expectPreparationFailure(prepareWorkspace(file), "WORKSPACE_NOT_DIRECTORY");
    await expect(stat(join(populated, "keep.txt"))).resolves.toBeTruthy();
    await expect(stat(join(populated, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
