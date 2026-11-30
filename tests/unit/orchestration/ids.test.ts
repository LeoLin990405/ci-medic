// D4 (C3-ID-01): deterministic ID derivation via deriveId(prefix, seed, hash).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deriveId } from "../../../src/orchestration/index.js";
import { validator } from "../../../src/shared-kernel/index.js";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const sha256 = (utf8: string): string => createHash("sha256").update(utf8).digest("hex");

/** Independent reference encoder for first 80 bits (10 bytes) of hex digest, MSB-first. */
function independentBase32_80(hexDigest: string): string {
  const bits = Array.from({ length: 10 }, (_, i) =>
    Number.parseInt(hexDigest.slice(i * 2, i * 2 + 2), 16).toString(2).padStart(8, "0"),
  ).join("");
  let out = "";
  for (let i = 0; i < 80; i += 5) {
    out += CROCKFORD[Number.parseInt(bits.slice(i, i + 5), 2)];
  }
  return out;
}

describe("D4: deriveId (C3-ID-01)", () => {
  it("matches independent reference vectors for seeds with and without ULIDs", () => {
    const cases: Array<{ prefix: "t" | "g" | "e" | "o" | "r" | "turn"; seed: string; expectedTs: string }> = [
      { prefix: "t", seed: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV", expectedTs: "01ARZ3NDEK" },
      { prefix: "t", seed: "plain-seed-without-ulid", expectedTs: "0000000000" },
      { prefix: "t", seed: "first:e_Z999999999AAAAAAAAAAAAAAAA second:e_01ARZ3NDEKTSV4RRFFQ69G5FAV", expectedTs: "Z999999999" },
      { prefix: "turn", seed: "e_01JD00000000000000000000E1", expectedTs: "01JD000000" },
    ];
    for (const c of cases) {
      const expected = `${c.prefix}_${c.expectedTs}${independentBase32_80(sha256(c.seed))}`;
      expect(deriveId(c.prefix, c.seed, sha256)).toBe(expected);
    }
  });

  it("ignores 27-character Crockford runs and invalid Crockford letters (I, L, O, U)", () => {
    const overlong = "prefix_01ARZ3NDEKTSV4RRFFQ69G5FAVX";
    const withInvalidLetter = "e_01ARZ3NDEKTSV4RRFFQ69G5FAI";
    expect(deriveId("t", overlong, sha256)).toBe(`t_0000000000${independentBase32_80(sha256(overlong))}`);
    expect(deriveId("t", withInvalidLetter, sha256)).toBe(`t_0000000000${independentBase32_80(sha256(withInvalidLetter))}`);
  });

  it("handles extreme digest bit patterns (all-zero and all-ff)", () => {
    const zeroHash = () => "0".repeat(64);
    const ffHash = () => "f".repeat(64);
    expect(deriveId("t", "no-ulid", zeroHash)).toBe(`t_${"0".repeat(26)}`);
    expect(deriveId("t", "no-ulid", ffHash)).toBe(`t_${"0".repeat(10)}${"Z".repeat(16)}`);
  });

  it("is deterministic, collision-free, and valid against C1 task_id schema over 10,000 seeds", () => {
    const validateTaskId = validator("ids.schema.json#/$defs/task_id");
    const seen = new Set<string>();
    for (let i = 0; i < 10_000; i++) {
      const seed = i % 2 === 0 ? `e_01JD0000000000000000${String(i).padStart(6, "0")}` : `seed-${i}`;
      const a = deriveId("t", seed, sha256);
      const b = deriveId("t", seed, sha256);
      expect(a).toBe(b);
      expect(seen.has(a)).toBe(false);
      seen.add(a);
      if (i < 500) {
        expect(validateTaskId(a).ok, a).toBe(true);
      }
    }
    expect(seen.size).toBe(10_000);
  });

  it("rejects unknown prefixes or malformed hash outputs with InvalidValue", () => {
    expect(() => deriveId("bad" as "t", "seed", sha256)).toThrow("InvalidValue");
    expect(() => deriveId("t", "seed", () => "not-hex")).toThrow("InvalidValue");
  });
});
