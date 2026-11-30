// INV-AUD-1 (C7-TRC-03, C2-CHAIN-02):
// Verification depends purely on events, optional database head, optional external anchor, and optional server verdict.
// Calibrated against contracts/testing/hash-vectors.v1.json.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { formatVerifyVerdict, parseExpectHead, verifyEventsChain } from "../../../src/audit/index.js";

const VECTORS = JSON.parse(
  readFileSync(join(REPO_ROOT, "contracts/testing/hash-vectors.v1.json"), "utf8"),
) as {
  goals: Array<{
    goal_id: string;
    genesis_hash: string;
    events: Array<Record<string, unknown>>;
  }>;
};

function buildChain(goalId: string, count: number): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  let prev = genesisHash(goalId);
  for (let seq = 1; seq <= count; seq += 1) {
    const payload = seq === 1 ? { objective: "fix bug" } : { step: seq, ok: true };
    const psha = payloadSha256(payload);
    const ev: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id: `e_01JD000000000000000000${String(seq).padStart(4, "0")}`,
      ts: "2026-11-28T00:00:00.000Z",
      task_id: null,
      causation_id: seq === 1 ? null : "e_01JD0000000000000000000001",
      type: seq === 1 ? "goal.received" : "worker.output",
      v: 1,
      actor: seq === 1 ? "operator:operator" : "worker:mock",
      payload,
      payload_sha256: psha,
      idem_key: `k:${seq}`,
      prev_hash: prev,
    };
    ev["hash"] = eventHash(ev);
    prev = String(ev["hash"]);
    events.push(ev);
  }
  return events;
}

