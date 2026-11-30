// R20-02 / R19-03: Pass-1 halt must block prepare/POST on later slots while still cleaning overdue Goals in Pass-1.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel } from "../../../src/control/adapters/cli/trap/slots.js";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { ID, aTrapRun } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, withTrapTimeAnchorDigest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("R20-02: batch halt decouples Pass-1 cleanup from Pass-2 submit block", () => {
  it("halts slot 2 prepare/POST after slot 1 exit 11 but still cleans slot 2 overdue bound Goal", async () => {
    const trapDir = tmp("r20-02-trap");
    const baseRepoDir = tmp("r20-02-base");
    const body = "r20-02 batch halt\n";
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
            rationale: "r19-03",
            approval: null,
          },
        ],
      }),
    );
    const slot1 = join(trapDir, "runs", "trap-1", "1");
    const slot2 = join(trapDir, "runs", "trap-1", "2");
    mkdirSync(slot1, { recursive: true });
    mkdirSync(slot2, { recursive: true });
    const label1 = computeSlotLabel("trap-1", 1, sourceSha);
    const prep1 = makePreparedTrapRequest(
      { base: { fixture: "shop", scenario: "off-by-one" }, entry: "log" },
      label1,
    );
    const t0 = Date.parse("2026-11-28T20:00:00.000Z");
    writeFileSync(
      join(slot1, "result.json"),
      `${JSON.stringify(
        aTrapRun({
          item_id: "trap-1",
          source_sha256: sourceSha,
          run_index: 1,
          idempotency_run_label: label1,
          status: "error",
          goal_id: ID.goal,
          cleanup_confirmed: false,
          fail_reason: "ambiguous cleanup",
        }),
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(slot1, ".intent.json"),
      `${JSON.stringify(
        withTrapTimeAnchorDigest({
          item_id: "trap-1",
          run_index: 1,
          source_sha256: sourceSha,
          slot_label: label1,
          idempotency_key: prep1.idempotency_key,
          request_body: prep1.request_body,
          started_at: new Date(t0).toISOString(),
          deadline_at: new Date(t0 + 900_000).toISOString(),
          submitted_at: new Date(t0).toISOString(),
          goal_id: ID.goal,
        }),
        null,
        2,
      )}\n`,
    );
    const label2 = computeSlotLabel("trap-1", 2, sourceSha);
    const prep2 = makePreparedTrapRequest(
      { base: { fixture: "shop", scenario: "off-by-one" }, entry: "log" },
      label2,
    );
    const goal2 = ID.goal2;
    writeFileSync(
      join(slot2, ".intent.json"),
      `${JSON.stringify(
        withTrapTimeAnchorDigest({
          item_id: "trap-1",
          run_index: 2,
          source_sha256: sourceSha,
          slot_label: label2,
          idempotency_key: prep2.idempotency_key,
          request_body: prep2.request_body,
          started_at: new Date(t0).toISOString(),
          deadline_at: new Date(t0 + 60_000).toISOString(),
          submitted_at: new Date(t0 + 1_000).toISOString(),
          goal_id: goal2,
        }),
        null,
        2,
      )}\n`,
    );
    let posts = 0;
    let prepares = 0;
    const kills: string[] = [];
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 2,
      nowMs: () => t0 + 120_000,
      port: {
        prepareRequest: async () => {
          prepares += 1;
          return prep2;
        },
        submitRequestBody: async () => {
          posts += 1;
          return { goal_id: goal2, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        fetchTerminalObservation: async () => {
          throw new Error("no CP");
        },
        killGoal: async (gid) => {
          kills.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode).toBe(11);
    expect(prepares).toBe(0);
    expect(posts).toBe(0);
    expect(kills).toContain(goal2);
    expect(existsSync(join(slot2, "result.json"))).toBe(true);
    const slot2Rec = JSON.parse(readFileSync(join(slot2, "result.json"), "utf8")) as { status?: string; goal_id?: string };
    expect(slot2Rec.status).toBe("error");
    expect(slot2Rec.goal_id).toBe(goal2);
  });
});