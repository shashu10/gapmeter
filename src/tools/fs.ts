import { constants } from "node:fs";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { WorkspaceJail } from "./sandbox.ts";
import { defineTool, ToolExecutionError, toToolExecutionError, type ToolExecutionContext, type ToolResult } from "./types.ts";

export const READ_FILE_MAX_BYTES = 16 * 1024;

const ToolPathSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine((value) => !value.includes("\0"), { message: "Path must not contain NUL bytes" })
  .describe("Workspace-relative path (an absolute path is accepted only when it is inside the workspace).");

export const ReadFileInputSchema = z
  .object({
    path: ToolPathSchema,
    offset: z.number().int().nonnegative().default(0).describe("Byte offset at which reading begins."),
    limit: z
      .number()
      .int()
      .positive()
      .max(READ_FILE_MAX_BYTES)
      .default(READ_FILE_MAX_BYTES)
      .describe("Maximum UTF-8 source bytes to return (hard-capped at 16 KiB)."),
  })
  .strict();

export const WriteFileInputSchema = z
  .object({
    path: ToolPathSchema,
    content: z.string().describe("Complete UTF-8 file contents."),
  })
  .strict();

export const EditFileInputSchema = z
  .object({
    path: ToolPathSchema,
    old_text: z.string().min(1).describe("Exact text that must occur exactly once."),
    new_text: z.string().describe("Replacement text."),
  })
  .strict();

export type ReadFileInput = z.output<typeof ReadFileInputSchema>;
export type WriteFileInput = z.output<typeof WriteFileInputSchema>;
export type EditFileInput = z.output<typeof EditFileInputSchema>;

async function requireRegularFile(path: string): Promise<void> {
  const info = await stat(path);
  if (!info.isFile()) {
    throw new ToolExecutionError(`Expected a regular file: ${path}`, {
      failureClass: "semantic",
      code: "NOT_A_FILE",
      hint: "Choose a regular file rather than a directory or special filesystem entry.",
    });
  }
}

export async function executeReadFile(input: ReadFileInput, context: ToolExecutionContext): Promise<ToolResult> {
  try {
    const jail = await WorkspaceJail.create(context.workspace);
    const path = await jail.resolveExisting(input.path);
    await requireRegularFile(path);

    const info = await stat(path);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.allocUnsafe(input.limit);
      const { bytesRead } = await handle.read(buffer, 0, input.limit, input.offset);
      const truncated = info.size > input.offset + bytesRead;
      return {
        output: buffer.subarray(0, bytesRead).toString("utf8"),
        metadata: {
          path: jail.relativePath(path),
          offset: input.offset,
          bytesRead,
          truncated,
          nextOffset: truncated ? input.offset + bytesRead : undefined,
        },
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw toToolExecutionError(error);
  }
}

async function atomicWrite(path: string, content: string, jail: WorkspaceJail): Promise<number> {
  const parent = dirname(path);
  await jail.resolveForWrite(parent);
  await mkdir(parent, { recursive: true });

  // Recheck after mkdir so a pre-existing symlink cannot hide in a newly reached component.
  await jail.resolveForWrite(path);

  let mode = 0o666;
  try {
    const existing = await stat(path);
    if (!existing.isFile()) {
      throw new ToolExecutionError(`Expected a regular file: ${path}`, {
        failureClass: "semantic",
        code: "NOT_A_FILE",
        hint: "Choose a regular file rather than a directory or special filesystem entry.",
      });
    }
    mode = existing.mode & 0o777;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  const tempPath = join(parent, `.gapmeter-${basename(path)}-${randomUUID()}.tmp`);
  const handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  let closed = false;
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    closed = true;
    await rename(tempPath, path);
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
  return Buffer.byteLength(content, "utf8");
}

export async function executeWriteFile(input: WriteFileInput, context: ToolExecutionContext): Promise<ToolResult> {
  try {
    const jail = await WorkspaceJail.create(context.workspace);
    const path = await jail.resolveForWrite(input.path);
    const bytesWritten = await atomicWrite(path, input.content, jail);
    return {
      output: `Wrote ${bytesWritten} bytes to ${jail.relativePath(path)}`,
      metadata: { path: jail.relativePath(path), bytesWritten },
    };
  } catch (error) {
    throw toToolExecutionError(error);
  }
}

export async function executeEditFile(input: EditFileInput, context: ToolExecutionContext): Promise<ToolResult> {
  try {
    const jail = await WorkspaceJail.create(context.workspace);
    const path = await jail.resolveExisting(input.path);
    await requireRegularFile(path);
    const source = await readFile(path, "utf8");
    const first = source.indexOf(input.old_text);
    if (first === -1) {
      throw new ToolExecutionError(`Exact edit text was not found in ${jail.relativePath(path)}`, {
        failureClass: "semantic",
        code: "EDIT_MATCH_NOT_FOUND",
        hint: "Read the current file and retry with an exact, unchanged source fragment.",
      });
    }
    if (source.indexOf(input.old_text, first + 1) !== -1) {
      throw new ToolExecutionError(`Exact edit text is not unique in ${jail.relativePath(path)}`, {
        failureClass: "semantic",
        code: "EDIT_MATCH_NOT_UNIQUE",
        hint: "Include more surrounding text so the exact match identifies one location.",
      });
    }

    const updated = source.slice(0, first) + input.new_text + source.slice(first + input.old_text.length);
    const bytesWritten = await atomicWrite(path, updated, jail);
    return {
      output: `Edited ${jail.relativePath(path)} (1 exact match)`,
      metadata: { path: jail.relativePath(path), replacements: 1, bytesWritten },
    };
  } catch (error) {
    throw toToolExecutionError(error);
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

export const readFileTool = defineTool({
  name: "read_file",
  description: "Read up to 16 KiB from a UTF-8 file inside the workspace.",
  sideEffect: "none",
  progressRole: "none",
  inputSchema: ReadFileInputSchema,
  execute: executeReadFile,
});

export const writeFileTool = defineTool({
  name: "write_file",
  description: "Write complete UTF-8 contents to a file inside the workspace.",
  sideEffect: "workspace",
  progressRole: "direct_workspace_write",
  inputSchema: WriteFileInputSchema,
  execute: executeWriteFile,
});

export const editFileTool = defineTool({
  name: "edit_file",
  description: "Replace one unique exact text match in a workspace file.",
  sideEffect: "workspace",
  progressRole: "direct_workspace_write",
  inputSchema: EditFileInputSchema,
  execute: executeEditFile,
});
