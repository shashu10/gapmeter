import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ChatRequest, ChatResponse, Engine } from "../src/engines/types.ts";
import { AgentRunner, WORKSPACE_PROGRESS_REQUIRED_STOP_REASON } from "../src/kernel/agent.ts";
import { ATOMIC_TOOL_EXCHANGE_STRATEGY } from "../src/kernel/context-assembly.ts";
import type { EventPayload, KernelEvent } from "../src/kernel/events.ts";
import { RunSession } from "../src/kernel/run.ts";
import { readTraceFile } from "../src/kernel/trace.ts";
import { WORKSPACE_PROGRESS_STRATEGY } from "../src/policies/orchestration.ts";
import { defineTool } from "../src/tools/types.ts";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function turnEnds(events: readonly KernelEvent[]): EventPayload<"turn.end">[] {
  return events
    .filter((event): event is KernelEvent<EventPayload<"turn.end">> => event.type === "turn.end")
    .map((event) => event.payload);
}

describe("workspace-progress orchestration", () => {
  test("rejects premature completion twice, forces write_file, then accepts completion after the write", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-orchestration-data-");
    const workspace = await temporaryDirectory("gapmeter-orchestration-workspace-");
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    const engine: Engine = {
      id: "orchestration-script",
      model: "orchestration-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        engineCalls += 1;
        if (engineCalls <= 2) {
          return {
            text: `Premature completion ${engineCalls}.`,
            usage: { inputTokens: 10, outputTokens: 2 },
            stopReason: "end_turn",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 3) {
          return {
            toolCalls: [
              {
                name: "write_file",
                argsJson: '{"path":"answer.txt","content":"persistent draft\\n"}',
                callId: "write-draft",
              },
            ],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: 3 },
          };
        }
        return {
          text: "The persistent deliverable is complete.",
          usage: { inputTokens: 10, outputTokens: 3 },
          stopReason: "end_turn",
          raw: { turn: 4 },
        };
      },
    };

    const inspectTool = defineTool({
      name: "inspect",
      description: "Inspect without changing the workspace.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({}).strict(),
      execute: async () => ({ output: "inspected" }),
    });
    const writeTool = defineTool({
      name: "write_file",
      description: "Write a persistent workspace file.",
      sideEffect: "workspace",
      progressRole: "direct_workspace_write",
      inputSchema: z.object({ path: z.string(), content: z.string() }).strict(),
      execute: async (input, context) => {
        await writeFile(join(context.workspace, input.path), input.content, "utf8");
        return { output: `Wrote ${input.path}` };
      },
    });
    const session = await RunSession.create({
      dataDirectory,
      instruction: "Create answer.txt.",
      engine: engine.id,
      model: engine.model,
      workspace,
    });

    const run = await new AgentRunner({
      session,
      engine,
      tools: [inspectTool, writeTool],
      workspace,
      system: "Create the requested workspace deliverable.",
      instruction: "Create answer.txt.",
      params: { maxTokens: 1_000 },
      maxTurns: 6,
      context: {
        strategy: ATOMIC_TOOL_EXCHANGE_STRATEGY,
        budgetTokens: 100_000,
        preserveRecentTurns: 2,
        staleToolResultTurns: 1,
        charsPerToken: 3.6,
      },
      orchestration: {
        strategy: WORKSPACE_PROGRESS_STRATEGY,
        completionRequiresWorkspaceChange: true,
        draftAfterNoProgressTurns: 2,
        draftAtUsdPct: 1,
        finalizeAtUsdPct: 1,
        reserveTurns: 0,
        maxFinalizationInterventions: 3,
        draftMaxTokens: 256,
        finalizeMaxTokens: 128,
      },
    }).run();

    expect(run).toMatchObject({
      status: "completed",
      turns: 4,
      text: "The persistent deliverable is complete.",
    });
    expect(engineCalls).toBe(4);
    expect(await readFile(join(workspace, "answer.txt"), "utf8")).toBe("persistent draft\n");

    expect(requests[0]?.tools.map((tool) => tool.name)).toEqual(["inspect", "write_file"]);
    expect(requests[1]?.tools.map((tool) => tool.name)).toEqual(["inspect", "write_file"]);
    expect(requests[2]?.tools.map((tool) => tool.name)).toEqual(["write_file"]);
    expect(requests[2]?.params).toMatchObject({
      maxTokens: 256,
      toolChoice: { name: "write_file" },
    });
    expect(JSON.stringify(requests[2]?.messages)).toContain("Premature completion 1");
    expect(JSON.stringify(requests[2]?.messages)).toContain("Premature completion 2");
    expect(JSON.stringify(requests[2]?.messages)).toContain("Harness rejected completion");
    expect(requests[3]?.params.toolChoice).toBeUndefined();

    const ends = turnEnds(await readTraceFile(session.writer.path));
    expect(ends.map((event) => event.stopReason)).toEqual([
      WORKSPACE_PROGRESS_REQUIRED_STOP_REASON,
      WORKSPACE_PROGRESS_REQUIRED_STOP_REASON,
      "tool_use",
      "end_turn",
    ]);
    expect(ends[0]).toMatchObject({
      workspaceDiffersFromBaseline: false,
      consecutiveNoProgressTurns: 1,
    });
    expect(ends[1]).toMatchObject({
      workspaceDiffersFromBaseline: false,
      consecutiveNoProgressTurns: 2,
    });
    expect(ends[2]).toMatchObject({
      workspaceChanged: true,
      workspaceDiffersFromBaseline: true,
      consecutiveNoProgressTurns: 0,
    });
  });
});
