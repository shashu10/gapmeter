import { z } from "zod";
import { bashTool } from "./bash.ts";
import { editFileTool, readFileTool, writeFileTool } from "./fs.ts";
import { grepTool } from "./grep.ts";
import {
  schemaFailure,
  ToolExecutionError,
  toToolExecutionError,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
} from "./types.ts";

export const TOOL_NAMES = ["bash", "read_file", "write_file", "edit_file", "grep"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export interface ToolSchemaDescriptor {
  readonly name: ToolName;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const V01_TOOLS = [bashTool, readFileTool, writeFileTool, editFileTool, grepTool] as const;

export class ToolRegistry {
  readonly #tools: ReadonlyMap<string, ToolDefinition>;

  constructor(definitions: readonly ToolDefinition[] = V01_TOOLS) {
    const tools = new Map<string, ToolDefinition>();
    for (const definition of definitions) {
      if (tools.has(definition.name)) throw new Error(`Duplicate tool definition: ${definition.name}`);
      tools.set(definition.name, definition);
    }
    this.#tools = tools;
  }

  names(): readonly string[] {
    return [...this.#tools.keys()];
  }

  definitions(): readonly ToolDefinition[] {
    return [...this.#tools.values()];
  }

  get(name: string): ToolDefinition | undefined {
    return this.#tools.get(name);
  }

  schemas(): readonly ToolSchemaDescriptor[] {
    return this.definitions().map((definition) => ({
      name: definition.name as ToolName,
      description: definition.description,
      inputSchema: z.toJSONSchema(definition.inputSchema) as Record<string, unknown>,
    }));
  }

  async execute(name: string, unknownArgs: unknown, context: ToolExecutionContext): Promise<ToolResult> {
    const definition = this.#tools.get(name);
    if (definition === undefined) {
      throw new ToolExecutionError(`Unknown tool: ${name}`, {
        failureClass: "schema",
        code: "UNKNOWN_TOOL",
        hint: `Choose one of: ${this.names().join(", ")}.`,
      });
    }

    let input: unknown;
    try {
      input = definition.inputSchema.parse(unknownArgs);
    } catch (error) {
      if (error instanceof z.ZodError) throw schemaFailure(error);
      throw error;
    }

    try {
      return await definition.execute(input, context);
    } catch (error) {
      throw toToolExecutionError(error);
    }
  }
}

/** The frozen v0.1 registry: adding a sixth tool is a scope change. */
export const toolRegistry = new ToolRegistry(V01_TOOLS);

if (toolRegistry.names().length !== TOOL_NAMES.length || TOOL_NAMES.some((name) => toolRegistry.get(name) === undefined)) {
  throw new Error("The v0.1 tool registry must contain exactly bash, read_file, write_file, edit_file, and grep");
}
