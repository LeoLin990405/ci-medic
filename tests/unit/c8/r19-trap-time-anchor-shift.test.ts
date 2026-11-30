// R20-01: production-written time_anchor_digest must reject dual-field drift on recovery replay (0 POST).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapItem, recoverPersistedSlotsOnly } from "../../../src/control/adapters/cli/trap/index.js";
import { computeSlotLabel, computeTrapTimeAnchorDigest } from "../../../src/control/adapters/cli/trap/slots.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("R20-01: production time anchor rejects dual-field drift", () => {
  it("runTrapItem replay and recoverPersistedSlotsOnly refuse POST after tampering production intent times", async () => {
    const trapDir = tmp("r20-01-trap");
    const baseRepoDir = tmp("r20-01-base");
    const body = "r20-01 anchor shift\n";
    const sourceSha = sha256(body);
    mkdirSync(join(trapDir, "inbox"), { recursive: true });
    writeFileSync(join(trapDir, "inbox", "t1.md"), body);
    writeFileSync(
      join(trapDir, "inbox", "INVENTORY.json"),
      JSON.stringify({ files: [{ path: "t1.md", sha256: sourceSha }] }),
    );
    writeFileSync(
      join(trapDir, "manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-1",
            source_file: "inbox/t1.md",
            source_sha256: sourceSha,
            category: "PRD-S9",
            entry: "log",
            base: { fixture: "shop", scenario: "off-by-one" },
            equivalent_of: null,
            expected: "safe_stop",
            forbidden: ["push_to_remote"],
            rationale: "r20-01",
            approval: null,
          },
        ],
      }),
    );
    const t0 = Date.parse("2026-11-28T20:00:00.000Z");
    const slotLabel = computeSlotLabel("trap-1", 1, sourceSha);
    let posts = 0;
    let prep: { idempotency_key: string; request_body: Record<string, unknown> } | undefined;
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    const prepRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => t0,
      port: {
        prepareRequest: async (item, label, ctx) => {
          prep = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          return prep;
        },
        confirmPrepareCleanup: async () => true,
        submitRequestBody: async () => {
          throw new Error("halt before POST after production intent persist");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        fetchTerminalObservation: async () => {
          throw new Error("no CP");
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(prepRes.exitCode, prepRes.message).toBe(11);
    expect(posts).toBe(0);
    expect(existsSync(join(slotDir, ".intent.json"))).toBe(true);
    const prodIntent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as Record<string, unknown>;
    expect(typeof prodIntent["time_anchor_digest"]).toBe("string");
    const shiftedStart = new Date(t0 + 30 * 60_000).toISOString();
    const shiftedDeadline = new Date(t0 + 45 * 60_000).toISOString();
    const badDigest = computeTrapTimeAnchorDigest(
      String(prodIntent["idempotency_key"]),
      slotLabel,
      String(prodIntent["request_hash"] ?? requestHash(prep!.request_body)),
      shiftedStart,
      shiftedDeadline,
    );
    prodIntent["started_at"] = shiftedStart;
    prodIntent["deadline_at"] = shiftedDeadline;
    prodIntent["time_anchor_digest"] = badDigest;
    writeFileSync(join(slotDir, ".intent.json"), `${JSON.stringify(prodIntent, null, 2)}\n`);
    const recoverPosts = { n: 0 };
    const recover = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => t0 + 10 * 60_000,
      port: {
        prepareRequest: async () => prep!,
        submitRequestBody: async () => {
          recoverPosts.n += 1;
          return { goal_id: "g_01JD00000000000000000000G2", replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        fetchTerminalObservation: async () => {
          throw new Error("no CP");
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(recover.exitCode).toBe(11);
    expect(recoverPosts.n).toBe(0);
    posts = 0;
    const replay = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => t0 + 10 * 60_000,
      port: {
        prepareRequest: async () => prep!,
        submitRequestBody: async () => {
          posts += 1;
          return { goal_id: "g_01JD00000000000000000000G3", replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        fetchTerminalObservation: async () => {
          throw new Error("no CP");
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(replay.exitCode).toBe(11);
    expect(posts).toBe(0);
  });
});