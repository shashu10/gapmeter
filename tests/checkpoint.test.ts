import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitCheckpointManager } from "../src/kernel/checkpoint.ts";
import { createId } from "../src/kernel/id.ts";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "gapmeter-checkpoint-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function git(workspace: string, args: string[]): Promise<string> {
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
  const [stdout, stderr, code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trim();
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("GitCheckpointManager", () => {
  test("creates immutable commits without touching the user's branch or index", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    await git(workspace, ["init", "-b", "main"]);
    await writeFile(join(workspace, "answer.txt"), "initial\n");
    await git(workspace, ["add", "answer.txt"]);
    await git(workspace, ["commit", "-m", "initial"]);

    await writeFile(join(workspace, "answer.txt"), "checkpoint one\n");
    const manager = new GitCheckpointManager({ workspace, runId: createId(), dataDirectory: join(root, "data") });
    const first = await manager.create(1);

    expect(await git(workspace, ["symbolic-ref", "--short", "HEAD"])).toBe("main");
    expect(await git(workspace, ["diff", "--cached", "--name-only"])).toBe("");
    expect(await git(workspace, ["diff", "--name-only"])).toBe("answer.txt");

    await writeFile(join(workspace, "answer.txt"), "checkpoint two\n");
    const second = await manager.create(2);
    expect(second.gitCommit).not.toBe(first.gitCommit);

    const restored = join(root, "restored-first");
    await manager.restoreToNewWorktree(first, restored);
    expect(await readFile(join(restored, "answer.txt"), "utf8")).toBe("checkpoint one\n");
    expect(await readFile(join(workspace, "answer.txt"), "utf8")).toBe("checkpoint two\n");
  });
});
