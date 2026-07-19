import { describe, expect, test } from "bun:test";
import { canonicalJson, sha256 } from "../src/kernel/canonical.ts";
import { MonotonicUlidFactory } from "../src/kernel/id.ts";

describe("canonical JSON", () => {
  test("sorts nested object keys while preserving array order", () => {
    const left = { zebra: 1, nested: { beta: true, alpha: [3, 2, 1] } };
    const right = { nested: { alpha: [3, 2, 1], beta: true }, zebra: 1 };

    expect(canonicalJson(left)).toBe(canonicalJson(right));
    expect(sha256(canonicalJson(left))).toBe(sha256(canonicalJson(right)));
  });

  test("rejects values that JSON would silently alter", () => {
    expect(() => canonicalJson({ missing: undefined })).toThrow();
    expect(() => canonicalJson({ infinity: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => canonicalJson({ big: 1n })).toThrow();
    expect(() => canonicalJson(new Date())).toThrow();

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow();
  });
});

describe("monotonic ULIDs", () => {
  test("remain ordered when multiple IDs share a millisecond", () => {
    const factory = new MonotonicUlidFactory({
      clock: () => 1_700_000_000_000,
      randomBytes: (bytes) => bytes.fill(0),
    });

    const ids = [factory.next(), factory.next(), factory.next()];
    expect(ids).toEqual([...ids].sort());
    expect(new Set(ids).size).toBe(3);
    expect(ids.every((id) => id.length === 26)).toBe(true);
  });
});
