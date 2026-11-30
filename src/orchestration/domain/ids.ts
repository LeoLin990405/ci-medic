// C3-ID-01: Deterministic ID derivation (pure domain function, zero IO).
import { InvalidValue } from "../../shared-kernel/index.js";

export type HashFn = (utf8: string) => string;
export type IdPrefix = "g" | "t" | "e" | "o" | "r" | "turn";

const VALID_PREFIXES: ReadonlySet<string> = new Set<IdPrefix>(["g", "t", "e", "o", "r", "turn"]);
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_IN_SEED = /(?<![0-9A-HJKMNP-TV-Z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-HJKMNP-TV-Z])/;
const HEX_PREFIX_20 = /^[0-9a-fA-F]{20}/;
const ZERO_TS = "0000000000";

function encode80BitsCrockford(hexDigest: string): string {
  if (!HEX_PREFIX_20.test(hexDigest)) {
    throw new InvalidValue("invalid_hash");
  }
  let acc = 0;
  let bits = 0;
  let out = "";
  for (let i = 0; i < 10; i++) {
    const byte = Number.parseInt(hexDigest.slice(i * 2, i * 2 + 2), 16);
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      const idx = (acc >>> bits) & 31;
      out += CROCKFORD[idx] ?? "";
      acc &= (1 << bits) - 1;
    }
  }
  return out;
}

/**
 * Derive a deterministic C1-CON-01 identifier:
 * `<prefix>_` + first 10 chars of first ULID in `seed` (or `0000000000`)
 * + first 80 bits of `hash(seed)` encoded as 16 Crockford Base32 chars (MSB-first).
 */
export function deriveId(prefix: IdPrefix, seed: string, hash: HashFn): string {
  if (typeof prefix !== "string" || !VALID_PREFIXES.has(prefix)) {
    throw new InvalidValue("invalid_prefix");
  }
  if (typeof seed !== "string") {
    throw new InvalidValue("invalid_seed");
  }
  const ulidMatch = ULID_IN_SEED.exec(seed);
  const tsPart = ulidMatch ? ulidMatch[0].slice(0, 10) : ZERO_TS;
  const digest = hash(seed);
  if (typeof digest !== "string") {
    throw new InvalidValue("invalid_hash");
  }
  const hashPart = encode80BitsCrockford(digest);
  return `${prefix}_${tsPart}${hashPart}`;
}
