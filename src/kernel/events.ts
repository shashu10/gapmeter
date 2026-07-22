import { z } from "zod";

export const SCHEMA_VERSION = 1 as const;

export const EventTypeSchema = z.enum([
  "run.start",
  "run.end",
  "run.checkpoint",
  "run.resume",
  "run.branch",
  "run.pause",
  "turn.start",
  "turn.end",
  "model.request",
  "model.response",
  "model.error",
  "tool.call",
  "tool.result",
  "tool.error",
  "tool.recovery",
  "context.assembled",
  "context.evicted",
  "context.compacted",
  "budget.tick",
  "budget.exceeded",
  "escalation.request",
]);

export type EventType = z.infer<typeof EventTypeSchema>;

export const SideEffectSchema = z.enum(["none", "workspace", "external"]);
export type SideEffect = z.infer<typeof SideEffectSchema>;

export const CostSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    usd: z.number().nonnegative().optional(),
  })
  .passthrough();

export type Cost = z.infer<typeof CostSchema>;

export const BlobRefSchema = z
  .object({
    algorithm: z.literal("sha256"),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().nonnegative(),
    mediaType: z.string().min(1),
  })
  .passthrough();

export type BlobRef = z.infer<typeof BlobRefSchema>;
export const StoredContentSchema = z.union([z.string(), BlobRefSchema]);
export type StoredContent = z.infer<typeof StoredContentSchema>;

export const ToolCallSchema = z
  .object({
    name: z.string().min(1),
    argsJson: z.string(),
    callId: z.string().min(1),
  })
  .passthrough();

export const MessageRefSchema = z
  .object({
    role: z.enum(["user", "assistant", "tool"]),
    content: StoredContentSchema,
    toolCallId: z.string().optional(),
    toolCalls: z.array(ToolCallSchema).optional(),
  })
  .passthrough();

export type MessageRef = z.infer<typeof MessageRefSchema>;

const additiveObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).passthrough();

