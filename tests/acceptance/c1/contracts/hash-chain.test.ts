// C1-CON-13 (specs/contracts-v1.md)
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { requireFile } from "../../../helpers/repo.js";
import { sk } from "../../../helpers/sut.js";
import { indepEventHash, indepGenesisHash, indepPayloadSha256 } from "../../../helpers/jcs.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const CON13A = "C1-CON-13a vectors reproduce and invalid values are rejected";

/** `contracts/testing/hash-vectors.v1.json`: `{goals: [{goal_id, genesis_hash, events: Envelope[]}]}`. */
function vectors(): Array<{ goal_id: string; genesis_hash: string; events: Array<Record<string, Any>> }> {
  const doc = JSON.parse(readFileSync(requireFile("contracts/testing/hash-vectors.v1.json"), "utf8"));
  expect(Array.isArray(doc.goals), "hash-vectors.v1.json has a goals array").toBe(true);
  return doc.goals;
}

function walk(v: Any, visit: (key: string | null, value: Any) => void, key: string | null = null): void {
  visit(key, v);
  if (Array.isArray(v)) v.forEach((x) => walk(x, visit));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, visit, k);
}

it(`Scenario: ${CON13A} [vectors]`, async () => {
  const payloadSha256 = await sk("payloadSha256");
  const eventHash = await sk("eventHash");
  const genesisHash = await sk("genesisHash");
  const goals = vectors();
  expect(goals.length).toBeGreaterThanOrEqual(3);
  const seen = { nonAsciiKey: false, negZero: false, pointOne: false, maxSafe: false, minSafe: false };
  for (const g of goals) {
    expect(g.events.length, g.goal_id).toBeGreaterThanOrEqual(3);
    expect(genesisHash(g.goal_id)).toBe(g.genesis_hash);
    g.events.forEach((ev, i) => {
      expect(payloadSha256(ev.payload), `${g.goal_id}#${i} payload_sha256`).toBe(ev.payload_sha256);
      expect(eventHash(ev), `${g.goal_id}#${i} hash`).toBe(ev.hash);
      expect(ev.prev_hash, `${g.goal_id}#${i} prev_hash`).toBe(i === 0 ? g.genesis_hash : g.events[i - 1]?.hash);
      walk(ev.payload, (k, v) => {
        if (k !== null && /[^\x00-\x7f]/.test(k)) seen.nonAsciiKey = true;
        if (Object.is(v, -0)) seen.negZero = true;
        if (v === 0.1) seen.pointOne = true;
        if (v === 2 ** 53 - 1) seen.maxSafe = true;
        if (v === -(2 ** 53 - 1)) seen.minSafe = true;
      });
    });
  }
  expect(seen).toEqual({ nonAsciiKey: true, negZero: true, pointOne: true, maxSafe: true, minSafe: true });
});

it(`Scenario: ${CON13A} [independent]`, () => {
  for (const g of vectors()) {
    expect(indepGenesisHash(g.goal_id)).toBe(g.genesis_hash);
    for (const ev of g.events) {
      expect(indepPayloadSha256(ev.payload)).toBe(ev.payload_sha256);
      expect(indepEventHash(ev)).toBe(ev.hash);
    }
  }
});

it(`Scenario: ${CON13A} [reject]`, async () => {
  const payloadSha256 = await sk("payloadSha256");
  // v6.1 (#16): BigInt and function inputs are rejected too.
  for (const bad of [{ a: NaN }, { a: 2 ** 53 }, { a: 1e21 }, { a: undefined }, { a: Infinity }, { a: 10n }, { a: () => 1 }]) {
    expect(() => payloadSha256(bad), JSON.stringify(bad, (_k, v) => (typeof v === "object" ? v : String(v)))).toThrow();
  }
});
