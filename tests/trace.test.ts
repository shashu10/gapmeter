import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseKernelEvent, SCHEMA_VERSION } from "../src/kernel/events.ts";
import { createId } from "../src/kernel/id.ts";
import { foldRun, RunSession } from "../src/kernel/run.ts";
import { readTraceFile, TraceInvariantError, TraceWriter } from "../src/kernel/trace.ts";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "gapmeter-trace-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function runStartPayload() {
  return {
    instruction: "test the trace",
    engine: "scripted",
    model: "scripted-1",
    workspace: "/workspace",
    resolvedConfig: {},
    toolSchemaVersion: "1",
  };
}

describe("event schema", () => {
  test("accepts additive fields and rejects malformed known fields", () => {
    const valid = {
      schemaVersion: SCHEMA_VERSION,
      id: createId(),
      runId: createId(),
      seq: 0,
      ts: new Date().toISOString(),
      type: "run.start",
      payload: { ...runStartPayload(), futurePayloadField: true },
      sideEffect: "none",
      futureEventField: "kept",
    };

    expect(parseKernelEvent(valid).payload).toMatchObject({ futurePayloadField: true });
    expect(() => parseKernelEvent({ ...valid, payload: { ...runStartPayload(), engine: "" } })).toThrow();
  });
});

describe("append-only traces", () => {
  test("serializes concurrent appends into contiguous JSONL", async () => {
    const traceDirectory = await temporaryDirectory();
    const writer = await TraceWriter.create({ traceDirectory, runId: createId() });
    await writer.append({ type: "run.start", payload: runStartPayload() });

    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        writer.append({ type: "turn.start", payload: { turn: index + 1 } }),
      ),
    );
    await writer.append({ type: "run.end", payload: { status: "completed" } });

    const events = await readTraceFile(writer.path);
    expect(events).toHaveLength(42);
    expect(events.map((event) => event.seq)).toEqual(Array.from({ length: 42 }, (_, index) => index));
    expect(events.at(-1)?.type).toBe("run.end");
    await expect(writer.append({ type: "turn.start", payload: { turn: 41 } })).rejects.toBeInstanceOf(TraceInvariantError);
  });

  test("reopens an active trace at the next sequence", async () => {
    const traceDirectory = await temporaryDirectory();
    const writer = await TraceWriter.create({ traceDirectory, runId: createId() });
    await writer.append({ type: "run.start", payload: runStartPayload() });
    await writer.append({ type: "turn.start", payload: { turn: 1 } });

    const reopened = await TraceWriter.reopen({ path: writer.path });
    const event = await reopened.append({ type: "turn.end", payload: { turn: 1, stopReason: "done", toolCalls: 0 } });
    expect(event.seq).toBe(2);
  });

  test("ignores and optionally repairs only an incomplete final fragment", async () => {
    const traceDirectory = await temporaryDirectory();
    const writer = await TraceWriter.create({ traceDirectory, runId: createId() });
    await writer.append({ type: "run.start", payload: runStartPayload() });
    const committed = await readFile(writer.path);
    await appendFile(writer.path, '{"schemaVersion":1,"id":"torn', "utf8");

    expect(await readTraceFile(writer.path)).toHaveLength(1);
    await readTraceFile(writer.path, { repairTornTail: true });
    expect(await readFile(writer.path)).toEqual(committed);
  });
});

describe("run lifecycle", () => {
  test("resumes unterminated runs and rejects terminal runs", async () => {
    const dataDirectory = await temporaryDirectory();
    const active = await RunSession.create({
      dataDirectory,
      instruction: "resume me",
      engine: "scripted",
      model: "scripted-1",
      workspace: "/workspace",
    });
    await active.startTurn(1);
    await active.endTurn(1, "tool_calls", 0);

    const resumed = await RunSession.resume(active.writer.path);
    const activeEvents = await readTraceFile(active.writer.path);
    expect(activeEvents.at(-1)?.type).toBe("run.resume");
    expect(foldRun(activeEvents).status).toBe("running");

    await resumed.end("completed");
    await expect(RunSession.resume(active.writer.path)).rejects.toBeInstanceOf(TraceInvariantError);

    const unsafe = await RunSession.create({
      dataDirectory: await temporaryDirectory(),
      instruction: "crash mid-turn",
      engine: "scripted",
      model: "scripted-1",
      workspace: "/workspace",
    });
    await unsafe.startTurn(1);
    await expect(RunSession.resume(unsafe.writer.path)).rejects.toThrow("completed turn checkpoint");
  });
});