export const PayloadSchemas = {
  "run.start": additiveObject({
    instruction: StoredContentSchema,
    engine: z.string().min(1),
    model: z.string().min(1),
    workspace: z.string().min(1),
    resolvedConfig: z.record(z.string(), z.unknown()),
    toolSchemaVersion: z.string().min(1),
  }),
  "run.end": additiveObject({
    status: z.enum(["completed", "failed", "aborted"]),
    reason: z.string().optional(),
  }),
  "run.checkpoint": additiveObject({
    eventSeq: z.number().int().nonnegative(),
    gitCommit: z.string().min(1),
    gitRef: z.string().min(1),
    gitTree: z.string().min(1).optional(),
  }),
  "run.resume": additiveObject({
    fromSeq: z.number().int().nonnegative(),
    gitCommit: z.string().min(1).optional(),
    workspace: z.string().min(1).optional(),
  }),
  "run.branch": additiveObject({
    parentRunId: z.string().min(1),
    parentSeq: z.number().int().nonnegative(),
    parentEventId: z.string().min(1),
    gitCommit: z.string().min(1),
    overrides: z.record(z.string(), z.unknown()),
  }),
  "run.pause": additiveObject({ reason: z.string().optional() }),
  "turn.start": additiveObject({ turn: z.number().int().positive() }),
  "turn.end": additiveObject({
    turn: z.number().int().positive(),
    stopReason: z.string().min(1),
    toolCalls: z.number().int().nonnegative(),
    workspaceChanged: z.boolean().optional(),
    workspaceDiffersFromBaseline: z.boolean().optional(),
    consecutiveNoProgressTurns: z.number().int().nonnegative().optional(),
    consecutiveValidationFailureTurns: z.number().int().nonnegative().optional(),
    consecutiveValidationEnvironmentBlockTurns: z.number().int().nonnegative().optional(),
    validationDependencyRecoveryTurnsUsed: z.number().int().nonnegative().optional(),
    requiredDeliverablesSatisfied: z.boolean().optional(),
    satisfiedDeliverablePaths: z.array(z.string()).optional(),
    affirmativeValidationCompleted: z.boolean().optional(),
    validationEvidenceRejected: z.boolean().optional(),
    emptyCompletionRetriesUsed: z.number().int().nonnegative().optional(),
    finalizationInterventions: z.number().int().nonnegative().optional(),
  }),
  "model.request": additiveObject({
    engine: z.string().min(1),
    model: z.string().min(1),
    messages: z.array(MessageRefSchema),
    toolsOffered: z.array(z.string()),
    params: z.record(z.string(), z.unknown()),
    orchestration: z.record(z.string(), z.unknown()).optional(),
  }),
  "model.response": additiveObject({
    text: StoredContentSchema.optional(),
    toolCalls: z.array(ToolCallSchema).optional(),
    stopReason: z.string().min(1),
    raw: BlobRefSchema.optional(),
    assistantMessage: StoredContentSchema.optional(),
  }),
  "model.error": additiveObject({
    message: z.string(),
    retriable: z.boolean(),
    aborted: z.boolean().optional(),
  }),
  "tool.call": additiveObject({
    callId: z.string().min(1),
    tool: z.string().min(1),
    argsJson: z.string(),
    intentKey: z.string().min(1),
  }),
  "tool.result": additiveObject({
    callId: z.string().min(1),
    ok: z.literal(true),
    output: StoredContentSchema,
    durationMs: z.number().nonnegative(),
  }),
  "tool.error": additiveObject({
    callId: z.string().min(1),
    ok: z.literal(false),
    failureClass: z.enum(["schema", "transient", "permission", "not_found", "semantic", "budget"]),
    message: z.string(),
    code: z.string().min(1).optional(),
    hint: z.string().min(1).optional(),
    output: StoredContentSchema.optional(),
    retriable: z.boolean(),
    attempt: z.number().int().positive(),
  }),
  "tool.recovery": additiveObject({
    callId: z.string().min(1),
    strategy: z.enum(["dedup", "repair_args", "backoff_retry", "replan", "escalate", "abort"]),
  }),
  "context.assembled": additiveObject({
    ledger: z.record(z.string(), z.number().int().nonnegative()),
    totalTokens: z.number().int().nonnegative(),
    budgetTokens: z.number().int().positive(),
    evictions: z.number().int().nonnegative(),
    originalTokens: z.number().int().nonnegative().optional(),
    overBudget: z.boolean().optional(),
    exhausted: z.boolean().optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    policy: z.string().min(1).optional(),
    policyVersion: z.string().min(1).optional(),
  }),
  "context.evicted": additiveObject({
    source: z.string(),
    bytes: z.number().int().nonnegative(),
    id: z.string().min(1).optional(),
    reason: z.string().min(1).optional(),
    beforeTokens: z.number().int().nonnegative().optional(),
    afterTokens: z.number().int().nonnegative().optional(),
  }),
  "context.compacted": additiveObject({ beforeBytes: z.number().int().nonnegative(), afterBytes: z.number().int().nonnegative() }),
  "budget.tick": additiveObject({
    turnUsd: z.number().nonnegative(),
    runUsd: z.number().nonnegative(),
    capUsd: z.number().nonnegative(),
    byTool: z.record(z.string(), z.number().nonnegative()),
  }),
  "budget.exceeded": additiveObject({ kind: z.string(), limit: z.number().nonnegative(), observed: z.number().nonnegative() }),
  "escalation.request": additiveObject({ reason: z.string().min(1) }),
} satisfies Record<EventType, z.ZodType>;

const KernelEventBaseSchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    id: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/),
    runId: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/),
    parentRunId: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/).optional(),
    seq: z.number().int().nonnegative(),
    ts: z.string().datetime(),
    type: EventTypeSchema,
    payload: z.unknown(),
    cost: CostSchema.optional(),
    sideEffect: SideEffectSchema,
  })
  .passthrough();

export interface KernelEvent<T = unknown> {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  runId: string;
  parentRunId?: string;
  seq: number;
  ts: string;
  type: EventType;
  payload: T;
  cost?: Cost;
  sideEffect: SideEffect;
}

export function parseKernelEvent(value: unknown): KernelEvent {
  const event = KernelEventBaseSchema.parse(value);
  const payload = PayloadSchemas[event.type].parse(event.payload);
  return { ...event, payload } as KernelEvent;
}

export function parseEventPayload<T extends EventType>(type: T, payload: unknown): z.output<(typeof PayloadSchemas)[T]> {
  return PayloadSchemas[type].parse(payload) as z.output<(typeof PayloadSchemas)[T]>;
}

export type EventPayload<T extends EventType> = z.output<(typeof PayloadSchemas)[T]>;
