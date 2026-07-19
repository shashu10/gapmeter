import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobIntegrityError, BlobStore } from "../src/kernel/blob.ts";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "gapmeter-blob-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("BlobStore", () => {
  test("inlines content strictly below the 2 KiB boundary", async () => {
    const store = new BlobStore(await temporaryDirectory());
    const inline = await store.storeText("a".repeat(2_047));
    const exactBoundary = await store.storeText("a".repeat(2_048));
    const multibyteBoundary = await store.storeText("é".repeat(1_024));

    expect(typeof inline).toBe("string");
    expect(typeof exactBoundary).toBe("object");
    expect(typeof multibyteBoundary).toBe("object");
  });

  test("deduplicates concurrent writes and verifies reads", async () => {
    const store = new BlobStore(await temporaryDirectory());
    const refs = await Promise.all(Array.from({ length: 8 }, () => store.putText("same immutable content")));

    expect(new Set(refs.map((ref) => ref.hash)).size).toBe(1);
    expect(await store.getText(refs[0]!)).toBe("same immutable content");
  });

  test("detects corruption", async () => {
    const store = new BlobStore(await temporaryDirectory());
    const ref = await store.putText("trusted");
    await writeFile(store.pathFor(ref), "tampered", "utf8");

    await expect(store.get(ref)).rejects.toBeInstanceOf(BlobIntegrityError);
  });
});
