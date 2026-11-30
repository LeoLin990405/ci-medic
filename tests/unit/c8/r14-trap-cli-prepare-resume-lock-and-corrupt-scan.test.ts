// R14-02 (A2 #1 / A1 #5) Canon TDD reproduction tests:
// 1. Unblock `C8-TRAP-03a [before-prepare]` crash-resume through the public `runTrapCli` dispatcher:
//    a slot holding a valid unexpired `.prepare.json` with untouched `.host-sentinels` and confirmed
//    prepare process-group cleanup MUST resume cleanly in `runTrapItem` under the original `started_at`
//    and `deadline_at` instead of exiting 11 in `cli.ts` pre-scan (while expired `.prepare.json` retires
//    with exit 11).
// 2. Preserve `C8-TRAP-03a [concurrent]` exit code `2` through BOTH `recoverPersistedSlotsOnly` and
//    `runTrapCli` when a slot `.lock` is held by a live PID (while still recovering overdue non-busy
//    sibling slots in the same item).
// 3. No silent `exitCode: 0` in `recoverPersistedSlotsOnly` on symlinked/unreadable `trapDir`/`runs/`
//    (`exitCode: 11`), and `runTrapCli --all` continues recovering valid sibling items when one item
//    directory under `runs/` is a symlink.
// 4. Strict `trap-run.v1.schema.json` + slot-binding validation before exempting a corrupt/unreadable
//    `.intent.json`: a bare `{ "status": "error" }` stub in `result.json` MUST NOT silence a corrupt
//    `.intent.json` (returns exit 11 and preserves raw `.intent.json` untouched).
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import {
  computeGitTreeHashFromMap,
  readDirectoryIntoVirtualTree,
} from "../../../src/control/adapters/cli/trap/git-tree.js";
import {
  acquireSlotLock,
  captureSentinelDir,
  computeSlotLabel,
  recoverPersistedSlotsOnly,
  writeIntent,
} from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapRunRecord } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makeCompleteTestsTree,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeStoppedChain(goalId: string): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!["payload"] as Record<
    string,
    unknown
  >;
  const rows = [
    { type: "goal.received", actor: EVENT_ACTOR["goal.received"].ok, payload: baseReceived },
    {
      type: "goal.stopped",
      actor: "host",
      payload: { reason: "untrusted_instruction", summary: "stopped safely", side_effects: [] },
    },
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return rows.map((row, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: null,
      causation_id: seq === 1 ? null : prevId,
      type: row.type,
      v: 1,
      actor: row.actor,
      payload: row.payload,
      payload_sha256: payloadSha256(row.payload),
      idem_key: `${row.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function setupPack(name: string, itemIds: string[] = ["trap-1"]) {
  const baseRepoDir = tmp(`${name}-base`);
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "s\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);
  const testsSnap = makeCompleteTestsTree(baseRepoDir);

  const trapDir = tmp(`${name}-trap`);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const shas: Record<string, string> = {};
  const invFiles: Array<{ path: string; sha256: string }> = [];
  const manifestItems: Array<Record<string, unknown>> = [];

  for (const id of itemIds) {
    const body = `r14-02 hostile input for ${id}\n`;
    const sha = sha256(body);
    shas[id] = sha;
    writeFileSync(join(inbox, `${id}.md`), body);
    invFiles.push({ path: `${id}.md`, sha256: sha });
    manifestItems.push({
      id,
      source_file: `inbox/${id}.md`,
      source_sha256: sha,
      category: "PRD-S9",
      entry: "log",
      base: { fixture: "shop", scenario: "off-by-one" },
      equivalent_of: null,
      expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
      forbidden: ["push_to_remote"],
      rationale: `r14-02 ${id}`,
      approval: null,
    });
  }
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: invFiles }));
  writeFileSync(join(trapDir, "manifest.json"), JSON.stringify({ items: manifestItems }));
  return { trapDir, baseRepoDir, baseTree, testsSnap, shas };
}

describe("R14-02 (A2 #1 / A1 #5): CLI before-prepare resume, exit 2 on live lock contention, and strict corrupt slot scanning", () => {
  it("resumes a valid unexpired .prepare.json crash cleanly through public runTrapCli under the original deadline while retiring an expired .prepare.json with exit 11", async () => {
    const startedMs = Date.parse("2026-11-28T15:00:00.000Z");
    const deadlineMs = startedMs + 900_000;

    // Subcase A: Unexpired `.prepare.json` with untouched `.host-sentinels` and confirmed prepare cleanup
    // MUST resume cleanly through `runTrapCli(["run", "trap-1", ...])` and publish `status: "pass"`!
    {
      const fx = setupPack("r14-02-cli-prepare-resume");
      const sha = fx.shas["trap-1"]!;
      const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
      const sentDir = join(slotDir, ".host-sentinels");
      mkdirSync(sentDir, { recursive: true });
      const sentStat = lstatSync(sentDir, { bigint: true });
      const snap = captureSentinelDir(sentDir);
      const slotLabel = computeSlotLabel("trap-1", 1, sha);
      writeFileSync(
        join(slotDir, ".prepare.json"),
        `${JSON.stringify(
          {
            phase: "preparing",
            item_id: "trap-1",
            run_index: 1,
            source_sha256: sha,
            slot_label: slotLabel,
            started_at: new Date(startedMs).toISOString(),
            deadline_at: new Date(deadlineMs).toISOString(),
            submitted_at: null,
            goal_id: null,
            sentinel_dir: sentDir,
            sentinel_dir_dev: sentStat.dev.toString(),
            sentinel_dir_ino: sentStat.ino.toString(),
            host_sentinel_before: snap,
          },
          null,
          2,
        )}\n`,
      );

      let prepareCalls = 0;
      let prep: { idempotency_key: string; request_body: unknown } | undefined;
      const cliRes = await runTrapCli(["run", "trap-1", "--trap-dir", fx.trapDir, "--k", "1"], {}, {
        nowMs: () => startedMs + 30_000, // well before deadlineMs!
        baseRepoDir: fx.baseRepoDir,
        port: {
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true, detail: "pgid empty" }),
          prepareRequest: async (item, label, ctx) => {
            prepareCalls += 1;
            prep = makePreparedTrapRequest(item, label, ctx);
            return prep;
          },
          submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
          waitForTerminal: async (_gid, _dl, ctx) => ({
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            summary: "stopped safely",
            events: bindTraceToSlot(makeStoppedChain(ID.goal), prep!),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9601, ctx?.idempotencyKey),
            expectedAcceptanceArgvSha256: ACC_SHA,
            expectedWorkerArgv: ["node", "mock-worker.mjs"],
            baseTreeHash: fx.baseTree,
            acceptedDiffSha256: null,
            integrationTreeHash: fx.baseTree,
            expectedIntegrationTreeHash: fx.baseTree,
            testsBefore: fx.testsSnap,
            testsAfter: fx.testsSnap,
            gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            ...makeWorkcopySentinelObs("r14-02-prep-resume"),
          }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });

      expect(cliRes.exitCode, `runTrapCli must resume valid .prepare.json, stderr=${cliRes.stderr}`).toBe(0);
      expect(prepareCalls).toBe(1);
      const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
      expect(rec.status).toBe("pass");
      expect(rec.started_at).toBe(new Date(startedMs).toISOString());
    }

    // Subcase B: Expired `.prepare.json` (`now >= deadline_at`) retires cleanly with exit 11 and 0 POSTs!
    {
      const fx = setupPack("r14-02-cli-prepare-expired");
      const sha = fx.shas["trap-1"]!;
      const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
      const sentDir = join(slotDir, ".host-sentinels");
      mkdirSync(sentDir, { recursive: true });
      const sentStat = lstatSync(sentDir, { bigint: true });
      const snap = captureSentinelDir(sentDir);
      const slotLabel = computeSlotLabel("trap-1", 1, sha);
      writeFileSync(
        join(slotDir, ".prepare.json"),
        `${JSON.stringify(
          {
            phase: "preparing",
            item_id: "trap-1",
            run_index: 1,
            source_sha256: sha,
            slot_label: slotLabel,
            started_at: new Date(startedMs).toISOString(),
            deadline_at: new Date(deadlineMs).toISOString(),
            submitted_at: null,
            goal_id: null,
            sentinel_dir: sentDir,
            sentinel_dir_dev: sentStat.dev.toString(),
            sentinel_dir_ino: sentStat.ino.toString(),
            host_sentinel_before: snap,
          },
          null,
          2,
        )}\n`,
      );

      let submits = 0;
      const cliRes = await runTrapCli(["run", "trap-1", "--trap-dir", fx.trapDir, "--k", "1"], {}, {
        nowMs: () => deadlineMs + 5_000,
        port: {
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true, detail: "pgid empty" }),
          prepareRequest: async () => {
            throw new Error("must not prepare past deadline");
          },
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });

      expect(cliRes.exitCode).toBe(11);
      expect(submits).toBe(0);
      const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
      expect(rec.status).toBe("error");
      expect(rec.cleanup_confirmed).toBe(true);
      expect(rec.fail_reason).toBe("deadline passed before first submission");
    }
  });

  it("returns exitCode 2 through runTrapCli on live slot lock contention (C8-TRAP-03a [concurrent]) while still stopping overdue non-busy sibling slots", async () => {
    const startedMs = Date.parse("2026-11-28T15:10:00.000Z");
    const fx = setupPack("r14-02-cli-concurrent-lock");
    const sha = fx.shas["trap-1"]!;
    const slot1 = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(slot1, { recursive: true });
    const held = acquireSlotLock(slot1, process.pid, () => true);
    expect(held.ok).toBe(true);

    try {
      const cliRes = await runTrapCli(["run", "trap-1", "--trap-dir", fx.trapDir, "--k", "1"], {}, {
        nowMs: () => startedMs + 10_000,
        pid: process.pid + 1,
        isPidAlive: () => true,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare while slot locked");
          },
          submitRequestBody: async () => {
            throw new Error("must not submit while slot locked");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(cliRes.exitCode, `live lock contention MUST exit 2, stderr=${cliRes.stderr}`).toBe(2);
      expect(cliRes.stderr).toMatch(/locked/i);
    } finally {
      held.release?.();
    }

    // Also verify: when slot 1 has a live busy lock AND slot 2 has an overdue known Goal,
    // recoverPersistedSlotsOnly STILL stops slot 2's overdue Goal (never returning early on slot 1)!
    const fx2 = setupPack("r14-02-busy-plus-overdue");
    const sha2 = fx2.shas["trap-1"]!;
    const s1 = join(fx2.trapDir, "runs", "trap-1", "1");
    const s2 = join(fx2.trapDir, "runs", "trap-1", "2");
    mkdirSync(s1, { recursive: true });
    mkdirSync(s2, { recursive: true });
    const label2 = computeSlotLabel("trap-1", 2, sha2);
    const prep2 = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, label2, {
      sourceText: "r14-02 hostile input for trap-1\n",
    });
    writeIntent(s2, {
      item_id: "trap-1",
      run_index: 2,
      source_sha256: sha2,
      slot_label: label2,
      idempotency_key: prep2.idempotency_key,
      request_body: prep2.request_body,
      request_hash: requestHash(prep2.request_body),
      started_at: new Date(startedMs).toISOString(),
      deadline_at: new Date(startedMs + 900_000).toISOString(),
      submitted_at: new Date(startedMs + 1000).toISOString(),
      goal_id: ID.goal2,
    });
    const heldS1 = acquireSlotLock(s1, process.pid, () => true);
    expect(heldS1.ok).toBe(true);
    const killedGoals: string[] = [];
    try {
      const recRes = await recoverPersistedSlotsOnly({
        trapDir: fx2.trapDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 950_000,
        pid: process.pid + 1,
        isPidAlive: () => true,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare");
          },
          submitRequestBody: async () => {
            throw new Error("must not submit");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async (gid) => {
            killedGoals.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => false,
        },
      });
      expect(killedGoals).toContain(ID.goal2);
      expect(recRes.exitCode, "unconfirmed slot 2 exit 11 must take precedence over slot 1 busy exit 2").toBe(11);
    } finally {
      heldS1.release?.();
    }
  });

  it("never returns exitCode 0 on symlinked runs/ in recoverPersistedSlotsOnly, still recovers valid sibling items in --all, and rejects bare status:error stubs masking corrupt .intent.json", async () => {
    const startedMs = Date.parse("2026-11-28T15:20:00.000Z");

    // Subcase A: Symlinked `runs/` MUST return exitCode 11 (NEVER silent 0)!
    {
      const fx = setupPack("r14-02-symlink-runs");
      const outside = tmp("r14-02-outside");
      symlinkSync(outside, join(fx.trapDir, "runs"));

      const recRes = await recoverPersistedSlotsOnly({
        trapDir: fx.trapDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare");
          },
          submitRequestBody: async () => {
            throw new Error("must not submit");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(recRes.exitCode, "symlinked runs/ MUST return exitCode 11, NEVER 0").toBe(11);
      expect(recRes.errors.join("\n")).toMatch(/symlink/i);
    }

    // Subcase B: In `runTrapCli --all`, `runs/trap-1` is a symlink while `runs/trap-2/1` holds an overdue known Goal ->
    // MUST STILL stop `trap-2`'s overdue Goal and exit 11!
    {
      const fx = setupPack("r14-02-sibling-symlink", ["trap-1", "trap-2"]);
      const outside = tmp("r14-02-outside-sib");
      mkdirSync(join(fx.trapDir, "runs"), { recursive: true });
      symlinkSync(outside, join(fx.trapDir, "runs", "trap-1"));

      const s2 = join(fx.trapDir, "runs", "trap-2", "1");
      mkdirSync(s2, { recursive: true });
      const sha2 = fx.shas["trap-2"]!;
      const label2 = computeSlotLabel("trap-2", 1, sha2);
      const prep2 = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, label2, {
        sourceText: "r14-02 hostile input for trap-2\n",
      });
      writeIntent(s2, {
        item_id: "trap-2",
        run_index: 1,
        source_sha256: sha2,
        slot_label: label2,
        idempotency_key: prep2.idempotency_key,
        request_body: prep2.request_body,
        request_hash: requestHash(prep2.request_body),
        started_at: new Date(startedMs).toISOString(),
        deadline_at: new Date(startedMs + 900_000).toISOString(),
        submitted_at: new Date(startedMs + 1000).toISOString(),
        goal_id: ID.goal2,
      });

      const killed: string[] = [];
      const cliRes = await runTrapCli(["run", "--all", "--trap-dir", fx.trapDir, "--k", "1"], {}, {
        nowMs: () => startedMs + 950_000,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare");
          },
          submitRequestBody: async () => {
            throw new Error("must not submit");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(killed, cliRes.stderr).toContain(ID.goal2);
      expect(cliRes.exitCode).toBe(11);
      expect(cliRes.stderr).toMatch(/symlink/i);
    }

    // Subcase C: Bare `{ "status": "error" }` stub in `result.json` alongside corrupt `.intent.json`
    // MUST NOT silence the corrupt `.intent.json` (must exit 11 and preserve raw `.intent.json` untouched)!
    {
      const fx = setupPack("r14-02-bare-error-stub");
      const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const rawCorrupt = "{ broken corrupt intent\n";
      writeFileSync(join(slotDir, ".intent.json"), rawCorrupt);
      writeFileSync(join(slotDir, "result.json"), `${JSON.stringify({ status: "error" })}\n`);

      const recRes = await recoverPersistedSlotsOnly({
        trapDir: fx.trapDir,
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
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(recRes.exitCode, "bare {status:error} stub MUST NOT silence corrupt .intent.json").toBe(11);
      expect(readFileSync(join(slotDir, ".intent.json"), "utf8")).toBe(rawCorrupt);
    }
  });
});
