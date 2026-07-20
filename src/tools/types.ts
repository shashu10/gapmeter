import { z } from "zod";

export const ToolFailureClassSchema = z.enum([
  "schema",
  "transient",
  "permission",
  "not_found",
  "semantic",
  "budget",
]);

export type ToolFailureClass = z.infer<typeof ToolFailureClassSchema>;

export const ToolSideEffectSchema = z.enum(["none", "workspace", "external"]);
export type ToolSideEffect = z.infer<typeof ToolSideEffectSchema>;

export const ToolProgressRoleSchema = z.enum([
  "none",
  "possible_workspace_write",
  "direct_workspace_write",
]);
export type ToolProgressRole = z.infer<typeof ToolProgressRoleSchema>;

export const ToolFailureSchema = z.object({
  failureClass: ToolFailureClassSchema,
  code: z.string().min(1),
  message: z.string(),
  retriable: z.boolean(),
  hint: z.string().min(1).optional(),
  output: z.string().optional(),
});

export type ToolFailure = z.infer<typeof ToolFailureSchema>;

export interface ToolExecutionContext {
  /** The only directory in which a v0.1 tool may operate. */
  readonly workspace: string;
  readonly signal?: AbortSignal;
  /** Network-capable shell commands are denied unless the caller opts in. */
  readonly allowNetwork?: boolean;
}

export interface ToolResult {
  readonly output: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly sideEffect: ToolSideEffect;
  /** How strongly this tool can be used to force a persistent draft. */
  readonly progressRole?: ToolProgressRole;
  readonly inputSchema: z.ZodType<unknown>;
  execute(input: unknown, context: ToolExecutionContext): Promise<ToolResult>;
}

interface TypedToolDefinition<Schema extends z.ZodType> {
  readonly name: string;
  readonly description: string;
  readonly sideEffect: ToolSideEffect;
  readonly progressRole?: ToolProgressRole;
  readonly inputSchema: Schema;
  execute(input: z.output<Schema>, context: ToolExecutionContext): Promise<ToolResult>;
}

/** Preserve schema-derived input types while exposing a heterogeneous registry shape. */
export function defineTool<const Schema extends z.ZodType>(definition: TypedToolDefinition<Schema>): ToolDefinition {
  return {
    ...definition,
    execute: (input, context) => definition.execute(input as z.output<Schema>, context),
  };
}

export interface ToolExecutionErrorOptions {
  readonly failureClass: ToolFailureClass;
  readonly code: string;
  readonly retriable?: boolean;
  readonly hint?: string;
  readonly output?: string;
  readonly cause?: unknown;
}

/**
 * A stable bridge from tool failures to `tool.error` trace events.
 *
 * The class intentionally carries only the deterministic v0.1 failure taxonomy;
 * policy code can consume it without parsing prose or platform-specific errno text.
 */
export class ToolExecutionError extends Error {
  readonly failureClass: ToolFailureClass;
  readonly code: string;
  readonly retriable: boolean;
  readonly hint?: string;
  readonly output?: string;

  constructor(message: string, options: ToolExecutionErrorOptions) {
    super(message, { cause: options.cause });
    this.name = "ToolExecutionError";
    this.failureClass = options.failureClass;
    this.code = options.code;
    this.retriable = options.retriable ?? false;
    this.hint = options.hint;
    this.output = options.output;
  }

  toFailure(): ToolFailure {
    return ToolFailureSchema.parse({
      failureClass: this.failureClass,
      code: this.code,
      message: this.message,
      retriable: this.retriable,
      hint: this.hint,
      output: this.output,
    });
  }
}

function systemErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function schemaFailure(error: z.ZodError): ToolExecutionError {
  const issues = error.issues.map((issue) => {
    const path = issue.path.length === 0 ? "arguments" : issue.path.join(".");
    return `${path}: ${issue.message}`;
  });
  return new ToolExecutionError(`Invalid tool arguments: ${issues.join("; ")}`, {
    failureClass: "schema",
    code: "INVALID_TOOL_ARGUMENTS",
    hint: "Correct the named arguments to match the tool schema before retrying.",
    cause: error,
  });
}

/** Normalize host errors without depending on locale-specific error messages. */
export function toToolExecutionError(
  error: unknown,
  fallback: Pick<ToolExecutionErrorOptions, "failureClass" | "code" | "hint"> = {
    failureClass: "semantic",
    code: "TOOL_EXECUTION_FAILED",
    hint: "Inspect the tool arguments and choose a different operation if needed.",
  },
): ToolExecutionError {
  if (error instanceof ToolExecutionError) return error;
  if (error instanceof z.ZodError) return schemaFailure(error);

  const code = systemErrorCode(error);
  const message = error instanceof Error ? error.message : String(error);

  if (code === "ENOENT" || code === "ENOTDIR") {
    return new ToolExecutionError(message, {
      failureClass: "not_found",
      code,
      hint: "Verify that the workspace-relative path or executable exists.",
      cause: error,
    });
  }
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    return new ToolExecutionError(message, {
      failureClass: "permission",
      code,
      hint: "Use a writable path inside the workspace; do not bypass the workspace jail.",
      cause: error,
    });
  }
  if (code === "ETIMEDOUT" || code === "ECONNRESET" || code === "EAGAIN" || code === "EBUSY") {
    return new ToolExecutionError(message, {
      failureClass: "transient",
      code,
      retriable: true,
      hint: "Retry with bounded backoff if the run budget permits it.",
      cause: error,
    });
  }

  return new ToolExecutionError(message, { ...fallback, cause: error });
}
