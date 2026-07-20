import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ChatRequest, ChatResponse, Engine, Msg } from "../src/engines/types.ts";
import {
  AgentRunner,
  EMPTY_COMPLETION_RETRY_FEEDBACK,
  EMPTY_COMPLETION_RETRY_STOP_REASON,
  EMPTY_COMPLETION_RESPONSE_REASON,
  EMPTY_COMPLETION_RESPONSE_STOP_REASON,
  FINAL_RESPONSE_RESERVED_STOP_REASON,
  OUTPUT_LIMIT_REASON,
  RESPONSE_ONLY_TOOL_CALL_REASON,
  RESPONSE_ONLY_TOOL_CALL_STOP_REASON,
  WORKSPACE_PROGRESS_REQUIRED_STOP_REASON,
} from "../src/kernel/agent.ts";
import { ATOMIC_TOOL_EXCHANGE_STRATEGY } from "../src/kernel/context-assembly.ts";
import type { EventPayload, KernelEvent } from "../src/kernel/events.ts";
import { replayDeterministically } from "../src/kernel/replay.ts";
import { RunSession } from "../src/kernel/run.ts";
import { readTraceFile, semanticEvent } from "../src/kernel/trace.ts";
import {
  LEGACY_WORKSPACE_PROGRESS_STRATEGY,
  VALIDATION_FINALIZATION_V2_STRATEGY,
  WORKSPACE_PROGRESS_STRATEGY,
  WorkspaceProgressOrchestrationPolicy,
  type OrchestrationPolicyContext,
  type WorkspaceProgressConfig,
} from "../src/policies/orchestration.ts";
import { EMPTY_TRACE_READER } from "../src/policies/types.ts";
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

function v2Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    strategy: VALIDATION_FINALIZATION_V2_STRATEGY,
    completionRequiresWorkspaceChange: true,
    draftAfterNoProgressTurns: 2,
    draftAtUsdPct: 1,
    finalizeAtUsdPct: 1,
    reserveTurns: 0,
    maxFinalizationInterventions: 3,
    draftMaxTokens: 256,
    finalizeMaxTokens: 128,
    validationTurnsAfterMutation: 1,
    finalResponseMaxTokens: 64,
    ...overrides,
  };
}

function v3Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v2Config(),
    strategy: WORKSPACE_PROGRESS_STRATEGY,
    validationMaxTokens: 128,
    validationFailureRetries: 2,
    emptyCompletionRetries: 1,
    ...overrides,
  };
}

function policyContext(overrides: Partial<OrchestrationPolicyContext> = {}): OrchestrationPolicyContext {
  return {
    turn: 2,
    maxTurns: 8,
    runUsd: 0,
    maxUsd: 1,
    consecutiveNoProgressTurns: 0,
    consecutiveValidationFailureTurns: 0,
    finalizationInterventions: 0,
    workspaceDiffersFromBaseline: true,
    baseMaxTokens: 1_000,
    tools: [
      { name: "inspect", progressRole: "none" },
      { name: "write_file", progressRole: "direct_workspace_write" },
    ],
    ...overrides,
  };
}

