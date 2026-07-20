import { lstat, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createId } from "./id.ts";

interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const GIT_PROCESS_ENVIRONMENT = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"] as const;

function gitEnvironment(overrides: Record<string, string | undefined>): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const name of GIT_PROCESS_ENVIRONMENT) {
    const value = Bun.env[name];
    if (value !== undefined) environment[name] = value;
  }
  return { ...environment, ...overrides };
}

async function runGit(workspace: string, args: readonly string[], env: Record<string, string | undefined> = {}): Promise<GitResult> {
  const process = Bun.spawn(["git", ...args], {
    cwd: workspace,
    // Do not expose provider credentials to Git filters or hooks. Repository
    // selectors are also excluded; only explicit private-index and author
    // overrides from this module are admitted.
    env: gitEnvironment(env),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function requireGit(workspace: string, args: readonly string[], env: Record<string, string | undefined> = {}): Promise<string> {
  const result = await runGit(workspace, args, env);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args[0] ?? "command"} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

async function resolveCommit(workspace: string, revision: string): Promise<string | undefined> {
  const result = await runGit(workspace, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
  return result.exitCode === 0 ? result.stdout : undefined;
}

export interface Checkpoint {
  eventSeq: number;
  gitCommit: string;
  gitRef: string;
  /** Git tree fingerprint used to distinguish real workspace progress from no-op tools. */
  gitTree?: string;
}

/** A source of immutable workspace checkpoints for a run. */
export interface CheckpointProvider {
  readonly runId: string;
  create(eventSeq: number): Promise<Checkpoint>;
}

export class GitCheckpointManager implements CheckpointProvider {
  readonly workspace: string;
  readonly runId: string;
  readonly ref: string;
  readonly #indexDirectory: string;

  constructor(options: { workspace: string; runId: string; dataDirectory: string }) {
    this.workspace = options.workspace;
    this.runId = options.runId;
    this.ref = `refs/gapmeter/${options.runId}`;
    this.#indexDirectory = join(options.dataDirectory, "indexes");
  }

  async create(eventSeq: number): Promise<Checkpoint> {
    if (!Number.isSafeInteger(eventSeq) || eventSeq < 0) {
      throw new RangeError("Checkpoint eventSeq must be a non-negative integer");
    }
    await requireGit(this.workspace, ["rev-parse", "--show-toplevel"]);
    await mkdir(this.#indexDirectory, { recursive: true });

    const indexPath = join(this.#indexDirectory, `${this.runId}-${createId()}.index`);
    const indexEnv = { GIT_INDEX_FILE: indexPath };
    const previous = await resolveCommit(this.workspace, this.ref);
    const head = previous ?? (await resolveCommit(this.workspace, "HEAD"));

    try {
      if (head === undefined) {
        await requireGit(this.workspace, ["read-tree", "--empty"], indexEnv);
      } else {
        await requireGit(this.workspace, ["read-tree", head], indexEnv);
      }
      await requireGit(this.workspace, ["add", "-A", "--", "."], indexEnv);
      const tree = await requireGit(this.workspace, ["write-tree"], indexEnv);

      const parentArgs = head === undefined ? [] : ["-p", head];
      const commit = await requireGit(
        this.workspace,
        ["commit-tree", tree, ...parentArgs, "-m", `gapmeter checkpoint ${this.runId}@${eventSeq}`],
        {
          GIT_AUTHOR_NAME: "Gapmeter",
          GIT_AUTHOR_EMAIL: "checkpoint@gapmeter.local",
          GIT_COMMITTER_NAME: "Gapmeter",
          GIT_COMMITTER_EMAIL: "checkpoint@gapmeter.local",
        },
      );

      if (previous === undefined) {
        await requireGit(this.workspace, ["update-ref", this.ref, commit]);
      } else {
        await requireGit(this.workspace, ["update-ref", this.ref, commit, previous]);
      }

      return { eventSeq, gitCommit: commit, gitRef: this.ref, gitTree: tree };
    } finally {
      await rm(indexPath, { force: true }).catch(() => undefined);
      await rm(`${indexPath}.lock`, { force: true }).catch(() => undefined);
    }
  }

  async restoreToNewWorktree(checkpoint: Checkpoint, targetDirectory: string): Promise<void> {
    try {
      await lstat(targetDirectory);
      throw new Error(`Refusing to restore into existing path: ${targetDirectory}`);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }

    await mkdir(dirname(targetDirectory), { recursive: true });
    await requireGit(this.workspace, ["worktree", "add", "--detach", targetDirectory, checkpoint.gitCommit]);
  }
}
