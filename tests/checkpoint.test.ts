import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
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

  test("does not expose inherited provider credentials to repository clean filters", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "credential-filter-workspace");
    const filterScript = join(workspace, "credential-filter.sh");
    const observedEnvironment = join(root, "filter-observed-api-key.txt");
    await mkdir(workspace);
    await git(workspace, ["init", "-b", "main"]);
    await Promise.all([
      writeFile(join(workspace, ".gitattributes"), "filtered.txt filter=credential-probe\n"),
      writeFile(join(workspace, "filtered.txt"), "initial\n"),
      writeFile(
        filterScript,
        [
          "#!/bin/sh",
          'if [ "${ANTHROPIC_API_KEY+x}" = "x" ]; then',
          `  printf '%s' "$ANTHROPIC_API_KEY" > ${shellQuote(observedEnvironment)}`,
          "else",
          `  printf '%s' 'unset' > ${shellQuote(observedEnvironment)}`,
          "fi",
          "cat",
          "",
        ].join("\n"),
      ),
    ]);
    await chmod(filterScript, 0o755);
    await git(workspace, ["config", "filter.credential-probe.clean", shellQuote(filterScript)]);
    await git(workspace, ["config", "filter.credential-probe.required", "true"]);
    await git(workspace, ["add", ".gitattributes", "credential-filter.sh", "filtered.txt"]);
    await git(workspace, ["commit", "-m", "credential filter fixture"]);
    await rm(observedEnvironment, { force: true });
    await writeFile(join(workspace, "filtered.txt"), "checkpoint content\n");

    const sentinel = "sentinel-anthropic-key-must-not-reach-git";
    const previousApiKey = Bun.env.ANTHROPIC_API_KEY;
    let checkpoint: Awaited<ReturnType<GitCheckpointManager["create"]>> | undefined;
    try {
      Bun.env.ANTHROPIC_API_KEY = sentinel;
      expect(Bun.env.ANTHROPIC_API_KEY).toBe(sentinel);
      const manager = new GitCheckpointManager({
        workspace,
        runId: createId(),
        dataDirectory: join(root, "data"),
      });
      checkpoint = await manager.create(7);

      // The observation file proves the repository-defined filter ran. Its
      // value proves the checkpoint subprocess did not inherit the secret.
      expect(await readFile(observedEnvironment, "utf8")).toBe("unset");
    } finally {
      if (previousApiKey === undefined) delete Bun.env.ANTHROPIC_API_KEY;
      else Bun.env.ANTHROPIC_API_KEY = previousApiKey;
    }

    expect(Bun.env.ANTHROPIC_API_KEY).toBe(previousApiKey);
    expect(checkpoint?.eventSeq).toBe(7);
    expect(await git(workspace, ["show", `${checkpoint?.gitCommit}:filtered.txt`])).toBe("checkpoint content");
  });
});