async function runEmptyCompletionScenario(
  finalResponses: readonly ChatResponse[],
  orchestration: WorkspaceProgressConfig = v3Config(),
) {
  const dataDirectory = await temporaryDirectory("gapmeter-empty-completion-data-");
  const replayDataDirectory = await temporaryDirectory("gapmeter-empty-completion-replay-");
  const workspace = await temporaryDirectory("gapmeter-empty-completion-workspace-");
  const counters = { engineCalls: 0, liveToolCalls: 0 };
  const requests: ChatRequest[] = [];
  const engine: Engine = {
    id: "empty-completion-script",
    model: "empty-completion-script-1",
    async chat(request): Promise<ChatResponse> {
      requests.push(request);
      counters.engineCalls += 1;
      if (counters.engineCalls === 1) {
        return {
          toolCalls: [{
            name: "write_file",
            argsJson: '{"path":"answer.txt","content":"done\\n"}',
            callId: "write-answer",
          }],
          usage: { inputTokens: 10, outputTokens: 3 },
          stopReason: "tool_use",
          raw: { turn: counters.engineCalls },
        };
      }
      if (counters.engineCalls === 2) {
        return {
          toolCalls: [{ name: "inspect", argsJson: "{}", callId: "inspect-answer" }],
          usage: { inputTokens: 10, outputTokens: 2 },
          stopReason: "tool_use",
          raw: { turn: counters.engineCalls },
        };
      }
      if (counters.engineCalls === 3) {
        return {
          text: "Ready.",
          usage: { inputTokens: 10, outputTokens: 2 },
          stopReason: "end_turn",
          raw: { turn: counters.engineCalls },
        };
      }
      const response = finalResponses[counters.engineCalls - 4] ?? finalResponses.at(-1);
      if (response === undefined) throw new Error("Missing scripted final response");
      return response;
    },
  };
  const inspectTool = defineTool({
    name: "inspect",
    description: "Inspect the deliverable.",
    sideEffect: "none",
    progressRole: "none",
    inputSchema: z.object({}).strict(),
    execute: async () => {
      counters.liveToolCalls += 1;
      return { output: "looks good" };
    },
  });
  const writeTool = defineTool({
    name: "write_file",
    description: "Write a persistent workspace file.",
    sideEffect: "workspace",
    progressRole: "direct_workspace_write",
    inputSchema: z.object({ path: z.string(), content: z.string() }).strict(),
    execute: async (input, context) => {
      counters.liveToolCalls += 1;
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
    resolvedConfig: {
      params: { maxTokens: 1_000 },
      limits: { maxTurns: 6 },
      orchestration,
    },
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
    orchestration,
  }).run();

  return {
    counters,
    replayDataDirectory,
    requests,
    run,
    session,
    tools: [inspectTool, writeTool] as const,
  };
}

describe("workspace-progress orchestration policy", () => {
  test("requires the v2 validation and final-response bounds while accepting legacy config", () => {
    expect(() => new WorkspaceProgressOrchestrationPolicy({
      ...v2Config(),
      validationTurnsAfterMutation: undefined,
    })).toThrow("validationTurnsAfterMutation must be a non-negative integer for v2");
    expect(() => new WorkspaceProgressOrchestrationPolicy({
      ...v2Config(),
      validationTurnsAfterMutation: -1,
    })).toThrow("validationTurnsAfterMutation must be a non-negative integer for v2");
    expect(() => new WorkspaceProgressOrchestrationPolicy({
      ...v2Config(),
      finalResponseMaxTokens: 0,
    })).toThrow("finalResponseMaxTokens must be a positive integer for v2");
    expect(() => new WorkspaceProgressOrchestrationPolicy({
      ...v3Config(),
      validationMaxTokens: undefined,
    })).toThrow("validationMaxTokens must be a positive integer for v3");
    expect(() => new WorkspaceProgressOrchestrationPolicy({
      ...v3Config(),
      validationFailureRetries: -1,
    })).toThrow("validationFailureRetries must be a non-negative integer for v3");
    expect(() => new WorkspaceProgressOrchestrationPolicy({
      ...v3Config(),
      emptyCompletionRetries: -1,
    })).toThrow("emptyCompletionRetries must be a non-negative integer for v3");

    expect(() => new WorkspaceProgressOrchestrationPolicy({
      strategy: LEGACY_WORKSPACE_PROGRESS_STRATEGY,
      completionRequiresWorkspaceChange: true,
      draftAfterNoProgressTurns: 2,
      draftAtUsdPct: 1,
      finalizeAtUsdPct: 1,
      reserveTurns: 0,
      maxFinalizationInterventions: 3,
      draftMaxTokens: 256,
      finalizeMaxTokens: 128,
    })).not.toThrow();
  });

  test("moves a changed tree through validate, finalize, and a tool-free final response", () => {
    const policy = new WorkspaceProgressOrchestrationPolicy(v2Config());

    const validate = policy.decide(policyContext({ consecutiveNoProgressTurns: 0 }), EMPTY_TRACE_READER);
    expect(validate).toMatchObject({
      action: "continue",
      phase: "validate",
      reason: "post_mutation_validation",
      requestMaxTokens: 128,
      toolMode: "auto",
      validationTurnsRemaining: 1,
      finalResponseReserved: false,
      deferTextCompletionToFinalResponse: true,
      rejectTextCompletion: false,
      countsAsFinalizationIntervention: false,
    });
    expect(validate.offeredToolNames).toBeUndefined();
    expect(validate.toolChoice).toBeUndefined();

    const finalize = policy.decide(policyContext({ consecutiveNoProgressTurns: 1 }), EMPTY_TRACE_READER);
    expect(finalize).toMatchObject({
      action: "continue",
      phase: "finalize",
      reason: "validation_complete",
      requestMaxTokens: 128,
      toolMode: "auto",
      validationTurnsRemaining: 0,
      finalResponseReserved: false,
      deferTextCompletionToFinalResponse: true,
      rejectTextCompletion: false,
      countsAsFinalizationIntervention: false,
    });

    const finalResponse = policy.decide(
      policyContext({ consecutiveNoProgressTurns: 2 }),
      EMPTY_TRACE_READER,
    );
    expect(finalResponse).toMatchObject({
      action: "continue",
      phase: "final_response",
      reason: "final_response_reserve",
      requestMaxTokens: 64,
      offeredToolNames: [],
      toolChoice: "none",
      toolMode: "none",
      validationTurnsRemaining: 0,
      finalResponseReserved: true,
      deferTextCompletionToFinalResponse: false,
      rejectTextCompletion: false,
      countsAsFinalizationIntervention: false,
    });
  });

  test("audits requested deliverables before accepting an auxiliary workspace change", () => {
    const policy = new WorkspaceProgressOrchestrationPolicy(v3Config());

    const validate = policy.decide(
      policyContext({ consecutiveNoProgressTurns: 0 }),
      EMPTY_TRACE_READER,
    );
    expect(validate.control).toContain(
      "re-read the original task and verify each explicitly requested deliverable exists at its requested path",
    );
    expect(validate.control).toContain(
      "Scratch files, self-authored tests, and other auxiliary artifacts do not satisfy a deliverable requirement.",
    );
    expect(validate.control).toContain("exact expected values, types, shapes, and ordering");
    expect(validate.control).toContain("script that only prints observations does not count");

    const finalize = policy.decide(
      policyContext({ consecutiveNoProgressTurns: 1 }),
      EMPTY_TRACE_READER,
    );
    expect(finalize.control).toContain(
      "reconcile the final workspace against the original task",
    );
    expect(finalize.control).toContain(
      "Do not count a scratch file, self-authored test, or other auxiliary artifact as a requested deliverable.",
    );
  });

  test("reserves the literal last turn for the final response after a workspace mutation", () => {
    const decision = new WorkspaceProgressOrchestrationPolicy(v2Config()).decide(
      policyContext({ turn: 8, maxTurns: 8, consecutiveNoProgressTurns: 0 }),
      EMPTY_TRACE_READER,
    );

    expect(decision).toMatchObject({
      phase: "final_response",
      reason: "final_response_reserve",
      offeredToolNames: [],
      toolChoice: "none",
      toolMode: "none",
      validationTurnsRemaining: 1,
      finalResponseReserved: true,
    });
  });

  test("v3 reserves one additional tool-free turn for an empty-completion retry", () => {
    const policy = new WorkspaceProgressOrchestrationPolicy(v3Config());
    const firstAttempt = policy.decide(
      policyContext({ turn: 7, maxTurns: 8, consecutiveNoProgressTurns: 0 }),
      EMPTY_TRACE_READER,
    );
    expect(firstAttempt).toMatchObject({
      phase: "final_response",
      reason: "final_response_reserve",
      toolMode: "none",
      emptyCompletionRetriesRemaining: 1,
    });

    const retry = policy.decide(
      policyContext({
        turn: 8,
        maxTurns: 8,
        consecutiveNoProgressTurns: 1,
        emptyCompletionRetriesUsed: 1,
      }),
      EMPTY_TRACE_READER,
    );
    expect(retry).toMatchObject({
      phase: "final_response",
      reason: "final_response_reserve",
      toolMode: "none",
      emptyCompletionRetriesRemaining: 0,
    });

    const legacyBound = new WorkspaceProgressOrchestrationPolicy(
      v3Config({ emptyCompletionRetries: undefined }),
    ).decide(
      policyContext({ turn: 7, maxTurns: 8, consecutiveNoProgressTurns: 0 }),
      EMPTY_TRACE_READER,
    );
    expect(legacyBound.phase).toBe("validate");
  });

  test("preserves post-mutation validation inside ordinary turn and budget reserves", () => {
    const decision = new WorkspaceProgressOrchestrationPolicy(v2Config({
      draftAtUsdPct: 0.25,
      finalizeAtUsdPct: 0.5,
      reserveTurns: 8,
    })).decide(
      policyContext({ runUsd: 1, maxUsd: 1, consecutiveNoProgressTurns: 0 }),
      EMPTY_TRACE_READER,
    );

    expect(decision).toMatchObject({
      phase: "validate",
      reason: "post_mutation_validation",
      validationTurnsRemaining: 1,
      finalResponseReserved: false,
    });
  });

  test("forces a direct workspace write on the last turn when no artifact exists", () => {
    const decision = new WorkspaceProgressOrchestrationPolicy(v2Config()).decide(
      policyContext({
        turn: 8,
        maxTurns: 8,
        consecutiveNoProgressTurns: 0,
        workspaceDiffersFromBaseline: false,
      }),
      EMPTY_TRACE_READER,
    );

    expect(decision).toMatchObject({
      phase: "finalize",
      reason: "turn_reserve",
      requestMaxTokens: 128,
      offeredToolNames: ["write_file"],
      toolChoice: { name: "write_file" },
      toolMode: "direct_write_required",
      finalResponseReserved: false,
      rejectTextCompletion: true,
      countsAsFinalizationIntervention: true,
    });
  });

  test("preserves the exact legacy no-progress decision shape and control", () => {
    const policy = new WorkspaceProgressOrchestrationPolicy({
      strategy: LEGACY_WORKSPACE_PROGRESS_STRATEGY,
      completionRequiresWorkspaceChange: true,
      draftAfterNoProgressTurns: 2,
      draftAtUsdPct: 1,
      finalizeAtUsdPct: 1,
      reserveTurns: 0,
      maxFinalizationInterventions: 3,
      draftMaxTokens: 256,
      finalizeMaxTokens: 128,
    });

    expect(policy.decide(policyContext({
      turn: 3,
      maxTurns: 6,
      consecutiveNoProgressTurns: 2,
      workspaceDiffersFromBaseline: false,
    }), EMPTY_TRACE_READER)).toEqual({
      action: "continue",
      phase: "draft_required",
      reason: "no_progress",
      control: "Turn 3 of 6; 4 request(s) remain including this one. Spend recorded: $0.000000 of $1.00. Persistent workspace change from the run baseline: no.\nFINALIZATION REQUIRED: stop scratch-only investigation and create or update the smallest viable requested deliverable in the workspace now. Use the forced write tool for the actual deliverable, not a disposable test file; validation can follow after a persistent draft exists.",
      requestMaxTokens: 256,
      offeredToolNames: ["write_file"],
      toolChoice: { name: "write_file" },
      rejectTextCompletion: true,
      countsAsFinalizationIntervention: true,
    });
  });

  test("v3 retries failed validation without consuming its success allowance", () => {
    const policy = new WorkspaceProgressOrchestrationPolicy(v3Config());
    const retry = policy.decide(policyContext({
      consecutiveNoProgressTurns: 0,
      consecutiveValidationFailureTurns: 1,
    }), EMPTY_TRACE_READER);

    expect(retry).toMatchObject({
      action: "continue",
      phase: "validate",
      reason: "validation_failure_retry",
      requestMaxTokens: 128,
      toolChoice: "required",
      toolMode: "validation_required",
      validationTurnsRemaining: 1,
      validationFailureRetriesRemaining: 2,
      preserveValidationOnToolFailure: true,
      rejectTruncatedToolCalls: true,
      requireNonEmptyTextCompletion: false,
    });
    expect(retry.control).toContain("prior validation produced no successful tool result");

    const exhausted = policy.decide(policyContext({
      consecutiveNoProgressTurns: 0,
      consecutiveValidationFailureTurns: 3,
    }), EMPTY_TRACE_READER);
    expect(exhausted).toMatchObject({
      action: "halt",
      phase: "validate",
      reason: "validation_failure_exhausted",
      validationTurnsRemaining: 1,
      validationFailureRetriesRemaining: 0,
    });
    expect(exhausted.haltReason).toContain("3 consecutive turns");
  });
});

describe("workspace-progress orchestration", () => {
  test("forces a draft, then routes validation text through a tool-free completion turn", async () => {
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
        strategy: VALIDATION_FINALIZATION_V2_STRATEGY,
        completionRequiresWorkspaceChange: true,
        draftAfterNoProgressTurns: 2,
        draftAtUsdPct: 1,
        finalizeAtUsdPct: 1,
        reserveTurns: 0,
        maxFinalizationInterventions: 3,
        draftMaxTokens: 256,
        finalizeMaxTokens: 128,
        validationTurnsAfterMutation: 1,
        finalResponseMaxTokens: 64,
      },
    }).run();

    expect(run).toMatchObject({
      status: "completed",
      turns: 5,
      text: "The persistent deliverable is complete.",
    });
    expect(engineCalls).toBe(5);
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
    expect(requests[3]?.params.maxTokens).toBe(128);
    expect(requests[3]?.params.toolChoice).toBeUndefined();
    expect(requests[4]?.tools).toEqual([]);
    expect(requests[4]?.params).toMatchObject({ maxTokens: 64, toolChoice: "none" });

    const events = await readTraceFile(session.writer.path);
    const modelRequests = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect(modelRequests.map((event) => event.payload.orchestration?.phase)).toEqual([
      "work",
      "work",
      "draft_required",
      "validate",
      "final_response",
    ]);
    expect(modelRequests[3]?.payload.orchestration).toMatchObject({
      reason: "post_mutation_validation",
      toolMode: "auto",
      validationTurnsRemaining: 1,
      finalResponseReserved: false,
      deferTextCompletionToFinalResponse: true,
    });

    const ends = turnEnds(events);
    expect(ends.map((event) => event.stopReason)).toEqual([
      WORKSPACE_PROGRESS_REQUIRED_STOP_REASON,
      WORKSPACE_PROGRESS_REQUIRED_STOP_REASON,
      "tool_use",
      FINAL_RESPONSE_RESERVED_STOP_REASON,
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

  test("deterministically replays correction, validation, finalization, and tool-free response", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-orchestration-v2-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-orchestration-v2-replay-");
    const workspace = await temporaryDirectory("gapmeter-orchestration-v2-workspace-");
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const engine: Engine = {
      id: "orchestration-v2-script",
      model: "orchestration-v2-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        engineCalls += 1;
        if (engineCalls === 1 || engineCalls === 3) {
          return {
            toolCalls: [{
              name: "write_file",
              argsJson: JSON.stringify({
                path: "answer.txt",
                content: engineCalls === 1 ? "draft\n" : "corrected\n",
              }),
              callId: `write-${engineCalls}`,
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls <= 5) {
          return {
            toolCalls: [{ name: "inspect", argsJson: "{}", callId: `inspect-${engineCalls}` }],
            usage: { inputTokens: 10, outputTokens: 2 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        return {
          text: "Created and validated answer.txt.",
          usage: { inputTokens: 10, outputTokens: 4 },
          stopReason: "end_turn",
          raw: { turn: engineCalls },
        };
      },
    };

    const inspectTool = defineTool({
      name: "inspect",
      description: "Inspect without changing the workspace.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({}).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "inspected" };
      },
    });
    const writeTool = defineTool({
      name: "write_file",
      description: "Write a persistent workspace file.",
      sideEffect: "workspace",
      progressRole: "direct_workspace_write",
      inputSchema: z.object({ path: z.string(), content: z.string() }).strict(),
      execute: async (input, context) => {
        liveToolCalls += 1;
        await writeFile(join(context.workspace, input.path), input.content, "utf8");
        return { output: `Wrote ${input.path}` };
      },
    });
    const context = {
      strategy: ATOMIC_TOOL_EXCHANGE_STRATEGY,
      budgetTokens: 100_000,
      preserveRecentTurns: 2,
      staleToolResultTurns: 1,
      charsPerToken: 3.6,
    } as const;
    const orchestration = v2Config();
    const session = await RunSession.create({
      dataDirectory,
      instruction: "Create and validate answer.txt.",
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 8 },
        context,
        orchestration,
      },
    });

    const run = await new AgentRunner({
      session,
      engine,
      tools: [inspectTool, writeTool],
      workspace,
      system: "Create and validate the requested workspace deliverable.",
      instruction: "Create and validate answer.txt.",
      params: { maxTokens: 1_000 },
      maxTurns: 8,
      context,
      orchestration,
    }).run();

    expect(run).toMatchObject({
      status: "completed",
      turns: 6,
      text: "Created and validated answer.txt.",
    });
    expect(engineCalls).toBe(6);
    expect(liveToolCalls).toBe(5);
    expect(await readFile(join(workspace, "answer.txt"), "utf8")).toBe("corrected\n");
    expect(requests.map((request) => request.tools.map((tool) => tool.name))).toEqual([
      ["inspect", "write_file"],
      ["inspect", "write_file"],
      ["inspect", "write_file"],
      ["inspect", "write_file"],
      ["inspect", "write_file"],
      [],
    ]);
    expect(requests[5]?.params).toMatchObject({ maxTokens: 64, toolChoice: "none" });

    const events = await readTraceFile(session.writer.path);
    const modelRequests = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect(modelRequests.map((event) => event.payload.orchestration?.phase)).toEqual([
      "work",
      "validate",
      "finalize",
      "validate",
      "finalize",
      "final_response",
    ]);
    expect(modelRequests[5]?.payload.orchestration).toMatchObject({
      reason: "final_response_reserve",
      toolMode: "none",
      validationTurnsRemaining: 0,
      finalResponseReserved: true,
      toolChoice: "none",
      requestMaxTokens: 64,
    });
    expect(turnEnds(events).map((event) => event.consecutiveNoProgressTurns)).toEqual([
      0,
      1,
      0,
      1,
      2,
      2,
    ]);

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools: [inspectTool, writeTool],
    });
    expect(replay.run).toMatchObject({
      status: "completed",
      turns: 6,
      text: "Created and validated answer.txt.",
    });
    expect(engineCalls).toBe(6);
    expect(liveToolCalls).toBe(5);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("rejects and replays a provider tool call during the response-only turn without executing it", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-response-only-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-response-only-replay-");
    const workspace = await temporaryDirectory("gapmeter-response-only-workspace-");
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const engine: Engine = {
      id: "response-only-tool-script",
      model: "response-only-tool-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        engineCalls += 1;
        if (engineCalls === 1) {
          return {
            toolCalls: [{
              name: "write_file",
              argsJson: '{"path":"answer.txt","content":"draft\\n"}',
              callId: "initial-write",
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls <= 3) {
          return {
            toolCalls: [{ name: "inspect", argsJson: "{}", callId: `inspect-${engineCalls}` }],
            usage: { inputTokens: 10, outputTokens: 2 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        return {
          toolCalls: [{
            name: "write_file",
            argsJson: '{"path":"answer.txt","content":"must not execute\\n"}',
            callId: "forbidden-response-only-write",
          }],
          usage: { inputTokens: 10, outputTokens: 3 },
          stopReason: "tool_use",
          raw: { turn: engineCalls },
        };
      },
    };
    const inspectTool = defineTool({
      name: "inspect",
      description: "Inspect without changing the workspace.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({}).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "inspected" };
      },
    });
    const writeTool = defineTool({
      name: "write_file",
      description: "Write a persistent workspace file.",
      sideEffect: "workspace",
      progressRole: "direct_workspace_write",
      inputSchema: z.object({ path: z.string(), content: z.string() }).strict(),
      execute: async (input, context) => {
        liveToolCalls += 1;
        await writeFile(join(context.workspace, input.path), input.content, "utf8");
        return { output: `Wrote ${input.path}` };
      },
    });
    const context = {
      strategy: ATOMIC_TOOL_EXCHANGE_STRATEGY,
      budgetTokens: 100_000,
      preserveRecentTurns: 2,
      staleToolResultTurns: 1,
      charsPerToken: 3.6,
    } as const;
    const orchestration = v2Config();
    const session = await RunSession.create({
      dataDirectory,
      instruction: "Create and validate answer.txt.",
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 8 },
        context,
        orchestration,
      },
    });

    const run = await new AgentRunner({
      session,
      engine,
      tools: [inspectTool, writeTool],
      workspace,
      system: "Create and validate the requested workspace deliverable.",
      instruction: "Create and validate answer.txt.",
      params: { maxTokens: 1_000 },
      maxTurns: 8,
      context,
      orchestration,
    }).run();

    expect(run).toMatchObject({ status: "aborted", turns: 4 });
    expect(engineCalls).toBe(4);
    expect(liveToolCalls).toBe(3);
    expect(await readFile(join(workspace, "answer.txt"), "utf8")).toBe("draft\n");
    expect(requests[3]?.tools).toEqual([]);
    expect(requests[3]?.params).toMatchObject({ maxTokens: 64, toolChoice: "none" });

    const events = await readTraceFile(session.writer.path);
    const modelRequests = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect(modelRequests.map((event) => event.payload.orchestration?.phase)).toEqual([
      "work",
      "validate",
      "finalize",
      "final_response",
    ]);
    expect(events.filter((event) => event.type === "tool.call")).toHaveLength(3);
    expect(turnEnds(events).at(-1)?.stopReason).toBe(RESPONSE_ONLY_TOOL_CALL_STOP_REASON);
    const runEnds = events.filter(
      (event): event is KernelEvent<EventPayload<"run.end">> => event.type === "run.end",
    );
    expect(runEnds.at(-1)?.payload).toEqual({
      status: "aborted",
      reason: RESPONSE_ONLY_TOOL_CALL_REASON,
    });

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools: [inspectTool, writeTool],
    });
    expect(replay.run).toMatchObject({ status: "aborted", turns: 4 });
    expect(engineCalls).toBe(4);
    expect(liveToolCalls).toBe(3);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("rejects a response-only tool stop even when the provider parsed no calls", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-response-signal-data-");
    const workspace = await temporaryDirectory("gapmeter-response-signal-workspace-");
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const engine: Engine = {
      id: "response-only-signal-script",
      model: "response-only-signal-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        engineCalls += 1;
        if (engineCalls === 1) {
          return {
            toolCalls: [{
              name: "write_file",
              argsJson: '{"path":"answer.txt","content":"draft\\n"}',
              callId: "initial-write",
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_calls",
            raw: { turn: engineCalls },
          };
        }
        return {
          text: "Malformed provider tool response.",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 3 },
          stopReason: "tool_calls",
          raw: { turn: engineCalls },
        };
      },
    };
    const writeTool = defineTool({
      name: "write_file",
      description: "Write a persistent workspace file.",
      sideEffect: "workspace",
      progressRole: "direct_workspace_write",
      inputSchema: z.object({ path: z.string(), content: z.string() }).strict(),
      execute: async (input, context) => {
        liveToolCalls += 1;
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
      tools: [writeTool],
      workspace,
      system: "Create the requested workspace deliverable.",
      instruction: "Create answer.txt.",
      params: { maxTokens: 1_000 },
      maxTurns: 2,
      orchestration: v2Config(),
    }).run();

    expect(run).toMatchObject({ status: "aborted", turns: 2 });
    expect(engineCalls).toBe(2);
    expect(liveToolCalls).toBe(1);
    expect(await readFile(join(workspace, "answer.txt"), "utf8")).toBe("draft\n");
    expect(requests[1]?.tools).toEqual([]);
    expect(requests[1]?.params).toMatchObject({ maxTokens: 64, toolChoice: "none" });

    const events = await readTraceFile(session.writer.path);
    expect(events.filter((event) => event.type === "tool.call")).toHaveLength(1);
    expect(turnEnds(events).at(-1)?.stopReason).toBe(RESPONSE_ONLY_TOOL_CALL_STOP_REASON);
    const runEnds = events.filter(
      (event): event is KernelEvent<EventPayload<"run.end">> => event.type === "run.end",
    );
    expect(runEnds.at(-1)?.payload).toEqual({
      status: "aborted",
      reason: RESPONSE_ONLY_TOOL_CALL_REASON,
    });
  });

  test("v3 quarantines a truncated validation call, repairs it, and replays exactly", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-validation-repair-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-validation-repair-replay-");
    const workspace = await temporaryDirectory("gapmeter-validation-repair-workspace-");
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    let validationExecutions = 0;
    const engine: Engine = {
      id: "validation-repair-script",
      model: "validation-repair-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        engineCalls += 1;
        if (engineCalls === 1 || engineCalls === 3) {
          return {
            toolCalls: [{
              name: "write_file",
              argsJson: JSON.stringify({
                path: "answer.txt",
                content: engineCalls === 1 ? "draft\n" : "corrected\n",
              }),
              callId: `write-${engineCalls}`,
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 2) {
          return {
            toolCalls: [{
              name: "validate",
              argsJson: '{"command":"must not execute"}',
              callId: "truncated-validation",
            }],
            usage: { inputTokens: 10, outputTokens: 128 },
            stopReason: "max_tokens",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 4) {
          return {
            toolCalls: [{
              name: "validate",
              argsJson: '{"command":"check corrected answer"}',
              callId: "successful-validation",
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        return {
          text: engineCalls === 5 ? "Ready to report." : "Created and validated answer.txt.",
          usage: { inputTokens: 10, outputTokens: 4 },
          stopReason: "end_turn",
          raw: { turn: engineCalls },
        };
      },
    };
    const validateTool = defineTool({
      name: "validate",
      description: "Run a bounded validation.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async () => {
        liveToolCalls += 1;
        validationExecutions += 1;
        return { output: "validation passed" };
      },
    });
    const writeTool = defineTool({
      name: "write_file",
      description: "Write a persistent workspace file.",
      sideEffect: "workspace",
      progressRole: "direct_workspace_write",
      inputSchema: z.object({ path: z.string(), content: z.string() }).strict(),
      execute: async (input, context) => {
        liveToolCalls += 1;
        await writeFile(join(context.workspace, input.path), input.content, "utf8");
        return { output: `Wrote ${input.path}` };
      },
    });
    const orchestration = v3Config();
    const session = await RunSession.create({
      dataDirectory,
      instruction: "Create and validate answer.txt.",
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 7 },
        orchestration,
      },
    });

    const run = await new AgentRunner({
      session,
      engine,
      tools: [validateTool, writeTool],
      workspace,
      system: "Create and validate the requested workspace deliverable.",
      instruction: "Create and validate answer.txt.",
      params: { maxTokens: 1_000 },
      maxTurns: 7,
      orchestration,
    }).run();

    expect(run).toEqual({
      runId: session.id,
      status: "completed",
      turns: 6,
      text: "Created and validated answer.txt.",
    });
    expect(engineCalls).toBe(6);
    expect(liveToolCalls).toBe(3);
    expect(validationExecutions).toBe(1);
    expect(await readFile(join(workspace, "answer.txt"), "utf8")).toBe("corrected\n");
    expect(requests[1]?.params).toMatchObject({ maxTokens: 128, toolChoice: "required" });
    expect(requests[2]?.params).toMatchObject({ maxTokens: 128, toolChoice: "required" });
    expect(requests[5]?.tools).toEqual([]);
    expect(requests[5]?.params).toMatchObject({ maxTokens: 64, toolChoice: "none" });

    const events = await readTraceFile(session.writer.path);
    const modelRequests = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect(modelRequests.map((event) => event.payload.orchestration?.phase)).toEqual([
      "work",
      "validate",
      "validate",
      "validate",
      "finalize",
      "final_response",
    ]);
    expect(modelRequests[2]?.payload.orchestration).toMatchObject({
      reason: "validation_failure_retry",
      consecutiveNoProgressTurns: 0,
      consecutiveValidationFailureTurns: 1,
      validationFailureRetriesRemaining: 2,
    });
    const errors = events.filter(
      (event): event is KernelEvent<EventPayload<"tool.error">> => event.type === "tool.error",
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]?.payload).toMatchObject({
      callId: "truncated-validation",
      code: "TRUNCATED_MODEL_TOOL_CALL",
      retriable: true,
    });
    expect(turnEnds(events).map((event) => ({
      noProgress: event.consecutiveNoProgressTurns,
      validationFailures: event.consecutiveValidationFailureTurns,
    }))).toEqual([
      { noProgress: 0, validationFailures: 0 },
      { noProgress: 0, validationFailures: 1 },
      { noProgress: 0, validationFailures: 0 },
      { noProgress: 1, validationFailures: 0 },
      { noProgress: 2, validationFailures: 0 },
      { noProgress: 2, validationFailures: 0 },
    ]);

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools: [validateTool, writeTool],
    });
    expect(replay.run).toMatchObject({
      status: run.status,
      turns: run.turns,
      text: run.text,
    });
    expect(engineCalls).toBe(6);
    expect(liveToolCalls).toBe(3);
    expect(validationExecutions).toBe(1);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v3 retries one empty reserved completion and replays the recovery", async () => {
    const scenario = await runEmptyCompletionScenario([
      {
        text: "",
        assistantMessage: {
          role: "assistant",
          content: [{ type: "text", text: "" }],
          providerData: {
            anthropic: {
              content: [
                { type: "thinking", thinking: "", signature: "signed-empty-thinking" },
                { type: "text", text: "" },
              ],
            },
          },
        },
        usage: { inputTokens: 10, outputTokens: 1 },
        stopReason: "end_turn",
        raw: { final: "empty" },
      },
      {
        text: "Created and validated answer.txt.",
        usage: { inputTokens: 10, outputTokens: 3 },
        stopReason: "end_turn",
        raw: { final: "complete" },
      },
    ]);

    expect(scenario.run).toMatchObject({
      status: "completed",
      turns: 5,
      text: "Created and validated answer.txt.",
    });
    expect(scenario.counters).toEqual({ engineCalls: 5, liveToolCalls: 2 });
    expect(scenario.requests[3]?.tools).toEqual([]);
    expect(scenario.requests[4]?.tools).toEqual([]);
    expect(scenario.requests[4]?.messages.at(-1)).toEqual({
      role: "user",
      content: EMPTY_COMPLETION_RETRY_FEEDBACK,
    });
    expect(scenario.requests[4]?.messages.at(-2)?.providerData).toEqual({
      anthropic: {
        content: [
          { type: "thinking", thinking: "", signature: "signed-empty-thinking" },
          { type: "text", text: "" },
        ],
      },
    });

    const events = await readTraceFile(scenario.session.writer.path);
    const finalTurns = turnEnds(events).slice(-2);
    expect(finalTurns[0]).toMatchObject({
      stopReason: EMPTY_COMPLETION_RETRY_STOP_REASON,
      emptyCompletionRetriesUsed: 1,
    });
    expect(finalTurns[1]).toMatchObject({
      stopReason: "end_turn",
      emptyCompletionRetriesUsed: 1,
    });
    const modelRequests = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect(modelRequests.slice(-2).map((event) => event.payload.orchestration)).toEqual([
      expect.objectContaining({
        phase: "final_response",
        emptyCompletionRetriesUsed: 0,
        emptyCompletionRetriesRemaining: 1,
        toolMode: "none",
      }),
      expect.objectContaining({
        phase: "final_response",
        emptyCompletionRetriesUsed: 1,
        emptyCompletionRetriesRemaining: 0,
        toolMode: "none",
      }),
    ]);

    const replay = await replayDeterministically({
      sourceTracePath: scenario.session.writer.path,
      targetDataDirectory: scenario.replayDataDirectory,
      tools: scenario.tools,
    });
    expect(replay.run).toMatchObject({
      status: scenario.run.status,
      turns: scenario.run.turns,
      text: scenario.run.text,
    });
    expect(scenario.counters).toEqual({ engineCalls: 5, liveToolCalls: 2 });
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v3 aborts and replays after the bounded empty-completion retry is exhausted", async () => {
    const emptyResponse: ChatResponse = {
      assistantMessage: { role: "assistant", content: [] },
      usage: { inputTokens: 10, outputTokens: 1 },
      stopReason: "end_turn",
      raw: { final: "empty" },
    };
    const scenario = await runEmptyCompletionScenario([emptyResponse, emptyResponse]);

    expect(scenario.run).toMatchObject({ status: "aborted", turns: 5 });
    expect(scenario.counters).toEqual({ engineCalls: 5, liveToolCalls: 2 });
    const events = await readTraceFile(scenario.session.writer.path);
    expect(turnEnds(events).slice(-2).map((event) => event.stopReason)).toEqual([
      EMPTY_COMPLETION_RETRY_STOP_REASON,
      EMPTY_COMPLETION_RESPONSE_STOP_REASON,
    ]);
    expect(turnEnds(events).at(-1)).toMatchObject({
      emptyCompletionRetriesUsed: 1,
      consecutiveNoProgressTurns: 3,
    });
    const runEnds = events.filter(
      (event): event is KernelEvent<EventPayload<"run.end">> => event.type === "run.end",
    );
    expect(runEnds.at(-1)?.payload).toEqual({
      status: "aborted",
      reason: EMPTY_COMPLETION_RESPONSE_REASON,
    });

    const replay = await replayDeterministically({
      sourceTracePath: scenario.session.writer.path,
      targetDataDirectory: scenario.replayDataDirectory,
      tools: scenario.tools,
    });
    expect(replay.run).toMatchObject({ status: "aborted", turns: 5 });
    expect(scenario.counters).toEqual({ engineCalls: 5, liveToolCalls: 2 });
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v3 without the retry option preserves the legacy immediate empty-completion abort", async () => {
    const emptyResponse: ChatResponse = {
      assistantMessage: { role: "assistant", content: [] },
      usage: { inputTokens: 10, outputTokens: 1 },
      stopReason: "end_turn",
      raw: { final: "empty" },
    };
    const scenario = await runEmptyCompletionScenario(
      [emptyResponse],
      v3Config({ emptyCompletionRetries: undefined }),
    );

    expect(scenario.run).toMatchObject({ status: "aborted", turns: 4 });
    expect(scenario.counters).toEqual({ engineCalls: 4, liveToolCalls: 2 });
    const events = await readTraceFile(scenario.session.writer.path);
    expect(turnEnds(events).at(-1)?.stopReason).toBe(EMPTY_COMPLETION_RESPONSE_STOP_REASON);
    expect(turnEnds(events).at(-1)?.emptyCompletionRetriesUsed).toBeUndefined();

    const replay = await replayDeterministically({
      sourceTracePath: scenario.session.writer.path,
      targetDataDirectory: scenario.replayDataDirectory,
      tools: scenario.tools,
    });
    expect(replay.run).toMatchObject({ status: "aborted", turns: 4 });
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v3 preserves the consumed empty-completion retry across a safe resume", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-empty-resume-data-");
    const workspace = await temporaryDirectory("gapmeter-empty-resume-workspace-");
    const orchestration = v3Config();
    const signedEmptyAssistant: Msg = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "" }],
      providerData: {
        anthropic: {
          content: [
            { type: "thinking", thinking: "", signature: "signed-resume-thinking" },
            { type: "text", text: "" },
          ],
        },
      },
    };
    const session = await RunSession.create({
      dataDirectory,
      instruction: "Report the completed workspace task.",
      engine: "empty-resume-script",
      model: "empty-resume-script-1",
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 3 },
        orchestration,
      },
    });
    await session.startTurn(1);
    await session.bus.emit({
      type: "model.response",
      payload: {
        text: "",
        stopReason: "end_turn",
        assistantMessage: await session.blobs.storeText(JSON.stringify(signedEmptyAssistant)),
      },
    });
    await session.endTurn(1, EMPTY_COMPLETION_RETRY_STOP_REASON, 0, {
      workspaceChanged: false,
      workspaceDiffersFromBaseline: true,
      consecutiveNoProgressTurns: 3,
      consecutiveValidationFailureTurns: 0,
      emptyCompletionRetriesUsed: 1,
      finalizationInterventions: 0,
    });
    await session.pause("simulated safe restart after the retry boundary");

    let engineCalls = 0;
    let resumedRequest: ChatRequest | undefined;
    const engine: Engine = {
      id: "empty-resume-script",
      model: "empty-resume-script-1",
      async chat(request): Promise<ChatResponse> {
        engineCalls += 1;
        resumedRequest = structuredClone(request);
        return {
          assistantMessage: signedEmptyAssistant,
          usage: { inputTokens: 10, outputTokens: 1 },
          stopReason: "end_turn",
          raw: { final: "empty-again" },
        };
      },
    };
    const resumed = await RunSession.resume(session.writer.path);
    const run = await new AgentRunner({
      session: resumed,
      engine,
      tools: [],
      workspace: resumed.workspace,
      system: "Give the final response only.",
      instruction: "Report the completed workspace task.",
      params: { maxTokens: 1_000 },
      maxTurns: 3,
      orchestration,
    }).run();

    expect(run).toMatchObject({ status: "aborted", turns: 2 });
    expect(engineCalls).toBe(1);
    expect(resumedRequest?.tools).toEqual([]);
    expect(resumedRequest?.messages.at(-2)?.providerData).toEqual(
      signedEmptyAssistant.providerData,
    );
    expect(resumedRequest?.messages.at(-1)).toEqual({
      role: "user",
      content: EMPTY_COMPLETION_RETRY_FEEDBACK,
    });
    const events = await readTraceFile(session.writer.path);
    expect(turnEnds(events).slice(-2).map((event) => ({
      stopReason: event.stopReason,
      retriesUsed: event.emptyCompletionRetriesUsed,
    }))).toEqual([
      { stopReason: EMPTY_COMPLETION_RETRY_STOP_REASON, retriesUsed: 1 },
      { stopReason: EMPTY_COMPLETION_RESPONSE_STOP_REASON, retriesUsed: 1 },
    ]);
  });

  test("v3 keeps a max-token final response terminal and never re-enables tools", async () => {
    const scenario = await runEmptyCompletionScenario([{
      text: "Partial",
      usage: { inputTokens: 10, outputTokens: 64 },
      stopReason: "max_tokens",
      raw: { final: "truncated" },
    }]);

    expect(scenario.run).toMatchObject({ status: "aborted", turns: 4 });
    expect(scenario.run).toHaveProperty("text", "Partial");
    expect(scenario.counters).toEqual({ engineCalls: 4, liveToolCalls: 2 });
    const events = await readTraceFile(scenario.session.writer.path);
    expect(turnEnds(events).at(-1)?.stopReason).toBe("max_tokens");
    const runEnd = events.filter(
      (event): event is KernelEvent<EventPayload<"run.end">> => event.type === "run.end",
    ).at(-1);
    expect(runEnd?.payload).toEqual({ status: "aborted", reason: OUTPUT_LIMIT_REASON });
    expect(scenario.requests.at(-1)?.tools).toEqual([]);

    const replay = await replayDeterministically({
      sourceTracePath: scenario.session.writer.path,
      targetDataDirectory: scenario.replayDataDirectory,
      tools: scenario.tools,
    });
    expect(replay.run).toMatchObject({ status: "aborted", turns: 4, text: "Partial" });
    expect(scenario.counters).toEqual({ engineCalls: 4, liveToolCalls: 2 });
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });
});
