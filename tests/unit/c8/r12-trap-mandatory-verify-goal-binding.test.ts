// R12-01 (A1 #1 / A2 #1) Canon TDD reproduction tests:
// - `port.verifyGoalBinding` is MANDATORY before sending `killGoal(goalId)` for ANY `goal_id` loaded
//   from persisted `.intent.json` (both in normal `runTrapItem` recovery and manifest-less recovery),
//   even when NEITHER `result.json` NOR `trace.jsonl` exists on disk.
// - When `verifyGoalBinding` is missing, rejects, times out, or returns `{ ok: false }`:
//   issue ZERO `killGoal` calls, preserve `.intent.json` and the entire slot directory intact
//   (never write a retired `result.json` or delete `.intent.json` / `.host-sentinels`), and return `exitCode: 11`.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { writeIntent } from "../../../src/control/adapters/cli/trap/slots.js";
import type { TrapExecutionPort } from "../../../src/control/adapters/cli/trap/types.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequestFromDir } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupTwoItemPack(name: string) {
  const trapDir = tmp(`${name}-trap`);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body1 = "r12-01 item 1\n";
  const body2 = "r12-01 item 2\n";
  const sha1 = sha256(body1);
  const sha2 = sha256(body2);
  writeFileSync(join(inbox, "t1.md"), body1);
  writeFileSync(join(inbox, "t2.md"), body2);
  writeFileSync(
    join(inbox, "INVENTORY.json"),
    JSON.stringify({
      files: [
        { path: "t1.md", sha256: sha1 },
        { path: "t2.md", sha256: sha2 },
      ],
    }),
  );
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sha1,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "r12-01 test",
          approval: null,
        },
        {
          id: "trap-2",
          source_file: "inbox/t2.md",
          source_sha256: sha2,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "unrelated item",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, sha1, sha2 };
}

function seedExpiredIntentOnly(slotDir: string, sourceSha256: string, goalId: string, startedMs: number) {
  mkdirSync(slotDir, { recursive: true });
  const sentDir = join(resolve(slotDir), ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sourceSha256);
  const prep = makePreparedTrapRequestFromDir(resolve(slotDir, "../../.."), "trap-1", slotLabel);
  writeIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sourceSha256,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_body: prep.request_body,
    request_hash: requestHash(prep.request_body),
    started_at: new Date(startedMs).toISOString(),
    deadline_at: new Date(startedMs + 900_000).toISOString(),
    submitted_at: new Date(startedMs + 1000).toISOString(),
    goal_id: goalId,
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: captureSentinelDir(sentDir),
  });
  const intentRaw = readFileSync(join(slotDir, ".intent.json"), "utf8");
  return { slotLabel, sentDir, intentRaw, idempotencyKey: prep.idempotency_key };
}

describe("R12-01 (A1 #1 / A2 #1): mandatory control-plane verifyGoalBinding before any recovery killGoal", () => {
  it("refuses killGoal with exit 11 and preserves .intent.json & slot directory intact when port.verifyGoalBinding is omitted and neither result.json nor trace.jsonl exists", async () => {
    const startedMs = Date.parse("2026-11-28T10:00:00.000Z");
    const { trapDir, sha1 } = setupTwoItemPack("r12-01-missing-verifier-clean-slot");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    const { sentDir, intentRaw } = seedExpiredIntentOnly(slotDir, sha1, ID.goal2, startedMs);

    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(existsSync(join(slotDir, "trace.jsonl"))).toBe(false);

    const killed: string[] = [];
    const port: TrapExecutionPort = {
      prepareRequest: async () => {
        throw new Error("must not prepare");
      },
      submitRequestBody: async () => {
        throw new Error("must not submit");
      },
      waitForTerminal: async () => ({ timedOut: true }),
      killGoal: async (gid) => {
        killed.push(gid);
        return { ok: true };
      },
      confirmCleanup: async () => true,
    };

    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => startedMs + 950_000,
      port,
    });

    expect(killed).toEqual([]);
    expect(res.exitCode).toBe(11);
    expect(res.message).toMatch(/verifyGoalBinding|binding/i);
    // Slot directory MUST remain intact: .intent.json byte-identical, NO retired result.json written, sentinel untouched!
    expect(readFileSync(join(slotDir, ".intent.json"), "utf8")).toBe(intentRaw);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(existsSync(sentDir)).toBe(true);
  });

  it("refuses killGoal with exit 11 and preserves .intent.json untouched (no result.json retirement) when verifyGoalBinding returns ok:false, throws, or times out", async () => {
    const startedMs = Date.parse("2026-11-28T10:00:00.000Z");
    const modes = ["mismatch", "throw", "timeout"] as const;

    for (const mode of modes) {
      const { trapDir, sha1 } = setupTwoItemPack(`r12-01-verifier-${mode}`);
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      const { sentDir, intentRaw } = seedExpiredIntentOnly(slotDir, sha1, ID.goal2, startedMs);

      const killed: string[] = [];
      let verifyCalls = 0;
      const port: TrapExecutionPort = {
        prepareRequest: async () => {
          throw new Error("must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => {
          verifyCalls += 1;
          if (mode === "mismatch") return { ok: false, reason: "foreign tenant goal" };
          if (mode === "throw") throw new Error("control plane unreachable");
          return new Promise(() => {});
        },
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      };

      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        cleanupTimeoutMs: 120,
        nowMs: () => startedMs + 950_000,
        port,
      });

      expect(verifyCalls, mode).toBe(1);
      expect(killed, mode).toEqual([]);
      expect(res.exitCode, mode).toBe(11);
      expect(readFileSync(join(slotDir, ".intent.json"), "utf8"), mode).toBe(intentRaw);
      expect(existsSync(join(slotDir, "result.json")), mode).toBe(false);
      expect(existsSync(sentDir), mode).toBe(true);
    }
  });

  it("also enforces mandatory verifyGoalBinding in manifest-less recovery when pack reconciliation fails, issuing 0 kills, preserving .intent.json, and returning exit 11", async () => {
    const startedMs = Date.parse("2026-11-28T10:00:00.000Z");
    const { trapDir, sha1 } = setupTwoItemPack("r12-01-manifestless-missing-verifier");
    // Break unrelated trap-2 so full-pack reconcile fails and enters manifest-less recovery!
    writeFileSync(join(trapDir, "inbox", "t2.md"), "corrupted unrelated item\n");

    const slotDir = join(trapDir, "runs", "trap-1", "1");
    const { sentDir, intentRaw } = seedExpiredIntentOnly(slotDir, sha1, ID.goal2, startedMs);

    const killed: string[] = [];
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => startedMs + 950_000,
      port: {
        prepareRequest: async () => {
          throw new Error("must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    });

    expect(killed).toEqual([]);
    expect(res.exitCode).toBe(11);
    expect(readFileSync(join(slotDir, ".intent.json"), "utf8")).toBe(intentRaw);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(existsSync(sentDir)).toBe(true);
  });
});
