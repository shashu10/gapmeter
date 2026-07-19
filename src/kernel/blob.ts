import { constants } from "node:fs";
import { access, link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createId } from "./id.ts";
import { BlobRefSchema, type BlobRef, type StoredContent } from "./events.ts";
import { sha256 } from "./canonical.ts";

export class BlobIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlobIntegrityError";
  }
}

export class BlobStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  pathFor(ref: BlobRef): string {
    const parsed = BlobRefSchema.parse(ref);
    return join(this.root, parsed.hash.slice(0, 2), parsed.hash);
  }

  async put(bytes: Uint8Array, mediaType = "application/octet-stream"): Promise<BlobRef> {
    const ref: BlobRef = {
      algorithm: "sha256",
      hash: sha256(bytes),
      bytes: bytes.byteLength,
      mediaType,
    };
    const destination = this.pathFor(ref);

    try {
      await access(destination, constants.F_OK);
      await this.verify(ref);
      return ref;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }

    await mkdir(join(this.root, ref.hash.slice(0, 2)), { recursive: true });
    const temporary = `${destination}.${createId()}.tmp`;
    try {
      const handle = await open(temporary, "wx");
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }

      try {
        await link(temporary, destination);
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
      }
    } finally {
      await unlink(temporary).catch(() => undefined);
    }

    await this.verify(ref);
    return ref;
  }

  async putText(text: string, mediaType = "text/plain; charset=utf-8"): Promise<BlobRef> {
    return this.put(new TextEncoder().encode(text), mediaType);
  }

  async storeText(text: string, inlineThreshold = 2_048): Promise<StoredContent> {
    const bytes = new TextEncoder().encode(text);
    return bytes.byteLength < inlineThreshold ? text : this.put(bytes, "text/plain; charset=utf-8");
  }

  async get(ref: BlobRef): Promise<Uint8Array> {
    const parsed = BlobRefSchema.parse(ref);
    const bytes = new Uint8Array(await readFile(this.pathFor(parsed)));
    if (bytes.byteLength !== parsed.bytes || sha256(bytes) !== parsed.hash) {
      throw new BlobIntegrityError(`Blob ${parsed.hash} failed length or SHA-256 verification`);
    }
    return bytes;
  }

  async getText(ref: BlobRef): Promise<string> {
    return new TextDecoder().decode(await this.get(ref));
  }

  async verify(ref: BlobRef): Promise<void> {
    await this.get(ref);
  }
}
