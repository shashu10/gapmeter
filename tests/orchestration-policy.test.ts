import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ChatRequest, ChatResponse, Engine, Msg } from "../src/engines/types.ts";
import {
  AFFIRMATIVE_VALIDATION_REQUIRED_STOP_REASON,
  AgentRunner,
  EMPTY_COMPLETION_RETRY_FEEDBACK,
  EMPTY_COMPLETION_RETRY_STOP_REASON,
  EMPTY_COMPLETION_RESPONSE_REASON,
  EMPTY_COMPLETION_RESPONSE_STOP_REASON,
  FINAL_RESPONSE_RESERVED_STOP_REASON,
  OUTPUT_LIMIT_REASON,
  RESPONSE_ONLY_TOOL_CALL_REASON,
  RESPONSE_ONLY_TOOL_CALL_STOP_REASON,
  TRUNCATED_COMPLETION_ASSISTANT_MARKER,
  TRUNCATED_COMPLETION_RECOVERY_FEEDBACK,
  TRUNCATED_COMPLETION_RECOVERY_STOP_REASON,
  UNRESOLVED_COMPLETION_RESPONSE_FEEDBACK,
  UNRESOLVED_COMPLETION_RESPONSE_STOP_REASON,
  WORKSPACE_PROGRESS_REQUIRED_STOP_REASON,
} from "../src/kernel/agent.ts";
import { ATOMIC_TOOL_EXCHANGE_STRATEGY } from "../src/kernel/context-assembly.ts";
import { GitCheckpointManager } from "../src/kernel/checkpoint.ts";
import type { EventPayload, KernelEvent } from "../src/kernel/events.ts";
import { replayDeterministically } from "../src/kernel/replay.ts";
import { RunSession } from "../src/kernel/run.ts";
import { readTraceFile, semanticEvent } from "../src/kernel/trace.ts";
import {
  CAPABILITY_AWARE_VALIDATION_V20_STRATEGY,
  COMMENT_AWARE_V12_STRATEGY,
  COMMAND_VALIDATION_V7_STRATEGY,
  EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY,
  ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY,
  INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY,
  LEGACY_WORKSPACE_PROGRESS_STRATEGY,
  MATERIAL_DELIVERABLE_V10_STRATEGY,
  PATH_CONSTRAINED_V8_STRATEGY,
  PERIODIC_MATERIAL_V11_STRATEGY,
  POST_DRAFT_REWRITE_V9_STRATEGY,
  REQUESTED_DELIVERABLE_V5_STRATEGY,
  SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY,
  TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY,
  TREE_VERIFIED_V13_STRATEGY,
  VERIFIED_COMPLETION_V6_STRATEGY,
  VALIDATION_EVIDENCE_V4_STRATEGY,
  VALIDATION_RECOVERY_V3_STRATEGY,
  VALIDATION_FINALIZATION_V2_STRATEGY,
  WORKSPACE_PROGRESS_STRATEGY,
  WorkspaceProgressOrchestrationPolicy,
  type OrchestrationPolicyContext,
  type WorkspaceProgressConfig,
} from "../src/policies/orchestration.ts";
import { EMPTY_TRACE_READER } from "../src/policies/types.ts";
import { defineTool, ToolExecutionError } from "../src/tools/types.ts";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function initializeGitRepository(workspace: string): Promise<void> {
  const process = Bun.spawn(["git", "init", "-b", "main"], {
    cwd: workspace,
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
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
    strategy: VALIDATION_RECOVERY_V3_STRATEGY,
    validationMaxTokens: 128,
    validationFailureRetries: 2,
    emptyCompletionRetries: 1,
    ...overrides,
  };
}

function v4Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v3Config(),
    strategy: VALIDATION_EVIDENCE_V4_STRATEGY,
    ...overrides,
  };
}

function v5Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v4Config(),
    strategy: REQUESTED_DELIVERABLE_V5_STRATEGY,
    ...overrides,
  };
}

function v6Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v5Config(),
    strategy: VERIFIED_COMPLETION_V6_STRATEGY,
    ...overrides,
  };
}

function v7Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v6Config(),
    strategy: COMMAND_VALIDATION_V7_STRATEGY,
    ...overrides,
  };
}

function v8Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v7Config(),
    strategy: PATH_CONSTRAINED_V8_STRATEGY,
    ...overrides,
  };
}

function v9Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v8Config(),
    strategy: POST_DRAFT_REWRITE_V9_STRATEGY,
    ...overrides,
  };
}

function v10Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v9Config(),
    strategy: MATERIAL_DELIVERABLE_V10_STRATEGY,
    ...overrides,
  };
}

function v11Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v10Config(),
    strategy: PERIODIC_MATERIAL_V11_STRATEGY,
    ...overrides,
  };
}

function v12Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v11Config(),
    strategy: COMMENT_AWARE_V12_STRATEGY,
    ...overrides,
  };
}

function v13Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v12Config(),
    strategy: TREE_VERIFIED_V13_STRATEGY,
    ...overrides,
  };
}

function v14Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v13Config(),
    strategy: WORKSPACE_PROGRESS_STRATEGY,
    ...overrides,
  };
}

function v15Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v14Config(),
    strategy: EVIDENCE_PRESERVING_COMPLETION_V15_STRATEGY,
    ...overrides,
  };
}

function v16Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v15Config(),
    strategy: SPECIFICATION_ANCHORED_VALIDATION_V16_STRATEGY,
    ...overrides,
  };
}

function v17Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v16Config(),
    strategy: TRUNCATION_RESILIENT_RECOVERY_V17_STRATEGY,
    ...overrides,
  };
}

function v18Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v17Config(),
    strategy: INDEPENDENT_POST_MUTATION_VALIDATION_V18_STRATEGY,
    ...overrides,
  };
}

function v19Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v18Config(),
    strategy: ENVIRONMENT_BLOCKED_VALIDATION_V19_STRATEGY,
    validationEnvironmentBlockLimit: 2,
    ...overrides,
  };
}