describe("INV-AUD-1 verifyEventsChain (pure, three heads, C1 vectors)", () => {
  it("verifies every Goal in contracts/testing/hash-vectors.v1.json", () => {
    for (const g of VECTORS.goals) {
      const last = g.events[g.events.length - 1]!;
      const res = verifyEventsChain(g.goal_id, g.events, {
        dbHead: { last_seq: Number(last["goal_seq"]), last_hash: String(last["hash"]) },
      });
      expect(res.ok, g.goal_id).toBe(true);
      expect(res.length).toBe(g.events.length);
      expect(res.end_hash).toBe(last["hash"]);
      expect(formatVerifyVerdict(res)).toBe("chain ok");
    }
  });

  it("detects every C7-TRC-03a tampering mode and formats exact messages", () => {
    const goalId = "g_01JD00000000000000000000G1";
    const intact = buildChain(goalId, 40);
    const h40 = String(intact[39]!["hash"]);
    const db40 = { last_seq: 40, last_hash: h40 };

    // 1. modify payload at seq 5 -> payload_mismatch
    const modPayload = structuredClone(intact);
    (modPayload[4]!["payload"] as Record<string, unknown>)["step"] = 999;
    const rMod = verifyEventsChain(goalId, modPayload, { dbHead: db40 });
    expect(rMod.ok).toBe(false);
    expect(rMod.first_bad_seq).toBe(5);
    expect(rMod.reason).toBe("payload_mismatch");
    expect(formatVerifyVerdict(rMod)).toBe("chain broken at seq 5 (payload_mismatch)");

    // 2. delete seq 8 -> seq_gap at seq 9, missing 8
    const delMid = intact.filter((e) => e["goal_seq"] !== 8);
    const rDel = verifyEventsChain(goalId, delMid, { dbHead: db40 });
    expect(rDel.ok).toBe(false);
    expect(rDel.first_bad_seq).toBe(9);
    expect(rDel.reason).toBe("seq_gap");
    expect(formatVerifyVerdict(rDel)).toBe("chain broken at seq 9 (seq_gap, missing 8)");

    // 3. tail truncation with db head kept (seq 40 vs events end seq 37) -> head_mismatch (mutation #10)
    const trunc37 = intact.slice(0, 37);
    const h37 = String(trunc37[36]!["hash"]);
    const rDbHead = verifyEventsChain(goalId, trunc37, { dbHead: db40 });
    expect(rDbHead.ok).toBe(false);
    expect(rDbHead.reason).toBe("head_mismatch");
    expect(formatVerifyVerdict(rDbHead)).toBe("chain broken: head_mismatch (database head seq 40, events end seq 37)");

    // 4. tail truncation with db head rewritten to 37 -> ok without anchor, head_mismatch WITH anchor
    const db37 = { last_seq: 37, last_hash: h37 };
    expect(verifyEventsChain(goalId, trunc37, { dbHead: db37 }).ok).toBe(true);

    const anchorWithSeq = parseExpectHead(`${h40}@40`);
    expect(anchorWithSeq).toEqual({ hash: h40, seq: 40 });
    const rAnchor = verifyEventsChain(goalId, trunc37, { dbHead: db37, anchor: anchorWithSeq });
    expect(rAnchor.ok).toBe(false);
    expect(rAnchor.reason).toBe("head_mismatch");
    expect(formatVerifyVerdict(rAnchor)).toBe(
      `chain broken: head_mismatch (anchor seq 40 hash ${h40}, events end seq 37 hash ${h37})`,
    );

    // 5. anchor hash-only
    const anchorHashOnly = parseExpectHead(h40);
    expect(anchorHashOnly).toEqual({ hash: h40 });
    const rAnchorHash = verifyEventsChain(goalId, trunc37, { dbHead: db37, anchor: anchorHashOnly });
    expect(rAnchorHash.ok).toBe(false);
    expect(formatVerifyVerdict(rAnchorHash)).toContain(`head_mismatch (anchor hash ${h40}`);

    // 6. modify header (actor) at seq 12 -> hash_mismatch
    const modActor = structuredClone(intact);
    modActor[11]!["actor"] = "host";
    const rActor = verifyEventsChain(goalId, modActor, { dbHead: db40 });
    expect(rActor.ok).toBe(false);
    expect(rActor.first_bad_seq).toBe(12);
    expect(rActor.reason).toBe("hash_mismatch");
    expect(formatVerifyVerdict(rActor)).toBe("chain broken at seq 12 (hash_mismatch)");

    // 7. null payload at seq 17 -> null_payload
    const nullPay = structuredClone(intact);
    nullPay[16]!["payload"] = null;
    const rNull = verifyEventsChain(goalId, nullPay, { dbHead: db40 });
    expect(rNull.first_bad_seq).toBe(17);
    expect(rNull.reason).toBe("null_payload");

    // 8. bad genesis at seq 1 -> genesis_mismatch
    const badGen = structuredClone(intact);
    badGen[0]!["prev_hash"] = genesisHash("g_01JD00000000000000000000G9");
    badGen[0]!["hash"] = eventHash(badGen[0]!);
    const rGen = verifyEventsChain(goalId, badGen, { dbHead: db40 });
    expect(rGen.first_bad_seq).toBe(1);
    expect(rGen.reason).toBe("genesis_mismatch");

    // 9. bad prev_hash at seq 17 -> prev_mismatch
    const badPrev = structuredClone(intact);
    badPrev[16]!["prev_hash"] = "f".repeat(64);
    badPrev[16]!["hash"] = eventHash(badPrev[16]!);
    const rPrev = verifyEventsChain(goalId, badPrev, { dbHead: db40 });
    expect(rPrev.first_bad_seq).toBe(17);
    expect(rPrev.reason).toBe("prev_mismatch");

    // 10. lying server (server claims ok:true when events are tampered) -> verdictMismatch
    const rLie = verifyEventsChain(goalId, modPayload, { dbHead: db40, serverVerdict: { ok: true, reason: null } });
    expect(rLie.verdict_mismatch).toBe(true);
    expect(formatVerifyVerdict(rLie)).toContain("server/offline verdict mismatch");

    // 11. invalid --expect-head rejected
    expect(() => parseExpectHead("not-hex")).toThrow();
    expect(() => parseExpectHead(`${h40}@0`)).toThrow();
  });
});
