import { mkdir, readdir, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";

export type WorkspacePreparationErrorCode =
  | "INVALID_WORKSPACE"
  | "WORKSPACE_NOT_DIRECTORY"
  | "WORKSPACE_NOT_GIT_REPOSITORY"
  | "WORKSPACE_NOT_GIT_ROOT"
  | "WORKSPACE_INITIALIZATION_REQUIRED"
  | "GIT_UNAVAILABLE"
  | "GIT_INIT_FAILED";

export class WorkspacePreparationError extends Error {
  readonly code: WorkspacePreparationErrorCode;

  constructor(message: string, code: WorkspacePreparationErrorCode, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkspacePreparationError";
    this.code = code;
  }
}

export interface PreparedWorkspace {
  /** Canonical absolute path to the workspace Git root. */
  workspace: string;
  /** True only when this call initialized the workspace repository. */
  initialized: boolean;
}

export interface PrepareWorkspaceOptions {
  /** Explicitly allow creation of a missing/empty workspace and `git init`. */
  initialize?: boolean;
}

interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const GIT_PROCESS_ENVIRONMENT = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"] as const;

function gitEnvironment(): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const name of GIT_PROCESS_ENVIRONMENT) {
    const value = Bun.env[name];
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

async function runGit(workspace: string, args: readonly string[]): Promise<GitResult> {
  let process: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    process = Bun.spawn(["git", ...args], {
      cwd: workspace,
      env: gitEnvironment(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (cause) {
    throw new WorkspacePreparationError(
      "Git is required to prepare a run workspace, but the git executable could not be started.",
      "GIT_UNAVAILABLE",
      { cause },
    );
  }

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function canonicalGitTopLevel(workspace: string): Promise<string | undefined> {
  const result = await runGit(workspace, ["rev-parse", "--show-toplevel"]);
  if (result.exitCode !== 0 || result.stdout.length === 0) return undefined;

  try {
    return await realpath(result.stdout);
  } catch (cause) {
    throw new WorkspacePreparationError(
      `Git reported a workspace root that cannot be resolved: ${result.stdout}`,
      "INVALID_WORKSPACE",
      { cause },
    );
  }
}

async function initializeWorkspace(workspace: string): Promise<void> {
  const result = await runGit(workspace, ["init", "--quiet", "-b", "main"]);
  if (result.exitCode !== 0) {
    throw new WorkspacePreparationError(
      `Could not initialize the run workspace as a Git repository: ${result.stderr || result.stdout || "git init failed"}`,
      "GIT_INIT_FAILED",
    );
  }

  const topLevel = await canonicalGitTopLevel(workspace);
  if (topLevel !== workspace) {
    throw new WorkspacePreparationError(
      "The initialized workspace did not resolve to its own Git repository root.",
      "GIT_INIT_FAILED",
    );
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

/**
 * Resolve a requested run workspace and enforce a dedicated Git boundary.
 *
 * With explicit initialization, missing and empty directories are initialized
 * on `main`. Existing nonempty directories are accepted only when they already
 * are the exact top-level of a working-tree repository. In particular, a
 * populated child of a parent repo is refused instead of silently treating the
 * parent as the agent workspace.
 */
export async function prepareWorkspace(
  requestedWorkspace: string,
  options: PrepareWorkspaceOptions = {},
): Promise<PreparedWorkspace> {
  const requestedPath = resolve(requestedWorkspace);
  let requestedStat;

  try {
    requestedStat = await stat(requestedPath);
  } catch (error) {
    if (!isMissing(error)) {
      throw new WorkspacePreparationError(`Could not inspect workspace: ${requestedPath}`, "INVALID_WORKSPACE", {
        cause: error,
      });
    }

    if (options.initialize !== true) {
      throw new WorkspacePreparationError(
        `Workspace does not exist; pass --init to create it: ${requestedPath}`,
        "WORKSPACE_INITIALIZATION_REQUIRED",
      );
    }

    try {
      await mkdir(requestedPath, { recursive: true });
      requestedStat = await stat(requestedPath);
    } catch (cause) {
      throw new WorkspacePreparationError(`Could not create workspace: ${requestedPath}`, "INVALID_WORKSPACE", {
        cause,
      });
    }
  }

  if (!requestedStat.isDirectory()) {
    throw new WorkspacePreparationError(`Run workspace is not a directory: ${requestedPath}`, "WORKSPACE_NOT_DIRECTORY");
  }

  let workspace: string;
  let entries: string[];
  try {
    [workspace, entries] = await Promise.all([realpath(requestedPath), readdir(requestedPath)]);
  } catch (cause) {
    throw new WorkspacePreparationError(`Could not resolve workspace: ${requestedPath}`, "INVALID_WORKSPACE", { cause });
  }

  if (entries.length === 0) {
    if (options.initialize !== true) {
      throw new WorkspacePreparationError(
        `Workspace is empty; pass --init to initialize Git: ${workspace}`,
        "WORKSPACE_INITIALIZATION_REQUIRED",
      );
    }
    await initializeWorkspace(workspace);
    return { workspace, initialized: true };
  }

  const topLevel = await canonicalGitTopLevel(workspace);
  if (topLevel === undefined) {
    throw new WorkspacePreparationError(
      `Existing nonempty workspace is not a Git repository: ${workspace}`,
      "WORKSPACE_NOT_GIT_REPOSITORY",
    );
  }
  if (topLevel !== workspace) {
    throw new WorkspacePreparationError(
      `Existing nonempty workspace is inside a different Git repository (${topLevel}): ${workspace}`,
      "WORKSPACE_NOT_GIT_ROOT",
    );
  }

  return { workspace, initialized: false };
}