function v20Config(overrides: Partial<WorkspaceProgressConfig> = {}): WorkspaceProgressConfig {
  return {
    ...v19Config(),
    strategy: CAPABILITY_AWARE_VALIDATION_V20_STRATEGY,
    validationDependencyRecoveryTurns: 2,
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
    consecutiveValidationEnvironmentBlockTurns: 0,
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
  maxTurns = 6,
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
      limits: { maxTurns },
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
    maxTurns,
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
    })).toThrow("validationMaxTokens must be a positive integer for v3/v4");
    expect(() => new WorkspaceProgressOrchestrationPolicy({
      ...v3Config(),
      validationFailureRetries: -1,
    })).toThrow("validationFailureRetries must be a non-negative integer for v3/v4");
    expect(() => new WorkspaceProgressOrchestrationPolicy({
      ...v3Config(),
      emptyCompletionRetries: -1,
    })).toThrow("emptyCompletionRetries must be a non-negative integer for v3/v4");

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

  test("v4 records validation evidence and unresolved-completion guards without changing v3", () => {
    const v4 = new WorkspaceProgressOrchestrationPolicy(v4Config());
    const validate = v4.decide(policyContext({ consecutiveNoProgressTurns: 0 }), EMPTY_TRACE_READER);
    expect(validate).toMatchObject({
      phase: "validate",
      requireValidationEvidence: true,
      rejectUnresolvedCompletion: true,
    });

    const retry = v4.decide(policyContext({
      consecutiveNoProgressTurns: 0,
      consecutiveValidationFailureTurns: 1,
    }), EMPTY_TRACE_READER);
    expect(retry).toMatchObject({
      phase: "validate",
      reason: "validation_failure_retry",
      requireValidationEvidence: true,
    });
    expect(retry.control).toContain("zero-exit command that only printed observations");

    const finalResponse = v4.decide(
      policyContext({ consecutiveNoProgressTurns: 2 }),
      EMPTY_TRACE_READER,
    );
    expect(finalResponse).toMatchObject({
      phase: "final_response",
      requireValidationEvidence: false,
      rejectUnresolvedCompletion: true,
    });

    const v3 = new WorkspaceProgressOrchestrationPolicy(v3Config()).decide(
      policyContext({ consecutiveNoProgressTurns: 0 }),
      EMPTY_TRACE_READER,
    );
    expect(v3.requireValidationEvidence).toBeUndefined();
    expect(v3.rejectUnresolvedCompletion).toBeUndefined();
  });

  test("v5 treats an auxiliary mutation as no deliverable progress and requires affirmative validation", () => {
    const policy = new WorkspaceProgressOrchestrationPolicy(v5Config());
    const missing = policy.decide(policyContext({
      workspaceDiffersFromBaseline: true,
      requiredDeliverablesSatisfied: false,
      requiredDeliverablePaths: ["eval.scm"],
      consecutiveNoProgressTurns: 2,
    }), EMPTY_TRACE_READER);
    expect(missing).toMatchObject({
      phase: "draft_required",
      toolChoice: { name: "write_file" },
      requireRequestedDeliverables: true,
      requireAffirmativeValidationEvidence: false,
    });
    expect(missing.control).toContain("Requested deliverables satisfied: no");
    expect(missing.control).toContain("Detected paths: eval.scm");
    expect(missing.control).toContain("auxiliary scripts");

    const validate = policy.decide(policyContext({
      workspaceDiffersFromBaseline: true,
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["eval.scm"],
      consecutiveNoProgressTurns: 0,
    }), EMPTY_TRACE_READER);
    expect(validate).toMatchObject({
      phase: "validate",
      requireAffirmativeValidationEvidence: true,
      requireRequestedDeliverables: true,
      rejectIncompleteCompletion: true,
    });
  });

  test("v6 keeps an existing draft in work until affirmative validation completes", () => {
    const policy = new WorkspaceProgressOrchestrationPolicy(v6Config());
    const work = policy.decide(policyContext({
      workspaceDiffersFromBaseline: true,
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["eval.scm"],
      affirmativeValidationCompleted: false,
      consecutiveNoProgressTurns: 7,
      tools: [
        { name: "bash", progressRole: "possible_workspace_write" },
        { name: "write_file", progressRole: "direct_workspace_write" },
      ],
    }), EMPTY_TRACE_READER);
    expect(work).toMatchObject({
      phase: "work",
      toolMode: "auto",
      requireAffirmativeValidationEvidence: true,
      completionRequiresAffirmativeValidation: true,
      rejectTextCompletion: true,
    });
    expect(work.control).toContain("existence alone does not mean it is complete");

    const complete = policy.decide(policyContext({
      workspaceDiffersFromBaseline: true,
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["eval.scm"],
      affirmativeValidationCompleted: true,
      tools: [
        { name: "bash", progressRole: "possible_workspace_write" },
        { name: "write_file", progressRole: "direct_workspace_write" },
      ],
    }), EMPTY_TRACE_READER);
    expect(complete).toMatchObject({
      phase: "final_response",
      toolMode: "none",
      requireAffirmativeValidationEvidence: false,
      rejectIncompleteCompletion: true,
      rejectTextCompletion: false,
    });
  });

  test("v7 records command-position validation semantics", () => {
    const decision = new WorkspaceProgressOrchestrationPolicy(v7Config()).decide(policyContext({
      workspaceDiffersFromBaseline: true,
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["eval.scm"],
      affirmativeValidationCompleted: false,
      tools: [{ name: "bash", progressRole: "possible_workspace_write" }],
    }), EMPTY_TRACE_READER);
    expect(decision).toMatchObject({
      phase: "work",
      requireCommandPositionValidationEvidence: true,
    });
  });

  test("v15 preserves successful validation while opening bounded unresolved-completion recovery", () => {
    const policy = new WorkspaceProgressOrchestrationPolicy(v15Config());
    const finalResponse = policy.decide(policyContext({
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["eval.scm"],
      affirmativeValidationCompleted: true,
      finalizationInterventions: 0,
      tools: [
        { name: "bash", progressRole: "possible_workspace_write" },
        { name: "write_file", progressRole: "direct_workspace_write" },
      ],
    }), EMPTY_TRACE_READER);
    expect(finalResponse).toMatchObject({
      phase: "final_response",
      toolMode: "none",
      preserveValidationOnUnresolvedCompletion: true,
    });

    const recovery = policy.decide(policyContext({
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["eval.scm"],
      affirmativeValidationCompleted: true,
      finalizationInterventions: 1,
      tools: [
        { name: "bash", progressRole: "possible_workspace_write" },
        { name: "write_file", progressRole: "direct_workspace_write" },
      ],
    }), EMPTY_TRACE_READER);
    expect(recovery).toMatchObject({
      action: "continue",
      phase: "work",
      reason: "completion_recovery",
      toolMode: "auto",
      finalResponseReserved: false,
      preserveValidationOnUnresolvedCompletion: true,
    });
    expect(recovery.offeredToolNames).toBeUndefined();
    expect(recovery.toolChoice).toBeUndefined();
    expect(recovery.control).toContain("Prior affirmative validation remains valid");
    expect(recovery.control).toContain("do not rerun an already passing broad suite");

    const v14 = new WorkspaceProgressOrchestrationPolicy(v14Config()).decide(policyContext({
      requiredDeliverablesSatisfied: true,
      affirmativeValidationCompleted: true,
      finalizationInterventions: 1,
      tools: [{ name: "bash", progressRole: "possible_workspace_write" }],
    }), EMPTY_TRACE_READER);
    expect(v14).toMatchObject({ phase: "final_response", toolMode: "none" });
    expect(v14.preserveValidationOnUnresolvedCompletion).toBeUndefined();
  });

  test("v16 anchors implementation and validation to literal task interfaces without changing v15", () => {
    const context = policyContext({
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["service.proto", "server.py"],
      affirmativeValidationCompleted: false,
      tools: [
        { name: "bash", progressRole: "possible_workspace_write" },
        { name: "write_file", progressRole: "direct_workspace_write" },
      ],
    });
    const v16 = new WorkspaceProgressOrchestrationPolicy(v16Config()).decide(
      context,
      EMPTY_TRACE_READER,
    );
    expect(v16).toMatchObject({
      phase: "work",
      requireSpecificationAnchoredValidation: true,
      preserveValidationOnUnresolvedCompletion: true,
    });
    expect(v16.control).toContain("SPECIFICATION ANCHOR");
    expect(v16.control).toContain("Copy their spelling exactly");
    expect(v16.control).toContain("not from generated code, schemas, stubs, or implementation choices");

    const v15 = new WorkspaceProgressOrchestrationPolicy(v15Config()).decide(
      context,
      EMPTY_TRACE_READER,
    );
    expect(v15.requireSpecificationAnchoredValidation).toBeUndefined();
    expect(v15.control).not.toContain("SPECIFICATION ANCHOR");
  });

  test("v17 enables bounded truncated-final-response recovery without changing v16", () => {
    const context = policyContext({
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["answer.txt"],
      affirmativeValidationCompleted: true,
      tools: [
        { name: "bash", progressRole: "possible_workspace_write" },
        { name: "inspect", progressRole: "none" },
        { name: "write_file", progressRole: "direct_workspace_write" },
      ],
    });
    const v17 = new WorkspaceProgressOrchestrationPolicy(v17Config()).decide(
      context,
      EMPTY_TRACE_READER,
    );
    expect(v17).toMatchObject({
      phase: "final_response",
      toolMode: "none",
      recoverTruncatedFinalResponse: true,
      requireSpecificationAnchoredValidation: true,
    });

    const v16 = new WorkspaceProgressOrchestrationPolicy(v16Config()).decide(
      context,
      EMPTY_TRACE_READER,
    );
    expect(v16.recoverTruncatedFinalResponse).toBeUndefined();
  });

  test("v18 requires independent post-mutation validation without changing v17", () => {
    const context = policyContext({
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["answer.txt"],
      affirmativeValidationCompleted: false,
      tools: [
        { name: "bash", progressRole: "possible_workspace_write" },
        { name: "write_file", progressRole: "direct_workspace_write" },
      ],
    });
    const v18 = new WorkspaceProgressOrchestrationPolicy(v18Config()).decide(
      context,
      EMPTY_TRACE_READER,
    );
    expect(v18).toMatchObject({
      requireIndependentPostMutationValidation: true,
      rejectOngoingActionCompletion: true,
      recoverTruncatedFinalResponse: true,
      requireSpecificationAnchoredValidation: true,
    });
    expect(v18.control).toContain("INDEPENDENT VALIDATION");

    const v17 = new WorkspaceProgressOrchestrationPolicy(v17Config()).decide(
      context,
      EMPTY_TRACE_READER,
    );
    expect(v17.requireIndependentPostMutationValidation).toBeUndefined();
    expect(v17.rejectOngoingActionCompletion).toBeUndefined();
    expect(v17.control).not.toContain("INDEPENDENT VALIDATION");
  });

  test("v19 reserves an honest completion after bounded environment-blocked validation", () => {
    const context = policyContext({
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["parallel_linear.py"],
      affirmativeValidationCompleted: false,
      consecutiveValidationEnvironmentBlockTurns: 2,
      tools: [{ name: "bash", progressRole: "possible_workspace_write" }],
    });
    const v19 = new WorkspaceProgressOrchestrationPolicy(v19Config()).decide(
      context,
      EMPTY_TRACE_READER,
    );
    expect(v19).toMatchObject({
      action: "continue",
      phase: "final_response",
      reason: "validation_environment_blocked",
      toolMode: "none",
      offeredToolNames: [],
      completionRequiresAffirmativeValidation: false,
      classifyValidationEnvironmentBlockers: true,
      allowUnvalidatedCompletionAfterEnvironmentBlock: true,
    });
    expect(v19.control).toContain("exact runtime validation was unavailable");
    expect(v19.control).toContain("do not claim that tests passed");

    const v18 = new WorkspaceProgressOrchestrationPolicy(v18Config()).decide(
      context,
      EMPTY_TRACE_READER,
    );
    expect(v18.phase).not.toBe("final_response");
    expect(v18.classifyValidationEnvironmentBlockers).toBeUndefined();

    const actualFailures = new WorkspaceProgressOrchestrationPolicy(v19Config()).decide(
      {
        ...context,
        consecutiveValidationFailureTurns: 3,
        consecutiveValidationEnvironmentBlockTurns: 0,
      },
      EMPTY_TRACE_READER,
    );
    expect(actualFailures).toMatchObject({
      action: "halt",
      reason: "validation_failure_exhausted",
    });
  });

  test("v20 persists and caps capability-aware dependency-recovery turns", () => {
    const context = policyContext({
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["pipeline.py"],
      affirmativeValidationCompleted: false,
      consecutiveNoProgressTurns: 2,
      consecutiveValidationEnvironmentBlockTurns: 2,
      tools: [{ name: "bash", progressRole: "possible_workspace_write" }],
    });
    const policy = new WorkspaceProgressOrchestrationPolicy(v20Config());

    const withoutCapability = policy.decide(context, EMPTY_TRACE_READER);
    expect(withoutCapability).toMatchObject({
      phase: "final_response",
      reason: "validation_environment_blocked",
      excludePathPolicyValidationEnvironmentBlockers: true,
      validationDependencyRecoveryTurnsRemaining: 0,
    });

    const recovery = policy.decide({
      ...context,
      validationDependencyRecoveryAvailable: true,
      validationDependencyRecoveryTurnsUsed: 0,
    }, EMPTY_TRACE_READER);
    expect(recovery).toMatchObject({
      action: "continue",
      phase: "validate",
      reason: "validation_dependency_recovery",
      offeredToolNames: ["bash"],
      toolChoice: { name: "bash" },
      toolMode: "validation_required",
      excludePathPolicyValidationEnvironmentBlockers: true,
      validationDependencyRecoveryTurnsRemaining: 2,
    });
    expect(recovery.control).toContain("supporting runtime or network capability");
    expect(recovery.control).toContain("timeout_ms as high as 600000");
    expect(recovery.control).toContain("path-policy violations are repairable command errors");

    const withoutBash = policy.decide({
      ...context,
      validationDependencyRecoveryAvailable: true,
      validationDependencyRecoveryTurnsUsed: 0,
      tools: [{ name: "inspect", progressRole: "none" }],
    }, EMPTY_TRACE_READER);
    expect(withoutBash).toMatchObject({
      phase: "final_response",
      reason: "validation_environment_blocked",
      offeredToolNames: [],
      toolMode: "none",
      validationDependencyRecoveryTurnsRemaining: 0,
    });

    const installCompleted = policy.decide({
      ...context,
      consecutiveNoProgressTurns: 3,
      consecutiveValidationEnvironmentBlockTurns: 0,
      validationDependencyRecoveryAvailable: true,
      validationDependencyRecoveryTurnsUsed: 1,
    }, EMPTY_TRACE_READER);
    expect(installCompleted).toMatchObject({
      phase: "validate",
      reason: "validation_dependency_recovery",
      validationDependencyRecoveryTurnsRemaining: 1,
    });
    expect(installCompleted.control).toContain("combine bootstrap and focused fail-loud validation");

    const exhausted = policy.decide({
      ...context,
      consecutiveNoProgressTurns: 4,
      consecutiveValidationEnvironmentBlockTurns: 0,
      validationDependencyRecoveryAvailable: true,
      validationDependencyRecoveryTurnsUsed: 2,
    }, EMPTY_TRACE_READER);
    expect(exhausted).toMatchObject({
      phase: "work",
      completionRequiresAffirmativeValidation: true,
      validationDependencyRecoveryTurnsRemaining: 0,
    });
    expect(exhausted.reason).not.toBe("validation_environment_blocked");

    const blockedAfterExhaustion = policy.decide({
      ...context,
      consecutiveNoProgressTurns: 6,
      consecutiveValidationEnvironmentBlockTurns: 2,
      validationDependencyRecoveryAvailable: true,
      validationDependencyRecoveryTurnsUsed: 2,
    }, EMPTY_TRACE_READER);
    expect(blockedAfterExhaustion).toMatchObject({
      phase: "final_response",
      reason: "validation_environment_blocked",
      toolMode: "none",
      validationDependencyRecoveryTurnsRemaining: 0,
    });
  });

  test("v20 preserves assertion-failure recovery after dependency recovery is exhausted", () => {
    const decision = new WorkspaceProgressOrchestrationPolicy(v20Config()).decide(policyContext({
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["pipeline.py"],
      affirmativeValidationCompleted: false,
      consecutiveNoProgressTurns: 4,
      consecutiveValidationFailureTurns: 1,
      consecutiveValidationEnvironmentBlockTurns: 0,
      validationDependencyRecoveryAvailable: true,
      validationDependencyRecoveryTurnsUsed: 2,
      tools: [{ name: "bash", progressRole: "possible_workspace_write" }],
    }), EMPTY_TRACE_READER);

    expect(decision).toMatchObject({
      action: "continue",
      phase: "validate",
      reason: "validation_failure_retry",
      validationDependencyRecoveryTurnsRemaining: 0,
    });
    expect(decision.reason).not.toBe("validation_environment_blocked");
  });

  test("v20 reserves the last request while permitting one penultimate recovery", () => {
    const context = policyContext({
      maxTurns: 8,
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["pipeline.py"],
      affirmativeValidationCompleted: false,
      consecutiveNoProgressTurns: 2,
      consecutiveValidationEnvironmentBlockTurns: 2,
      validationDependencyRecoveryAvailable: true,
      validationDependencyRecoveryTurnsUsed: 0,
      tools: [{ name: "bash", progressRole: "possible_workspace_write" }],
    });
    const policy = new WorkspaceProgressOrchestrationPolicy(v20Config());

    const penultimate = policy.decide({ ...context, turn: 7 }, EMPTY_TRACE_READER);
    expect(penultimate).toMatchObject({
      phase: "validate",
      reason: "validation_dependency_recovery",
      offeredToolNames: ["bash"],
      toolChoice: { name: "bash" },
      validationDependencyRecoveryTurnsRemaining: 1,
      finalResponseReserved: false,
    });
    expect(penultimate.control).toContain("one later request is reserved");

    const last = policy.decide({ ...context, turn: 8 }, EMPTY_TRACE_READER);
    expect(last).toMatchObject({
      phase: "final_response",
      reason: "validation_environment_blocked",
      offeredToolNames: [],
      toolMode: "none",
      validationDependencyRecoveryTurnsRemaining: 0,
      finalResponseReserved: true,
    });

    const afterPenultimateInstall = policy.decide({
      ...context,
      turn: 8,
      consecutiveNoProgressTurns: 3,
      consecutiveValidationEnvironmentBlockTurns: 0,
      validationDependencyRecoveryTurnsUsed: 1,
    }, EMPTY_TRACE_READER);
    expect(afterPenultimateInstall).toMatchObject({
      phase: "final_response",
      reason: "final_response_reserve",
      offeredToolNames: [],
      toolMode: "none",
      validationDependencyRecoveryTurnsRemaining: 0,
      finalResponseReserved: true,
    });
    expect(afterPenultimateInstall.reason).not.toBe("validation_environment_blocked");

    const existingFinalReserve = policy.decide({
      ...context,
      turn: 7,
      affirmativeValidationCompleted: true,
    }, EMPTY_TRACE_READER);
    expect(existingFinalReserve).toMatchObject({
      phase: "final_response",
      finalResponseReserved: true,
      offeredToolNames: [],
      toolMode: "none",
    });
    expect(existingFinalReserve.reason).not.toBe("validation_dependency_recovery");
  });

  test("v8 constrains missing explicit paths without exhausting legacy interventions", () => {
    const decision = new WorkspaceProgressOrchestrationPolicy(v8Config()).decide(policyContext({
      workspaceDiffersFromBaseline: true,
      requiredDeliverablesSatisfied: false,
      requiredDeliverablePaths: ["eval.scm"],
      finalizationInterventions: 99,
    }), EMPTY_TRACE_READER);
    expect(decision).toMatchObject({
      action: "continue",
      toolChoice: { name: "write_file" },
      constrainRequestedDeliverablePaths: ["eval.scm"],
      requireCommandPositionValidationEvidence: true,
    });
  });

  test("v9 forces a requested-path redraft after bounded post-draft exploration", () => {
    const decision = new WorkspaceProgressOrchestrationPolicy(v9Config()).decide(policyContext({
      workspaceDiffersFromBaseline: true,
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["eval.scm"],
      affirmativeValidationCompleted: false,
      consecutiveNoProgressTurns: 6,
      tools: [
        { name: "bash", progressRole: "possible_workspace_write" },
        { name: "write_file", progressRole: "direct_workspace_write" },
      ],
    }), EMPTY_TRACE_READER);
    expect(decision).toMatchObject({
      action: "continue",
      phase: "draft_required",
      reason: "no_progress",
      toolChoice: { name: "write_file" },
      toolMode: "direct_write_required",
      offeredToolNames: ["write_file"],
      constrainRequestedDeliverablePaths: ["eval.scm"],
      requireAffirmativeValidationEvidence: false,
    });
    expect(decision.control).toContain("POST-DRAFT UPDATE REQUIRED");
  });

  test("v10 marks material requested-deliverable progress as required", () => {
    const decision = new WorkspaceProgressOrchestrationPolicy(v10Config()).decide(policyContext({
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["eval.scm"],
    }), EMPTY_TRACE_READER);
    expect(decision.requireMaterialRequestedDeliverableProgress).toBe(true);
  });

  test("v11 alternates periodic requested-path pressure with bounded work windows", () => {
    const policy = new WorkspaceProgressOrchestrationPolicy(v11Config());
    const context = {
      requiredDeliverablesSatisfied: true,
      requiredDeliverablePaths: ["eval.scm"],
      affirmativeValidationCompleted: false,
      tools: [
        { name: "bash", progressRole: "possible_workspace_write" as const },
        { name: "write_file", progressRole: "direct_workspace_write" as const },
      ],
    } as const;
    const pressure = policy.decide(policyContext({
      ...context,
      maxTurns: 128,
      consecutiveNoProgressTurns: 6,
    }), EMPTY_TRACE_READER);
    expect(pressure).toMatchObject({
      phase: "draft_required",
      toolChoice: { name: "write_file" },
      requireMaterialRequestedDeliverableProgress: true,
    });
    const work = policy.decide(policyContext({
      ...context,
      maxTurns: 128,
      consecutiveNoProgressTurns: 7,
    }), EMPTY_TRACE_READER);
    expect(work).toMatchObject({
      phase: "work",
      requireMaterialRequestedDeliverableProgress: true,
    });
    expect(work.control).toContain("required again in 5 turn(s)");
    const nextPressure = policy.decide(policyContext({
      ...context,
      maxTurns: 128,
      consecutiveNoProgressTurns: 12,
    }), EMPTY_TRACE_READER);
    expect(nextPressure.phase).toBe("draft_required");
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

  test("v4 rejects print-only validation and re-enables a bounded correction after unresolved completion", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-v4-evidence-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-v4-evidence-replay-");
    const workspace = await temporaryDirectory("gapmeter-v4-evidence-workspace-");
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const engine: Engine = {
      id: "v4-evidence-script",
      model: "v4-evidence-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        engineCalls += 1;
        if (engineCalls === 1 || engineCalls === 3 || engineCalls === 7) {
          return {
            toolCalls: [{
              name: "write_file",
              argsJson: JSON.stringify({
                path: "answer.txt",
                content: engineCalls === 1 ? "draft\n" : engineCalls === 3 ? "corrected once\n" : "final correction\n",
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
              name: "bash",
              argsJson: JSON.stringify({
                command: "python3 - <<'PY'\nexpected = 'correct'\ngot = 'wrong'\nprint(f'✗ Expected: {expected}, Got: {got}')\nPY",
              }),
              callId: "print-only-validation",
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 4 || engineCalls === 8) {
          return {
            toolCalls: [{
              name: "bash",
              argsJson: JSON.stringify({ command: "python3 -c \"assert True\"" }),
              callId: `assert-validation-${engineCalls}`,
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 5) {
          return {
            text: "Ready to report.",
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "end_turn",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 6) {
          return {
            text: "I still need to fix one issue. Let me fix it.",
            usage: { inputTokens: 10, outputTokens: 5 },
            stopReason: "end_turn",
            raw: { turn: engineCalls },
          };
        }
        return {
          text: "Completed and validated answer.txt.",
          usage: { inputTokens: 10, outputTokens: 4 },
          stopReason: "end_turn",
          raw: { turn: engineCalls },
        };
      },
    };
    const bashTool = defineTool({
      name: "bash",
      description: "Run a validation command.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async (input) => {
        liveToolCalls += 1;
        return {
          output: input.command.includes("Expected")
            ? "exit_code: 0\nstdout:\n✗ Expected: correct, Got: wrong\n"
            : "exit_code: 0\nstdout:\nvalidation passed\n",
        };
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
    const orchestration = v4Config();
    const session = await RunSession.create({
      dataDirectory,
      instruction: "Create and validate answer.txt.",
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 10 },
        orchestration,
      },
    });

    const run = await new AgentRunner({
      session,
      engine,
      tools: [bashTool, writeTool],
      workspace,
      system: "Create and validate the requested workspace deliverable.",
      instruction: "Create and validate answer.txt.",
      params: { maxTokens: 1_000 },
      maxTurns: 10,
      orchestration,
    }).run();

    expect(run).toEqual({
      runId: session.id,
      status: "completed",
      turns: 9,
      text: "Completed and validated answer.txt.",
    });
    expect(engineCalls).toBe(9);
    expect(liveToolCalls).toBe(6);
    expect(await readFile(join(workspace, "answer.txt"), "utf8")).toBe("final correction\n");
    expect(requests[2]?.params).toMatchObject({ toolChoice: "required" });
    expect(JSON.stringify(requests[2]?.messages)).toContain("✗ Expected: correct, Got: wrong");
    expect(requests[6]?.params).toMatchObject({ toolChoice: "required" });
    expect(JSON.stringify(requests[6]?.messages)).toContain(UNRESOLVED_COMPLETION_RESPONSE_FEEDBACK);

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
      "validate",
      "validate",
      "final_response",
    ]);
    expect(turnEnds(events).map((event) => event.stopReason)).toEqual([
      "tool_use",
      "tool_use",
      "tool_use",
      "tool_use",
      FINAL_RESPONSE_RESERVED_STOP_REASON,
      UNRESOLVED_COMPLETION_RESPONSE_STOP_REASON,
      "tool_use",
      "tool_use",
      "end_turn",
    ]);
    expect(turnEnds(events)[1]).toMatchObject({
      validationEvidenceRejected: true,
      consecutiveValidationFailureTurns: 1,
      consecutiveNoProgressTurns: 0,
    });
    expect(turnEnds(events)[5]).toMatchObject({
      consecutiveValidationFailureTurns: 1,
    });

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools: [bashTool, writeTool],
    });
    expect(replay.run).toMatchObject({
      status: run.status,
      turns: run.turns,
      text: run.text,
    });
    expect(engineCalls).toBe(9);
    expect(liveToolCalls).toBe(6);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v5 requires the requested path, affirmative validation, and an actual completion response", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-v5-deliverable-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-v5-deliverable-replay-");
    const workspace = await temporaryDirectory("gapmeter-v5-deliverable-workspace-");
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const engine: Engine = {
      id: "v5-deliverable-script",
      model: "v5-deliverable-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        engineCalls += 1;
        if (engineCalls === 1 || engineCalls === 3 || engineCalls === 4) {
          const path = engineCalls === 1
            ? "check_interp.sh"
            : engineCalls === 3
              ? "notes.txt"
              : "eval.scm";
          return {
            toolCalls: [{
              name: "write_file",
              argsJson: JSON.stringify({ path, content: `${path}\n` }),
              callId: `write-${engineCalls}`,
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 2 || engineCalls === 5) {
          return {
            toolCalls: [{
              name: "read_file",
              argsJson: JSON.stringify({ path: engineCalls === 2 ? "interp.py" : "eval.scm" }),
              callId: `read-${engineCalls}`,
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 6 || engineCalls === 9) {
          return {
            toolCalls: [{
              name: "bash",
              argsJson: JSON.stringify({
                command: "python3 -c \"from pathlib import Path; assert Path('eval.scm').is_file()\"",
              }),
              callId: `assert-${engineCalls}`,
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 7) {
          return {
            text: "Ready to report.",
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "end_turn",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 8) {
          return {
            text: "Good! Now let me look at a test file to understand the language better.",
            usage: { inputTokens: 10, outputTokens: 5 },
            stopReason: "end_turn",
            raw: { turn: engineCalls },
          };
        }
        return {
          text: "Created and validated eval.scm.",
          usage: { inputTokens: 10, outputTokens: 4 },
          stopReason: "end_turn",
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
    const readTool = defineTool({
      name: "read_file",
      description: "Read a workspace file.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ path: z.string() }).strict(),
      execute: async (input, context) => {
        liveToolCalls += 1;
        return {
          output: input.path === "eval.scm"
            ? await readFile(join(context.workspace, input.path), "utf8")
            : "interpreter source",
        };
      },
    });
    const bashTool = defineTool({
      name: "bash",
      description: "Run a validation command.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "exit_code: 0\nstdout:\nvalidation passed\n" };
      },
    });
    const orchestration = v5Config();
    const instruction = "Write a file eval.scm that implements and validates the requested evaluator.";
    const session = await RunSession.create({
      dataDirectory,
      instruction,
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 10 },
        orchestration,
      },
    });
    const tools = [bashTool, readTool, writeTool];
    const run = await new AgentRunner({
      session,
      engine,
      tools,
      workspace,
      system: "Create and validate the requested workspace deliverable.",
      instruction,
      params: { maxTokens: 1_000 },
      maxTurns: 10,
      orchestration,
    }).run();

    expect(run).toEqual({
      runId: session.id,
      status: "completed",
      turns: 10,
      text: "Created and validated eval.scm.",
    });
    expect(engineCalls).toBe(10);
    expect(liveToolCalls).toBe(7);
    expect(await readFile(join(workspace, "eval.scm"), "utf8")).toBe("eval.scm\n");
    expect(requests[2]?.params).toMatchObject({ toolChoice: { name: "write_file" } });
    expect(requests[3]?.params).toMatchObject({ toolChoice: { name: "write_file" } });
    expect(JSON.stringify(requests[3]?.messages)).toContain("Detected paths: eval.scm");
    expect(JSON.stringify(requests[8]?.messages)).toContain(UNRESOLVED_COMPLETION_RESPONSE_FEEDBACK);

    const events = await readTraceFile(session.writer.path);
    const modelRequests = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect(modelRequests.map((event) => event.payload.orchestration?.phase)).toEqual([
      "work",
      "work",
      "draft_required",
      "finalize",
      "validate",
      "validate",
      "finalize",
      "final_response",
      "validate",
      "final_response",
    ]);
    expect(turnEnds(events)[2]).toMatchObject({
      requiredDeliverablesSatisfied: false,
      satisfiedDeliverablePaths: [],
    });
    expect(turnEnds(events)[3]).toMatchObject({
      requiredDeliverablesSatisfied: true,
      satisfiedDeliverablePaths: ["eval.scm"],
    });
    expect(turnEnds(events)[4]).toMatchObject({
      validationEvidenceRejected: true,
      consecutiveValidationFailureTurns: 1,
    });
    expect(turnEnds(events)[7]?.stopReason).toBe(UNRESOLVED_COMPLETION_RESPONSE_STOP_REASON);

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools,
    });
    expect(replay.run).toMatchObject({
      status: run.status,
      turns: run.turns,
      text: run.text,
    });
    expect(engineCalls).toBe(10);
    expect(liveToolCalls).toBe(7);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v7 ignores validation keywords in embedded data and completes after a real assertion", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-v6-verified-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-v6-verified-replay-");
    const workspace = await temporaryDirectory("gapmeter-v6-verified-workspace-");
    let engineCalls = 0;
    let liveToolCalls = 0;
    const engine: Engine = {
      id: "v6-verified-script",
      model: "v6-verified-script-1",
      async chat(): Promise<ChatResponse> {
        engineCalls += 1;
        if (engineCalls === 1) {
          return {
            toolCalls: [{
              name: "write_file",
              argsJson: JSON.stringify({ path: "eval.scm", content: "; draft\n" }),
              callId: "write-draft",
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 2 || engineCalls === 3) {
          return {
            toolCalls: [{
              name: "read_file",
              argsJson: JSON.stringify({ path: "interp.py" }),
              callId: `read-${engineCalls}`,
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 4 || engineCalls === 5) {
          return {
            toolCalls: [{
              name: "bash",
              argsJson: JSON.stringify({
                command: engineCalls === 4
                  ? "python3 - <<'PY'\nprint('diff at item 1')\nPY"
                  : "python3 -c \"from pathlib import Path; assert Path('eval.scm').is_file()\"",
              }),
              callId: engineCalls === 4 ? "diagnostic" : "validate",
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        return {
          text: "Created and validated eval.scm.",
          usage: { inputTokens: 10, outputTokens: 4 },
          stopReason: "end_turn",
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
    const readTool = defineTool({
      name: "read_file",
      description: "Read source.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ path: z.string() }).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "interpreter source" };
      },
    });
    const bashTool = defineTool({
      name: "bash",
      description: "Validate.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "exit_code: 0\nstdout:\nvalidation passed\n" };
      },
    });
    const orchestration = v7Config();
    const instruction = "Write a file eval.scm that implements the requested evaluator.";
    const session = await RunSession.create({
      dataDirectory,
      instruction,
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 8 },
        orchestration,
      },
    });
    const tools = [bashTool, readTool, writeTool];
    const run = await new AgentRunner({
      session,
      engine,
      tools,
      workspace,
      system: "Create and validate the requested workspace deliverable.",
      instruction,
      params: { maxTokens: 1_000 },
      maxTurns: 8,
      orchestration,
    }).run();

    expect(run).toMatchObject({ status: "completed", turns: 6, text: "Created and validated eval.scm." });
    expect(engineCalls).toBe(6);
    expect(liveToolCalls).toBe(5);
    const events = await readTraceFile(session.writer.path);
    const requests = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect(requests.map((event) => event.payload.orchestration?.phase)).toEqual([
      "work",
      "work",
      "work",
      "work",
      "work",
      "final_response",
    ]);
    expect(turnEnds(events)[3]).toMatchObject({
      affirmativeValidationCompleted: false,
      consecutiveValidationFailureTurns: 0,
    });
    expect(turnEnds(events)[4]).toMatchObject({ affirmativeValidationCompleted: true });

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools,
    });
    expect(replay.run).toMatchObject({ status: run.status, turns: run.turns, text: run.text });
    expect(engineCalls).toBe(6);
    expect(liveToolCalls).toBe(5);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v13 requires a real tree change before material requested-path content resets no-progress", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-v13-material-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-v13-material-replay-");
    const workspace = await temporaryDirectory("gapmeter-v13-material-workspace-");
    await initializeGitRepository(workspace);
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const engine: Engine = {
      id: "v13-material-script",
      model: "v13-material-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        engineCalls += 1;
        if ([1, 7, 14, 15].includes(engineCalls)) {
          const content = engineCalls === 1
            ? ";;; eval.scm - placeholder, still gathering requirements before writing real evaluator\n"
            : engineCalls === 7 || engineCalls === 14
              ? "; eval.scm - draft placeholder\n(display \"placeholder\")\n(newline)\n"
              : "(display \"implemented\")\n";
          return {
            toolCalls: [{
              name: "write_file",
              argsJson: JSON.stringify({ path: "eval.scm", content }),
              callId: `write-${engineCalls}`,
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (
          (engineCalls >= 2 && engineCalls <= 6)
          || (engineCalls >= 8 && engineCalls <= 13)
        ) {
          return {
            toolCalls: [{
              name: "read_file",
              argsJson: JSON.stringify({ path: "interp.py" }),
              callId: `read-${engineCalls}`,
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 16) {
          return {
            toolCalls: [{
              name: "bash",
              argsJson: JSON.stringify({
                command: "python3 -c \"from pathlib import Path; assert 'implemented' in Path('eval.scm').read_text()\"",
              }),
              callId: "validate",
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        return {
          text: "Created and validated eval.scm.",
          usage: { inputTokens: 10, outputTokens: 4 },
          stopReason: "end_turn",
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
    const readTool = defineTool({
      name: "read_file",
      description: "Read source.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ path: z.string() }).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "interpreter source" };
      },
    });
    const bashTool = defineTool({
      name: "bash",
      description: "Validate.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "exit_code: 0\nstdout:\nvalidation passed\n" };
      },
    });
    const orchestration = v13Config();
    const instruction = "Write a file eval.scm that implements the requested evaluator.";
    const session = await RunSession.create({
      dataDirectory,
      instruction,
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 20 },
        orchestration,
      },
    });
    const tools = [bashTool, readTool, writeTool];
    const checkpointManager = new GitCheckpointManager({
      workspace,
      runId: session.id,
      dataDirectory,
    });
    const run = await new AgentRunner({
      session,
      engine,
      tools,
      workspace,
      system: "Create and validate the requested workspace deliverable.",
      instruction,
      params: { maxTokens: 1_000 },
      maxTurns: 20,
      orchestration,
      checkpointManager,
    }).run();

    expect(run).toMatchObject({ status: "completed", turns: 17, text: "Created and validated eval.scm." });
    expect(engineCalls).toBe(17);
    expect(liveToolCalls).toBe(16);
    expect(await readFile(join(workspace, "eval.scm"), "utf8")).toBe("(display \"implemented\")\n");
    expect(requests[6]?.tools.map((tool) => tool.name)).toEqual(["write_file"]);
    expect(requests[13]?.tools.map((tool) => tool.name)).toEqual(["write_file"]);
    expect(requests[14]?.tools.map((tool) => tool.name)).toEqual(["bash", "read_file", "write_file"]);
    expect(requests[6]?.params.toolChoice).toEqual({ name: "write_file" });
    expect(requests[13]?.params.toolChoice).toEqual({ name: "write_file" });
    expect(requests[14]?.params.toolChoice).toBeUndefined();

    const events = await readTraceFile(session.writer.path);
    const ends = turnEnds(events);
    expect(ends.slice(0, 15).map((event) => event.consecutiveNoProgressTurns)).toEqual([
      1, 2, 3, 4, 5, 6, 0, 1, 2, 3, 4, 5, 6, 7, 0,
    ]);
    const modelRequests = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect([modelRequests[6], modelRequests[13], modelRequests[14]].map(
      (event) => event?.payload.orchestration?.phase,
    )).toEqual([
      "draft_required",
      "draft_required",
      "work",
    ]);

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools,
    });
    expect(replay.run).toMatchObject({ status: run.status, turns: run.turns, text: run.text });
    expect(engineCalls).toBe(17);
    expect(liveToolCalls).toBe(16);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v14 rejects a forced comment-only overwrite and preserves the requested deliverable", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-v14-guard-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-v14-guard-replay-");
    const workspace = await temporaryDirectory("gapmeter-v14-guard-workspace-");
    await initializeGitRepository(workspace);
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const engine: Engine = {
      id: "v14-guard-script",
      model: "v14-guard-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        engineCalls += 1;
        if (engineCalls === 1 || engineCalls === 7 || engineCalls === 13) {
          const content = engineCalls === 1
            ? "; initial placeholder while the implementation is investigated\n"
            : engineCalls === 7
              ? "; scratch: tokenizer investigation is still in progress\n"
              : "(display \"implemented\")\n";
          return {
            toolCalls: [{
              name: "write_file",
              argsJson: JSON.stringify({ path: "eval.scm", content }),
              callId: `write-${engineCalls}`,
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (
          (engineCalls >= 2 && engineCalls <= 6)
          || (engineCalls >= 8 && engineCalls <= 12)
        ) {
          return {
            toolCalls: [{
              name: "read_file",
              argsJson: JSON.stringify({ path: "interp.py" }),
              callId: `read-${engineCalls}`,
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        if (engineCalls === 14) {
          return {
            toolCalls: [{
              name: "bash",
              argsJson: JSON.stringify({
                command: "python3 -c \"from pathlib import Path; assert 'implemented' in Path('eval.scm').read_text()\"",
              }),
              callId: "validate",
            }],
            usage: { inputTokens: 10, outputTokens: 3 },
            stopReason: "tool_use",
            raw: { turn: engineCalls },
          };
        }
        return {
          text: "Created and validated eval.scm.",
          usage: { inputTokens: 10, outputTokens: 4 },
          stopReason: "end_turn",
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
    const readTool = defineTool({
      name: "read_file",
      description: "Read source.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ path: z.string() }).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "interpreter source" };
      },
    });
    const bashTool = defineTool({
      name: "bash",
      description: "Validate.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "exit_code: 0\nstdout:\nvalidation passed\n" };
      },
    });
    const orchestration = v14Config();
    const instruction = "Write a file eval.scm that implements the requested evaluator.";
    const session = await RunSession.create({
      dataDirectory,
      instruction,
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 18 },
        orchestration,
      },
    });
    const tools = [bashTool, readTool, writeTool];
    const checkpointManager = new GitCheckpointManager({
      workspace,
      runId: session.id,
      dataDirectory,
    });
    const run = await new AgentRunner({
      session,
      engine,
      tools,
      workspace,
      system: "Create and validate the requested workspace deliverable.",
      instruction,
      params: { maxTokens: 1_000 },
      maxTurns: 18,
      orchestration,
      checkpointManager,
    }).run();

    expect(run).toMatchObject({ status: "completed", turns: 15, text: "Created and validated eval.scm." });
    expect(engineCalls).toBe(15);
    expect(liveToolCalls).toBe(13);
    expect(await readFile(join(workspace, "eval.scm"), "utf8")).toBe("(display \"implemented\")\n");
    expect(requests[6]?.params.toolChoice).toEqual({ name: "write_file" });
    expect(requests[12]?.params.toolChoice).toEqual({ name: "write_file" });
    expect(JSON.stringify(requests[6]?.messages)).toContain("comment-only scratch note");

    const events = await readTraceFile(session.writer.path);
    const ends = turnEnds(events);
    expect(ends.slice(0, 13).map((event) => event.consecutiveNoProgressTurns)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 0,
    ]);
    expect(events).toContainEqual(expect.objectContaining({
      type: "tool.error",
      payload: expect.objectContaining({
        callId: "write-7",
        code: "NON_MATERIAL_REQUESTED_DELIVERABLE_WRITE",
        failureClass: "semantic",
      }),
    }));

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools,
    });
    expect(replay.run).toMatchObject({ status: run.status, turns: run.turns, text: run.text });
    expect(engineCalls).toBe(15);
    expect(liveToolCalls).toBe(13);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v15 reopens bounded tools after unresolved completion without discarding successful validation", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-v15-completion-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-v15-completion-replay-");
    const workspace = await temporaryDirectory("gapmeter-v15-completion-workspace-");
    await initializeGitRepository(workspace);
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const responses: ChatResponse[] = [
      {
        toolCalls: [{
          name: "write_file",
          argsJson: JSON.stringify({ path: "eval.scm", content: "(display 42)\n" }),
          callId: "write",
        }],
        usage: { inputTokens: 10, outputTokens: 3 },
        stopReason: "tool_use",
        raw: { turn: 1 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "python3 -c \"assert True\" # broad-pass" }),
          callId: "broad-pass",
        }],
        usage: { inputTokens: 10, outputTokens: 3 },
        stopReason: "tool_use",
        raw: { turn: 2 },
      },
      {
        text: "I still need to verify one explicit interface before I can finish.",
        usage: { inputTokens: 10, outputTokens: 8 },
        stopReason: "end_turn",
        raw: { turn: 3 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "python3 -c \"assert True\" # broken-command" }),
          callId: "broken-command",
        }],
        usage: { inputTokens: 10, outputTokens: 3 },
        stopReason: "tool_use",
        raw: { turn: 4 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "python3 -c \"assert True\" # excessive-stress" }),
          callId: "excessive-stress",
        }],
        usage: { inputTokens: 10, outputTokens: 3 },
        stopReason: "tool_use",
        raw: { turn: 5 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "python3 -c \"assert True\" # targeted-pass" }),
          callId: "targeted-pass",
        }],
        usage: { inputTokens: 10, outputTokens: 3 },
        stopReason: "tool_use",
        raw: { turn: 6 },
      },
      {
        text: "Created and validated eval.scm.",
        usage: { inputTokens: 10, outputTokens: 5 },
        stopReason: "end_turn",
        raw: { turn: 7 },
      },
    ];
    const engine: Engine = {
      id: "v15-completion-script",
      model: "v15-completion-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        const response = responses[engineCalls];
        engineCalls += 1;
        if (!response) throw new Error("Unexpected extra model call");
        return response;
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
    const bashTool = defineTool({
      name: "bash",
      description: "Validate the requested deliverable.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async (input) => {
        liveToolCalls += 1;
        if (input.command.includes("broken-command")) {
          throw new Error("validation script used an unset variable");
        }
        if (input.command.includes("excessive-stress")) {
          throw new Error("optional stress test exceeded a runtime guard");
        }
        return { output: "exit_code: 0\nstdout:\nALL_ASSERTIONS_PASSED\n" };
      },
    });
    const orchestration = v15Config();
    const instruction = "Write a file eval.scm that implements the requested evaluator.";
    const session = await RunSession.create({
      dataDirectory,
      instruction,
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 10 },
        orchestration,
      },
    });
    const tools = [bashTool, writeTool];
    const checkpointManager = new GitCheckpointManager({
      workspace,
      runId: session.id,
      dataDirectory,
    });
    const run = await new AgentRunner({
      session,
      engine,
      tools,
      workspace,
      system: "Create and validate the requested workspace deliverable.",
      instruction,
      params: { maxTokens: 1_000 },
      maxTurns: 10,
      orchestration,
      checkpointManager,
    }).run();

    expect(run).toMatchObject({
      status: "completed",
      turns: 7,
      text: "Created and validated eval.scm.",
    });
    expect(engineCalls).toBe(7);
    expect(liveToolCalls).toBe(5);
    expect(requests[2]?.tools).toEqual([]);
    expect(requests[3]?.tools.map((tool) => tool.name)).toEqual(["bash", "write_file"]);

    const events = await readTraceFile(session.writer.path);
    const requestsByPhase = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect(requestsByPhase.map((event) => event.payload.orchestration?.phase)).toEqual([
      "work",
      "work",
      "final_response",
      "work",
      "validate",
      "validate",
      "final_response",
    ]);
    const ends = turnEnds(events);
    expect(ends[2]).toMatchObject({
      stopReason: UNRESOLVED_COMPLETION_RESPONSE_STOP_REASON,
      affirmativeValidationCompleted: true,
      consecutiveValidationFailureTurns: 0,
      finalizationInterventions: 1,
    });
    expect(ends.slice(3, 6).map((event) => event.consecutiveValidationFailureTurns)).toEqual([
      1,
      2,
      0,
    ]);
    expect(ends[5]).toMatchObject({ affirmativeValidationCompleted: true });

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools,
    });
    expect(replay.run).toMatchObject({ status: run.status, turns: run.turns, text: run.text });
    expect(engineCalls).toBe(7);
    expect(liveToolCalls).toBe(5);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v16 tracks every concrete directive path and replays specification-anchored validation", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-v16-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-v16-replay-");
    const workspace = await temporaryDirectory("gapmeter-v16-workspace-");
    await initializeGitRepository(workspace);
    const instruction = [
      "Create a file /app/service.proto containing the public protocol.",
      "Create /app/server.py, in which you implement the service.",
      "The existing /app/reference.json is input data, not an output.",
    ].join("\n");
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const responses: ChatResponse[] = [
      {
        toolCalls: [
          {
            name: "write_file",
            argsJson: JSON.stringify({ path: "/app/service.proto", content: "service Example {}\n" }),
            callId: "write-protocol",
          },
          {
            name: "write_file",
            argsJson: JSON.stringify({ path: "/app/server.py", content: "class Server:\n    pass\n" }),
            callId: "write-server",
          },
        ],
        usage: { inputTokens: 10, outputTokens: 10 },
        stopReason: "tool_use",
        raw: { turn: 1 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({
            command:
              "python3 -c \"from pathlib import Path; assert 'Example' in Path('service.proto').read_text(); assert 'Server' in Path('server.py').read_text()\"",
          }),
          callId: "validate-literal-interface",
        }],
        usage: { inputTokens: 10, outputTokens: 5 },
        stopReason: "tool_use",
        raw: { turn: 2 },
      },
      {
        text: "Created and validated both requested service artifacts.",
        usage: { inputTokens: 10, outputTokens: 5 },
        stopReason: "end_turn",
        raw: { turn: 3 },
      },
    ];
    const engine: Engine = {
      id: "v16-multi-output-script",
      model: "v16-multi-output-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        const response = responses[engineCalls];
        engineCalls += 1;
        if (!response) throw new Error("Unexpected extra model call");
        return response;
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
        const path = input.path.startsWith("/app/") ? input.path.slice("/app/".length) : input.path;
        await writeFile(join(context.workspace, path), input.content, "utf8");
        return { output: `Wrote ${path}` };
      },
    });
    const bashTool = defineTool({
      name: "bash",
      description: "Validate the requested artifacts.",
      sideEffect: "none",
      progressRole: "none",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "exit_code: 0\nstdout:\nALL_ASSERTIONS_PASSED\n" };
      },
    });
    const orchestration = v16Config();
    const session = await RunSession.create({
      dataDirectory,
      instruction,
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 5 },
        orchestration,
      },
    });
    const tools = [bashTool, writeTool];
    const checkpointManager = new GitCheckpointManager({
      workspace,
      runId: session.id,
      dataDirectory,
    });
    const run = await new AgentRunner({
      session,
      engine,
      tools,
      workspace,
      system: "Implement the exact public interface from the task.",
      instruction,
      params: { maxTokens: 1_000 },
      maxTurns: 5,
      orchestration,
      checkpointManager,
    }).run();

    expect(run).toMatchObject({
      status: "completed",
      turns: 3,
      text: "Created and validated both requested service artifacts.",
    });
    expect(engineCalls).toBe(3);
    expect(liveToolCalls).toBe(3);
    const events = await readTraceFile(session.writer.path);
    const modelRequests = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect(modelRequests[0]?.payload.orchestration).toMatchObject({
      requiredDeliverablePaths: ["service.proto", "server.py"],
      requireSpecificationAnchoredValidation: true,
    });
    expect(JSON.stringify(requests[0]?.messages)).toContain("SPECIFICATION ANCHOR");
    expect(turnEnds(events)[0]).toMatchObject({
      requiredDeliverablesSatisfied: true,
      satisfiedDeliverablePaths: ["server.py", "service.proto"],
    });

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools,
    });
    expect(replay.run).toMatchObject({ status: run.status, turns: run.turns, text: run.text });
    expect(engineCalls).toBe(3);
    expect(liveToolCalls).toBe(3);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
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

  test("v17 discards truncated completion prose, reopens tools, and replays exactly", async () => {
    const repeatedCompletion = "I will validate the current draft. ".repeat(1_000);
    const scenario = await runEmptyCompletionScenario([
      {
        text: repeatedCompletion,
        usage: { inputTokens: 10, outputTokens: 4_096 },
        stopReason: "max_tokens",
        raw: { final: "truncated-loop" },
      },
      {
        toolCalls: [{
          name: "write_file",
          argsJson: '{"path":"answer.txt","content":"corrected\\n"}',
          callId: "correct-answer",
        }],
        usage: { inputTokens: 10, outputTokens: 3 },
        stopReason: "tool_use",
        raw: { recovery: "correction" },
      },
      {
        toolCalls: [{ name: "inspect", argsJson: "{}", callId: "inspect-correction" }],
        usage: { inputTokens: 10, outputTokens: 2 },
        stopReason: "tool_use",
        raw: { recovery: "validation" },
      },
      {
        text: "Ready to report.",
        usage: { inputTokens: 10, outputTokens: 3 },
        stopReason: "end_turn",
        raw: { recovery: "finalize" },
      },
    ], v17Config(), 8);

    expect(scenario.run).toMatchObject({
      status: "completed",
      turns: 7,
      text: "Ready to report.",
    });
    expect(scenario.counters).toEqual({ engineCalls: 7, liveToolCalls: 4 });
    expect(await readFile(join(scenario.session.workspace, "answer.txt"), "utf8")).toBe("corrected\n");
    expect(scenario.requests[3]?.tools).toEqual([]);
    expect(scenario.requests[4]?.tools?.length).toBeGreaterThan(0);
    const recoveryContext = JSON.stringify(scenario.requests[4]?.messages);
    expect(recoveryContext).toContain(TRUNCATED_COMPLETION_ASSISTANT_MARKER);
    expect(recoveryContext).toContain(TRUNCATED_COMPLETION_RECOVERY_FEEDBACK);
    expect(recoveryContext).not.toContain(repeatedCompletion);

    const events = await readTraceFile(scenario.session.writer.path);
    expect(turnEnds(events).map((turn) => turn.stopReason)).toContain(
      TRUNCATED_COMPLETION_RECOVERY_STOP_REASON,
    );
    expect(events.filter((event) => event.type === "tool.call")).toHaveLength(4);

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
    expect(scenario.counters).toEqual({ engineCalls: 7, liveToolCalls: 4 });
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v18 requires validation after a requested-path mutation and rejects ongoing final prose", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-v18-validation-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-v18-validation-replay-");
    const workspace = await temporaryDirectory("gapmeter-v18-validation-workspace-");
    await initializeGitRepository(workspace);
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const responses: ChatResponse[] = [
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({
            command:
              'python3 -c "from pathlib import Path; '
              + 'raise SystemExit(1) if False else None; '
              + 'Path(\'answer.txt\').write_text(\'done\\n\')"',
          }),
          callId: "mutate-with-precondition",
        }],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { turn: 1 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({
            command:
              'python3 -c "from pathlib import Path; '
              + 'assert Path(\'answer.txt\').read_text() == \'done\\n\'"',
          }),
          callId: "independent-validation",
        }],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { turn: 2 },
      },
      {
        text: "Confirming the result and verifying the final output now.",
        usage: { inputTokens: 10, outputTokens: 8 },
        stopReason: "end_turn",
        raw: { turn: 3 },
      },
      {
        text: "Created and independently validated answer.txt.",
        usage: { inputTokens: 10, outputTokens: 6 },
        stopReason: "end_turn",
        raw: { turn: 4 },
      },
    ];
    const engine: Engine = {
      id: "v18-independent-validation-script",
      model: "v18-independent-validation-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        const response = responses[engineCalls];
        engineCalls += 1;
        if (!response) throw new Error("Unexpected extra model call");
        return response;
      },
    };
    const bashTool = defineTool({
      name: "bash",
      description: "Mutate or validate the requested deliverable.",
      sideEffect: "workspace",
      progressRole: "possible_workspace_write",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async (input, context) => {
        liveToolCalls += 1;
        if (input.command.includes("write_text")) {
          await writeFile(join(context.workspace, "answer.txt"), "done\n", "utf8");
          return { output: "exit_code: 0\nstdout:\nupdated\n" };
        }
        expect(await readFile(join(context.workspace, "answer.txt"), "utf8")).toBe("done\n");
        return { output: "exit_code: 0\nstdout:\nvalidation passed\n" };
      },
    });
    const orchestration = v18Config();
    const instruction = "Write a file answer.txt containing exactly done followed by a newline.";
    const session = await RunSession.create({
      dataDirectory,
      instruction,
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 6 },
        orchestration,
      },
    });
    const checkpointManager = new GitCheckpointManager({
      workspace,
      runId: session.id,
      dataDirectory,
    });
    const run = await new AgentRunner({
      session,
      engine,
      tools: [bashTool],
      workspace,
      system: "Create and validate the requested workspace deliverable.",
      instruction,
      params: { maxTokens: 1_000 },
      maxTurns: 6,
      orchestration,
      checkpointManager,
    }).run();

    expect(run).toMatchObject({
      status: "completed",
      turns: 4,
      text: "Created and independently validated answer.txt.",
    });
    expect(engineCalls).toBe(4);
    expect(liveToolCalls).toBe(2);
    expect(requests[1]?.tools.map((tool) => tool.name)).toEqual(["bash"]);
    expect(requests[2]?.tools).toEqual([]);
    expect(requests[3]?.tools.map((tool) => tool.name)).toEqual(["bash"]);

    const events = await readTraceFile(session.writer.path);
    const ends = turnEnds(events);
    expect(ends[0]).toMatchObject({
      affirmativeValidationCompleted: false,
      requiredDeliverablesSatisfied: true,
    });
    expect(ends[1]).toMatchObject({ affirmativeValidationCompleted: true });
    expect(ends[2]).toMatchObject({
      stopReason: UNRESOLVED_COMPLETION_RESPONSE_STOP_REASON,
      affirmativeValidationCompleted: true,
    });

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools: [bashTool],
    });
    expect(replay.run).toMatchObject({ status: run.status, turns: run.turns, text: run.text });
    expect(engineCalls).toBe(4);
    expect(liveToolCalls).toBe(2);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v19 completes honestly after bounded environment-blocked validation and replays exactly", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-v19-environment-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-v19-environment-replay-");
    const workspace = await temporaryDirectory("gapmeter-v19-environment-workspace-");
    await initializeGitRepository(workspace);
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const responses: ChatResponse[] = [
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "printf 'done\\n' > answer.txt" }),
          callId: "write-answer",
        }],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { turn: 1 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "python -c 'import required_runtime'" }),
          callId: "missing-python-alias",
        }],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { turn: 2 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "python3 -c 'import required_runtime'" }),
          callId: "missing-dependency",
        }],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { turn: 3 },
      },
      {
        text: "Created answer.txt. Exact runtime validation was unavailable because the dependency was absent.",
        usage: { inputTokens: 10, outputTokens: 12 },
        stopReason: "end_turn",
        raw: { turn: 4 },
      },
    ];
    const engine: Engine = {
      id: "v19-environment-block-script",
      model: "v19-environment-block-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        const response = responses[engineCalls];
        engineCalls += 1;
        if (!response) throw new Error("Unexpected extra model call");
        return response;
      },
    };
    const bashTool = defineTool({
      name: "bash",
      description: "Write or validate the requested deliverable.",
      sideEffect: "workspace",
      progressRole: "possible_workspace_write",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async (input, context) => {
        liveToolCalls += 1;
        if (input.command.includes("answer.txt")) {
          await writeFile(join(context.workspace, "answer.txt"), "done\n", "utf8");
          return { output: "exit_code: 0\nstdout:\nupdated\n" };
        }
        if (input.command.startsWith("python ")) {
          throw new ToolExecutionError("Shell command could not be invoked (exit 127)", {
            failureClass: "not_found",
            code: "BASH_COMMAND_NOT_FOUND",
            output: "exit_code: 127\nstderr:\npython: command not found\n",
          });
        }
        throw new ToolExecutionError("Shell command failed with exit code 1", {
          failureClass: "semantic",
          code: "BASH_NONZERO_EXIT",
          output: "exit_code: 1\nstderr:\nModuleNotFoundError: No module named 'required_runtime'\n",
        });
      },
    });
    const orchestration = v19Config();
    const instruction = "Write a file answer.txt containing exactly done followed by a newline.";
    const session = await RunSession.create({
      dataDirectory,
      instruction,
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 6 },
        orchestration,
      },
    });
    const checkpointManager = new GitCheckpointManager({
      workspace,
      runId: session.id,
      dataDirectory,
    });
    const run = await new AgentRunner({
      session,
      engine,
      tools: [bashTool],
      workspace,
      system: "Create the requested deliverable and validate it when its runtime is available.",
      instruction,
      params: { maxTokens: 1_000 },
      maxTurns: 6,
      orchestration,
      checkpointManager,
    }).run();

    expect(run).toMatchObject({
      status: "completed",
      turns: 4,
      text: "Created answer.txt. Exact runtime validation was unavailable because the dependency was absent.",
    });
    expect(engineCalls).toBe(4);
    expect(liveToolCalls).toBe(3);
    expect(requests[3]?.tools).toEqual([]);

    const events = await readTraceFile(session.writer.path);
    const ends = turnEnds(events);
    expect(ends.slice(0, 3).map((event) => ({
      validationFailures: event.consecutiveValidationFailureTurns,
      environmentBlocks: event.consecutiveValidationEnvironmentBlockTurns,
    }))).toEqual([
      { validationFailures: 0, environmentBlocks: 0 },
      { validationFailures: 0, environmentBlocks: 1 },
      { validationFailures: 0, environmentBlocks: 2 },
    ]);
    expect(ends[3]).toMatchObject({ affirmativeValidationCompleted: false });

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools: [bashTool],
    });
    expect(replay.run).toMatchObject({ status: run.status, turns: run.turns, text: run.text });
    expect(engineCalls).toBe(4);
    expect(liveToolCalls).toBe(3);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v20 keeps path-policy errors out of environment blocks and replays bounded recovery", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-v20-capability-data-");
    const replayDataDirectory = await temporaryDirectory("gapmeter-v20-capability-replay-");
    const workspace = await temporaryDirectory("gapmeter-v20-capability-workspace-");
    await initializeGitRepository(workspace);
    const requests: ChatRequest[] = [];
    let engineCalls = 0;
    let liveToolCalls = 0;
    const responses: ChatResponse[] = [
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "printf 'done\\n' > answer.txt" }),
          callId: "write-answer-v20",
        }],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { turn: 1 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "/usr/local/bin/python3 -c 'assert True'" }),
          callId: "path-policy-error",
        }],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { turn: 2 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "python3 -c 'import required_runtime'" }),
          callId: "missing-dependency-v20-1",
        }],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { turn: 3 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "python3 -c 'import required_runtime'" }),
          callId: "missing-dependency-v20-2",
        }],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { turn: 4 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "python3 -m pip install required_runtime" }),
          callId: "dependency-recovery-install",
        }],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { turn: 5 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "python3 -c 'import required_runtime; print(\"ready\")'" }),
          callId: "dependency-recovery-import-only",
        }],
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
        raw: { turn: 6 },
      },
      {
        toolCalls: [{
          name: "bash",
          argsJson: JSON.stringify({ command: "python3 -c 'import required_runtime; assert 2 + 2 == 4'" }),
          callId: "post-recovery-acceptance-validation",
        }],
        usage: { inputTokens: 10, outputTokens: 5 },
        stopReason: "tool_use",
        raw: { turn: 7 },
      },
      {
        text: "Created answer.txt and completed focused acceptance validation.",
        usage: { inputTokens: 10, outputTokens: 9 },
        stopReason: "end_turn",
        raw: { turn: 8 },
      },
    ];
    const engine: Engine = {
      id: "v20-capability-script",
      model: "v20-capability-script-1",
      async chat(request): Promise<ChatResponse> {
        requests.push(structuredClone(request));
        const response = responses[engineCalls];
        engineCalls += 1;
        if (!response) throw new Error("Unexpected extra model call");
        return response;
      },
    };
    const bashTool = defineTool({
      name: "bash",
      description: "Write or validate the requested deliverable.",
      sideEffect: "workspace",
      progressRole: "possible_workspace_write",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async (input, context) => {
        liveToolCalls += 1;
        if (input.command.includes("answer.txt")) {
          await writeFile(join(context.workspace, "answer.txt"), "done\n", "utf8");
          return { output: "exit_code: 0\nstdout:\nupdated\n" };
        }
        if (input.command.startsWith("/usr/local/")) {
          throw new ToolExecutionError("Path escapes the workspace", {
            failureClass: "permission",
            code: "WORKSPACE_ESCAPE",
            output: "The absolute executable path is outside the workspace jail.",
          });
        }
        if (input.command.includes("pip install")) {
          return { output: "exit_code: 0\nstdout:\ninstalled\n" };
        }
        if (input.command.includes("print(\"ready\")")) {
          return { output: "exit_code: 0\nstdout:\nready\n" };
        }
        if (input.command.includes("assert 2 + 2 == 4")) {
          return { output: "exit_code: 0\nstdout:\nvalidated\n" };
        }
        if (input.command.includes("required_runtime")) {
          throw new ToolExecutionError("Shell command failed with exit code 1", {
            failureClass: "semantic",
            code: "BASH_NONZERO_EXIT",
            output: "exit_code: 1\nstderr:\nModuleNotFoundError: No module named 'required_runtime'\n",
          });
        }
        return { output: "exit_code: 0\nstdout:\nvalidated\n" };
      },
    });
    const orchestration = v20Config();
    const instruction = "Write a file answer.txt containing exactly done followed by a newline.";
    const session = await RunSession.create({
      dataDirectory,
      instruction,
      engine: engine.id,
      model: engine.model,
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 8 },
        allowNetwork: true,
        orchestration,
      },
    });
    const checkpointManager = new GitCheckpointManager({
      workspace,
      runId: session.id,
      dataDirectory,
    });
    const run = await new AgentRunner({
      session,
      engine,
      tools: [bashTool],
      workspace,
      system: "Create the requested deliverable and validate it when its runtime is available.",
      instruction,
      params: { maxTokens: 1_000 },
      maxTurns: 8,
      orchestration,
      allowNetwork: true,
      checkpointManager,
    }).run();

    expect(run).toMatchObject({
      status: "completed",
      turns: 8,
      text: "Created answer.txt and completed focused acceptance validation.",
    });
    expect(engineCalls).toBe(8);
    expect(liveToolCalls).toBe(7);
    expect(requests[7]?.tools).toEqual([]);

    const events = await readTraceFile(session.writer.path);
    const modelRequests = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    );
    expect(modelRequests[4]?.payload.orchestration).toMatchObject({
      phase: "validate",
      reason: "validation_dependency_recovery",
      validationDependencyRecoveryAvailable: true,
      validationDependencyRecoveryTurnsUsed: 0,
      validationDependencyRecoveryTurnsRemaining: 2,
      excludePathPolicyValidationEnvironmentBlockers: true,
    });
    expect(modelRequests[5]?.payload.orchestration).toMatchObject({
      phase: "validate",
      reason: "validation_dependency_recovery",
      consecutiveValidationEnvironmentBlockTurns: 0,
      validationDependencyRecoveryTurnsUsed: 1,
      validationDependencyRecoveryTurnsRemaining: 1,
    });
    expect(modelRequests[6]?.payload.orchestration).toMatchObject({
      phase: "work",
      completionRequiresAffirmativeValidation: true,
      validationDependencyRecoveryTurnsUsed: 2,
      validationDependencyRecoveryTurnsRemaining: 0,
    });
    expect(modelRequests[6]?.payload.orchestration?.reason).not.toBe("validation_environment_blocked");
    const ends = turnEnds(events);
    expect(ends.slice(0, 7).map((event) => ({
      validationFailures: event.consecutiveValidationFailureTurns,
      environmentBlocks: event.consecutiveValidationEnvironmentBlockTurns,
      recoveryTurnsUsed: event.validationDependencyRecoveryTurnsUsed,
    }))).toEqual([
      { validationFailures: 0, environmentBlocks: 0, recoveryTurnsUsed: 0 },
      { validationFailures: 1, environmentBlocks: 0, recoveryTurnsUsed: 0 },
      { validationFailures: 0, environmentBlocks: 1, recoveryTurnsUsed: 0 },
      { validationFailures: 0, environmentBlocks: 2, recoveryTurnsUsed: 0 },
      { validationFailures: 0, environmentBlocks: 0, recoveryTurnsUsed: 1 },
      { validationFailures: 0, environmentBlocks: 0, recoveryTurnsUsed: 2 },
      { validationFailures: 0, environmentBlocks: 0, recoveryTurnsUsed: 2 },
    ]);
    expect(ends[5]).toMatchObject({ affirmativeValidationCompleted: false });
    expect(ends[6]).toMatchObject({ affirmativeValidationCompleted: true });

    const replay = await replayDeterministically({
      sourceTracePath: session.writer.path,
      targetDataDirectory: replayDataDirectory,
      tools: [bashTool],
    });
    expect(replay.run).toMatchObject({ status: run.status, turns: run.turns, text: run.text });
    expect(engineCalls).toBe(8);
    expect(liveToolCalls).toBe(7);
    expect((await readTraceFile(replay.tracePath)).map(semanticEvent)).toEqual(events.map(semanticEvent));
  });

  test("v20 preserves recovery usage and accepts a truthful last-turn status across resume", async () => {
    const dataDirectory = await temporaryDirectory("gapmeter-v20-recovery-resume-data-");
    const workspace = await temporaryDirectory("gapmeter-v20-recovery-resume-workspace-");
    await writeFile(join(workspace, "answer.txt"), "done\n", "utf8");
    const orchestration = v20Config();
    const instruction = "Write a file answer.txt containing exactly done followed by a newline.";
    const session = await RunSession.create({
      dataDirectory,
      instruction,
      engine: "v20-recovery-resume-script",
      model: "v20-recovery-resume-script-1",
      workspace,
      resolvedConfig: {
        params: { maxTokens: 1_000 },
        limits: { maxTurns: 2 },
        allowNetwork: true,
        orchestration,
      },
    });
    await session.startTurn(1);
    await session.bus.emit({
      type: "model.response",
      payload: { text: "Runtime validation is still unavailable.", stopReason: "end_turn" },
    });
    await session.bus.emit({
      type: "turn.end",
      payload: {
        turn: 1,
        stopReason: AFFIRMATIVE_VALIDATION_REQUIRED_STOP_REASON,
        toolCalls: 0,
        workspaceChanged: false,
        workspaceDiffersFromBaseline: true,
        consecutiveNoProgressTurns: 3,
        consecutiveValidationFailureTurns: 0,
        consecutiveValidationEnvironmentBlockTurns: 0,
        validationDependencyRecoveryTurnsUsed: 1,
        requiredDeliverablesSatisfied: true,
        satisfiedDeliverablePaths: ["answer.txt"],
        affirmativeValidationCompleted: false,
        emptyCompletionRetriesUsed: 0,
        finalizationInterventions: 0,
      },
    });
    await session.pause("simulated safe restart after one dependency recovery turn");

    let engineCalls = 0;
    let liveToolCalls = 0;
    const engine: Engine = {
      id: "v20-recovery-resume-script",
      model: "v20-recovery-resume-script-1",
      async chat(): Promise<ChatResponse> {
        engineCalls += 1;
        return {
          text: "Created answer.txt, but acceptance validation is not passing.",
          usage: { inputTokens: 10, outputTokens: 9 },
          stopReason: "end_turn",
          raw: { resumed: true },
        };
      },
    };
    const bashTool = defineTool({
      name: "bash",
      description: "Run a workspace command.",
      sideEffect: "workspace",
      progressRole: "possible_workspace_write",
      inputSchema: z.object({ command: z.string() }).strict(),
      execute: async () => {
        liveToolCalls += 1;
        return { output: "unexpected" };
      },
    });
    const resumed = await RunSession.resume(session.writer.path);
    const run = await new AgentRunner({
      session: resumed,
      engine,
      tools: [bashTool],
      workspace: resumed.workspace,
      system: "Finish honestly after bounded validation recovery.",
      instruction,
      params: { maxTokens: 1_000 },
      maxTurns: 2,
      orchestration,
      allowNetwork: true,
    }).run();

    expect(run).toMatchObject({
      status: "completed",
      turns: 2,
      text: "Created answer.txt, but acceptance validation is not passing.",
    });
    expect(engineCalls).toBe(1);
    expect(liveToolCalls).toBe(0);
    const events = await readTraceFile(session.writer.path);
    const resumedRequest = events.filter(
      (event): event is KernelEvent<EventPayload<"model.request">> => event.type === "model.request",
    ).at(-1);
    expect(resumedRequest?.payload.toolsOffered).toEqual([]);
    expect(resumedRequest?.payload.orchestration).toMatchObject({
      phase: "final_response",
      reason: "final_response_reserve",
      validationDependencyRecoveryTurnsUsed: 1,
      validationDependencyRecoveryTurnsRemaining: 0,
    });
    expect(turnEnds(events).at(-1)?.validationDependencyRecoveryTurnsUsed).toBe(1);
  });
});
