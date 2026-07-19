const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export type RandomBytes = (target: Uint8Array) => void;

function defaultRandomBytes(target: Uint8Array): void {
  crypto.getRandomValues(target);
}

function encodeTime(timestampMs: number): string {
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0 || timestampMs > 0xffffffffffff) {
    throw new RangeError("ULID timestamp must be a non-negative 48-bit integer");
  }

  let remaining = timestampMs;
  const chars = new Array<string>(10);
  for (let index = chars.length - 1; index >= 0; index -= 1) {
    chars[index] = CROCKFORD[remaining % 32]!;
    remaining = Math.floor(remaining / 32);
  }
  return chars.join("");
}

function encodeRandom(bytes: Uint8Array): string {
  if (bytes.byteLength !== 10) {
    throw new RangeError("ULID randomness must contain exactly 10 bytes");
  }

  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }

  const chars = new Array<string>(16);
  for (let index = chars.length - 1; index >= 0; index -= 1) {
    chars[index] = CROCKFORD[Number(value & 31n)]!;
    value >>= 5n;
  }
  return chars.join("");
}

function increment(bytes: Uint8Array): void {
  for (let index = bytes.length - 1; index >= 0; index -= 1) {
    const next = (bytes[index] ?? 0) + 1;
    bytes[index] = next & 0xff;
    if (next <= 0xff) return;
  }
  throw new Error("Monotonic ULID random space exhausted within one millisecond");
}

export class MonotonicUlidFactory {
  readonly #clock: () => number;
  readonly #randomBytes: RandomBytes;
  #lastTimestamp = -1;
  #lastRandom = new Uint8Array(10);

  constructor(options: { clock?: () => number; randomBytes?: RandomBytes } = {}) {
    this.#clock = options.clock ?? Date.now;
    this.#randomBytes = options.randomBytes ?? defaultRandomBytes;
  }

  next(): string {
    const observed = Math.floor(this.#clock());
    const timestamp = Math.max(observed, this.#lastTimestamp);

    if (timestamp === this.#lastTimestamp) {
      increment(this.#lastRandom);
    } else {
      this.#lastRandom = new Uint8Array(10);
      this.#randomBytes(this.#lastRandom);
      this.#lastTimestamp = timestamp;
    }

    return `${encodeTime(timestamp)}${encodeRandom(this.#lastRandom)}`;
  }
}

const defaultFactory = new MonotonicUlidFactory();

export function createId(): string {
  return defaultFactory.next();
}
