import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReplayDivergenceError, ReplayTape } from "../src/kernel/replay.ts";
import { createId } from "../src/kernel/id.ts";
import { readTraceFile, TraceWriter } from "../src/kernel/trace.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function sourceEvents() {
  const directory = await mkdtemp(join(tmpdir(), "gapmeter-replay-source-"));
  temporaryDirectories.push(directory);
  const writer = await TraceWriter.create({ traceDirectory: directory, runId: createId() });
  const start = await writer.append({
    type: "run.start",
    payload: {
      instruction: "task",
      engine: "scripted",
      model: "scripted-1",
      workspace: "/workspace",
      resolvedConfig: {},
      toolSchemaVersion: "1",
    },
  });
  const turn = await writer.append({ type: "turn.start", payload: { turn: 1 } });
  const end = await writer.append({ type: "run.end", payload: { status: "completed" } });
  return { events: await readTraceFile(writer.path), start, turn, end };
}

describe("ReplayTape", () => {
  test("matches semantic events while ignoring identity metadata", async () => {
    const { events, start, turn, end } = await sourceEvents();
    const tape = new ReplayTape(events);

    tape.observe({ ...start, id: createId(), runId: createId(), ts: new Date(0).toISOString() });
    tape.observe({ ...turn, id: createId(), runId: createId(), ts: new Date(1).toISOString() });
    tape.observe({ ...end, id: createId(), runId: createId(), ts: new Date(2).toISOString() });
    expect(() => tape.assertExhausted()).not.toThrow();
  });

  test("stops at the first semantic mismatch", async () => {
    const { events, start, turn } = await sourceEvents();
    const tape = new ReplayTape(events);
    tape.observe(start);

    expect(() => tape.observe({ ...turn, payload: { turn: 2 } })).toThrow(ReplayDivergenceError);
    expect(tape.cursor).toBe(1);
  });
});
