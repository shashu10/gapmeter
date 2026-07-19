import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { ToolExecutionError, toToolExecutionError } from "./types.ts";

const DOT_DOT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

function isContainedBy(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function pathFailure(message: string, code: string): ToolExecutionError {
  return new ToolExecutionError(message, {
    failureClass: "permission",
    code,
    hint: "Use a path beneath the workspace and remove parent-directory or symlink traversal.",
  });
}

/**
 * Resolves direct filesystem-tool paths against one canonical workspace.
 *
 * Every existing component is checked with `lstat`, so a symlink is rejected
 * even when its eventual target happens to point back into the workspace. This
 * intentionally favors a small, auditable boundary over symlink convenience.
 */
export class WorkspaceJail {
  readonly root: string;
  readonly #requestedRoot: string;

  private constructor(root: string, requestedRoot: string) {
    this.root = root;
    this.#requestedRoot = requestedRoot;
  }

  static async create(workspace: string): Promise<WorkspaceJail> {
    try {
      const requestedRoot = resolve(workspace);
      const root = await realpath(requestedRoot);
      const info = await stat(root);
      if (!info.isDirectory()) {
        throw new ToolExecutionError(`Workspace is not a directory: ${workspace}`, {
          failureClass: "semantic",
          code: "WORKSPACE_NOT_DIRECTORY",
          hint: "Pass an existing directory as the tool workspace.",
        });
      }
      return new WorkspaceJail(root, requestedRoot);
    } catch (error) {
      throw toToolExecutionError(error, {
        failureClass: "semantic",
        code: "INVALID_WORKSPACE",
        hint: "Pass an existing directory as the tool workspace.",
      });
    }
  }

  /** Perform lexical validation before touching the filesystem. */
  resolveLexical(userPath: string): string {
    if (userPath.length === 0) {
      throw new ToolExecutionError("Path must not be empty", {
        failureClass: "schema",
        code: "EMPTY_PATH",
        hint: "Provide a workspace-relative path.",
      });
    }
    if (userPath.includes("\0")) {
      throw new ToolExecutionError("Path contains a NUL byte", {
        failureClass: "schema",
        code: "INVALID_PATH",
        hint: "Provide a plain filesystem path without control bytes.",
      });
    }
    if (DOT_DOT_SEGMENT.test(userPath)) {
      throw pathFailure(`Parent-directory traversal is not allowed: ${userPath}`, "PARENT_PATH_DENIED");
    }
    if (win32.isAbsolute(userPath) && !isAbsolute(userPath)) {
      throw pathFailure(`Foreign absolute paths are not allowed: ${userPath}`, "ABSOLUTE_PATH_DENIED");
    }

    const requestedPath = resolve(this.#requestedRoot, userPath);
    // On macOS, for example, /var is a system symlink to /private/var. Map an
    // absolute path expressed through the caller's workspace spelling onto the
    // canonical root before applying containment checks.
    const candidate = isContainedBy(this.#requestedRoot, requestedPath)
      ? resolve(this.root, relative(this.#requestedRoot, requestedPath))
      : resolve(this.root, userPath);
    if (!isContainedBy(this.root, candidate)) {
      throw pathFailure(`Path escapes the workspace: ${userPath}`, "WORKSPACE_ESCAPE");
    }
    return candidate;
  }

  async resolveExisting(userPath: string): Promise<string> {
    const candidate = this.resolveLexical(userPath);
    await this.assertNoSymlinkComponents(candidate, false);
    try {
      const canonical = await realpath(candidate);
      if (!isContainedBy(this.root, canonical)) {
        throw pathFailure(`Resolved path escapes the workspace: ${userPath}`, "WORKSPACE_ESCAPE");
      }
      return canonical;
    } catch (error) {
      throw toToolExecutionError(error);
    }
  }

  async resolveForWrite(userPath: string): Promise<string> {
    const candidate = this.resolveLexical(userPath);
    await this.assertNoSymlinkComponents(candidate, true);
    return candidate;
  }

  relativePath(absolutePath: string): string {
    if (!isContainedBy(this.root, absolutePath)) {
      throw pathFailure(`Path escapes the workspace: ${absolutePath}`, "WORKSPACE_ESCAPE");
    }
    const value = relative(this.root, absolutePath);
    return value === "" ? "." : value.split(sep).join("/");
  }

  private async assertNoSymlinkComponents(candidate: string, allowMissingTail: boolean): Promise<void> {
    const rel = relative(this.root, candidate);
    if (rel === "") return;

    let current = this.root;
    for (const component of rel.split(sep)) {
      current = resolve(current, component);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink()) {
          throw pathFailure(`Symbolic-link traversal is not allowed: ${this.relativePath(current)}`, "SYMLINK_DENIED");
        }
        const canonical = await realpath(current);
        if (!isContainedBy(this.root, canonical)) {
          throw pathFailure(`Resolved path escapes the workspace: ${current}`, "WORKSPACE_ESCAPE");
        }
      } catch (error) {
        if (allowMissingTail && isMissing(error)) return;
        throw toToolExecutionError(error);
      }
    }
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}
