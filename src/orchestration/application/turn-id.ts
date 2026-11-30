// Globally unique turn ids: Crockford Base32 time + CSPRNG (contracts/ids.schema.json).
import { randomBytes } from "node:crypto";

const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TURN_ID = /^turn_[0-9A-HJKMNP-TV-Z]{26}$/;
/** 10 characters of milliseconds (50 bits), then 16 characters of 5 random bits each (80 bits). */
const TIME_CHARS = 10;
const RANDOM_CHARS = 16;

function encodeTime(ms: number): string {
  let time = ms;
  let chars = "";
  for (let index = 0; index < TIME_CHARS; index += 1) {
    chars = `${ENCODING[time % 32] ?? "0"}${chars}`;
    time = Math.floor(time / 32);
  }
  return chars;
}

/** The low 5 bits of each byte are one character; a shorter input is padded with `0`. */
function encodeRandom(bytes: Uint8Array): string {
  let chars = "";
  for (let index = 0; index < RANDOM_CHARS; index += 1) {
    chars += ENCODING[(bytes[index] ?? 0) & 31] ?? "0";
  }
  return chars;
}

/**
 * The 80 random bits come from Node's CSPRNG. `Math.random` is never read: two ids minted in the
 * same millisecond differ with probability 1 − 2⁻⁸⁰, across hosts and restarts.
 */
function defaultRandom(): Uint8Array {
  const hex = randomBytes(RANDOM_CHARS).toString("hex");
  const bytes = new Uint8Array(RANDOM_CHARS);
  for (let index = 0; index < RANDOM_CHARS; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

export function generateTurnId(nowMs = Date.now(), random = defaultRandom): string {
  return `turn_${encodeTime(nowMs)}${encodeRandom(random())}`;
}

export function isTurnId(value: string): boolean {
  return TURN_ID.test(value);
}
