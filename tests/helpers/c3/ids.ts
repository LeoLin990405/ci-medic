// Independent re-implementation of C3-ID-01 (`deriveId`) used to compute expected task ids,
// plus generators for synthetic, valid C1-CON-01 identifiers. Written from the spec text
// only (budget-scope-ids.md C3-ID-01, D0 Q-C3-D-15); no SUT code is read or reused.
import { sha256hex } from "./sut.js";

export const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_RE = /(?<![0-9A-HJKMNP-TV-Z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-HJKMNP-TV-Z])/;

/** First 80 bits of a hex digest as 16 Crockford Base32 characters, MSB-first 5-bit groups. */
export function crockford80(hexDigest: string): string {
  let bits = "";
  for (let i = 0; i < 20; i += 2) bits += parseInt(hexDigest.slice(i, i + 2), 16).toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < 80; i += 5) out += CROCKFORD[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}

/** Expected `deriveId(prefix, seed, hash)` per C3-ID-01. */
export function expectedId(prefix: string, seed: string, hash: (s: string) => string = sha256hex): string {
  const m = ULID_RE.exec(seed);
  const head = m ? m[0].slice(0, 10) : "0000000000";
  return `${prefix}_${head}${crockford80(hash(seed))}`;
}

/** Expected Worker/review task id derived from its triggering event id (C3-SM-06). */
export const taskIdFrom = (triggeringEventId: string): string => expectedId("t", triggeringEventId);

/** n in Crockford Base32, left-padded to `width`. */
export function b32(n: number, width: number): string {
  let s = "";
  let v = Math.floor(n);
  do {
    s = CROCKFORD[v % 32] + s;
    v = Math.floor(v / 32);
  } while (v > 0);
  return s.padStart(width, "0");
}

// A fixed 4-character time prefix keeps every synthetic id inside the 26-character body.
const body = (tag: string, n: number) => `01JD${tag}${b32(n, 22 - tag.length)}`;
export const eventId = (n: number) => `e_${body("E", n)}`;
export const outboxId = (n: number) => `o_${body("X", n)}`;
export const turnId = (n: number) => `turn_${body("N", n)}`;
export const requestId = (n: number) => `r_${body("R", n)}`;
export const goalId = (n: number) => `g_${body("G", n)}`;
export const taskIdN = (n: number) => `t_${body("T", n)}`;
export const killId = (n: number) => `kill-${n.toString(16).padStart(32, "0")}`;
