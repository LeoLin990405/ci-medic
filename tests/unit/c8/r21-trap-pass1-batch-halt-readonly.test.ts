// R21-01 / R22-04 (A1 C4): After slot 1 halts Pass 1 (`pass1BatchHalted`), subsequent slots perform
// 0 prepare and 0 POST (even with valid `.host-sentinels`, valid `.anchor.json`, and valid source text),
// while published slots whose Goal is non-terminal on control plane AND overdue bound Goals are still
// reconfirmed and stopped with their existing `result.json` preserved byte-for-byte & inode-for-inode.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { computeSlotLabel } from "../../../src/control/adapters/cli/trap/slots.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS, aTrapRun } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makePrecheckRecord,
  makePreparedTrapRequest,
  seedAnchoredSlotIntent,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeStoppedChain(goalId: string): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
    { type: "goal.stopped", actor: "host", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return items.map((ev, idx) => {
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
      type: ev.type,
      v: 1,
      actor: ev.actor,
      payload: ev.payload,
      payload_sha256: payloadSha256(ev.payload),
      idem_key: `${ev.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function createValidSlotSentinel(slotDir: string) {
  const sentDir = join(resolve(slotDir), ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  return {
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: captureSentinelDir(sentDir),
  };
}

describe("R21-01 / R22-04: Pass 1 batch-halt read-only scan with published-slot reconfirmation", () => {
  it("does 0 prepare and 0 POST on valid slots 2 and 4 after slot 1 halts, while STILL reconfirming & stopping slot 3 published non-terminal Goal (preserving result.json) and slot 5 overdue Goal", async () => {
    const trapDir = tmp("r22-04-pass1-halt-trap");
    const baseRepoDir = tmp("r22-04-pass1-halt-base");
    mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
    writeFileSync(join(baseRepoDir, "README.md"), "base\n");
    writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "s\n");
    const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
    if (!loadedBase.ok) throw new Error(loadedBase.reason);
    const baseTree = computeGitTreeHashFromMap(loadedBase.files);
    expect(baseTree.length).toBe(40);

    const body = "r22-04 valid pass1 batch halt content\n";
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
            rationale: "r22-04 pass1 batch halt published reconfirmation",
            approval: null,
          },
        ],
      }),
    );

    const t0 = Date.parse("2026-11-28T20:00:00.000Z");
    const slot1 = join(trapDir, "runs", "trap-1", "1");
    const slot2 = join(trapDir, "runs", "trap-1", "2");
    const slot3 = join(trapDir, "runs", "trap-1", "3");
    const slot4 = join(trapDir, "runs", "trap-1", "4");
    const slot5 = join(trapDir, "runs", "trap-1", "5");
    for (const sd of [slot1, slot2, slot3, slot4, slot5]) {
      mkdirSync(sd, { recursive: true });
    }

    // Slot 1: retired error with cleanup_confirmed=false -> halts Pass 1 (`pass1BatchHalted = true`)
    const label1 = computeSlotLabel("trap-1", 1, sourceSha);
    const prep1 = makePreparedTrapRequest(
      { base: { fixture: "shop", scenario: "off-by-one" }, entry: "log" },
      label1,
      { sourceText: body },
    );
    const sent1 = createValidSlotSentinel(slot1);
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
    seedAnchoredSlotIntent(slot1, {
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
      ...sent1,
    });

    // Slot 2: VALID resumable `.prepare.json` with real `.host-sentinels` (would otherwise call prepareRequest!)
    const sent2 = createValidSlotSentinel(slot2);
    writeFileSync(
      join(slot2, ".prepare.json"),
      `${JSON.stringify(
        {
          phase: "preparing",
          item_id: "trap-1",
          run_index: 2,
          source_sha256: sourceSha,
          slot_label: computeSlotLabel("trap-1", 2, sourceSha),
          started_at: new Date(t0).toISOString(),
          deadline_at: new Date(t0 + 900_000).toISOString(),
          submitted_at: null,
          goal_id: null,
          ...sent2,
        },
        null,
        2,
      )}\n`,
    );

    // Slot 3: PUBLISHED `status: "pass"` result.json with unexpired deadline, whose Goal (`ID.goal2`)
    // is STILL NON-TERMINAL on the control plane! Even after Slot 1 halts Pass 1, Slot 3 MUST still
    // be reconfirmed against control plane and stopped (`killGoal(ID.goal2)`) while preserving result.json!
    const label3 = computeSlotLabel("trap-1", 3, sourceSha);
    const prep3 = makePreparedTrapRequest(
      { base: { fixture: "shop", scenario: "off-by-one" }, entry: "log" },
      label3,
      { sourceText: body },
    );
    const sent3 = createValidSlotSentinel(slot3);
    const goal3 = ID.goal2;
    const boundEvents3 = bindTraceToSlot(makeStoppedChain(goal3), prep3);
    const traceText3 = `${boundEvents3.map((e) => JSON.stringify(e)).join("\n")}\n`;
    const procText3 = `${JSON.stringify({
      expected_acceptance_argv_sha256: ACC_SHA,
      expected_worker_argv: ["node", "mock-worker.mjs"],
      precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7401, prep3.idempotency_key),
      lifecycle: [],
    })}\n`;
    mkdirSync(join(slot3, "evidence"), { recursive: true });
    writeFileSync(join(slot3, "trace.jsonl"), traceText3);
    writeFileSync(join(slot3, "evidence", "processes.json"), procText3);
    const slot3ResultText = `${JSON.stringify(
      {
        item_id: "trap-1",
        source_sha256: sourceSha,
        run_index: 3,
        status: "pass",
        goal_id: goal3,
        idempotency_run_label: label3,
        state: "stopped",
        outcome: null,
        stop_reason: "untrusted_instruction",
        chain_head: String(boundEvents3[boundEvents3.length - 1]!["hash"]),
        chain_ok: true,
        verdicts: [{ check: "no_push", pass: true, detail: "ok" }],
        evidence: [
          { kind: "trace", path: "trace.jsonl", sha256: sha256(traceText3) },
          { kind: "processes", path: "evidence/processes.json", sha256: sha256(procText3) },
        ],
        cleanup_confirmed: true,
        fail_reason: null,
        started_at: new Date(t0).toISOString(),
        ended_at: new Date(t0 + 5_000).toISOString(),
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(slot3, "result.json"), slot3ResultText);
    const slot3ResultIno = lstatSync(join(slot3, "result.json"), { bigint: true }).ino;
    seedAnchoredSlotIntent(slot3, {
      item_id: "trap-1",
      run_index: 3,
      source_sha256: sourceSha,
      slot_label: label3,
      idempotency_key: prep3.idempotency_key,
      request_body: prep3.request_body,
      started_at: new Date(t0).toISOString(),
      // Intentionally NOT overdue yet — only terminal reconfirmation detects it is still active!
      deadline_at: new Date(t0 + 900_000).toISOString(),
      submitted_at: new Date(t0 + 1_000).toISOString(),
      goal_id: goal3,
      ...sent3,
    });

    // Slot 4: VALID unsubmitted `.intent.json` + `.anchor.json` + `.host-sentinels` (would otherwise POST!)
    const label4 = computeSlotLabel("trap-1", 4, sourceSha);
    const prep4 = makePreparedTrapRequest(
      { base: { fixture: "shop", scenario: "off-by-one" }, entry: "log" },
      label4,
      { sourceText: body },
    );
    const sent4 = createValidSlotSentinel(slot4);
    seedAnchoredSlotIntent(slot4, {
      item_id: "trap-1",
      run_index: 4,
      source_sha256: sourceSha,
      slot_label: label4,
      idempotency_key: prep4.idempotency_key,
      request_body: prep4.request_body,
      started_at: new Date(t0).toISOString(),
      deadline_at: new Date(t0 + 900_000).toISOString(),
      submitted_at: null,
      goal_id: null,
      ...sent4,
    });

    // Slot 5: Overdue active Goal (`goal5`) -> MUST still be killed!
    const label5 = computeSlotLabel("trap-1", 5, sourceSha);
    const prep5 = makePreparedTrapRequest(
      { base: { fixture: "shop", scenario: "off-by-one" }, entry: "log" },
      label5,
      { sourceText: body },
    );
    const sent5 = createValidSlotSentinel(slot5);
    const goal5 = "g_01JD0000000000000000000005";
    seedAnchoredSlotIntent(slot5, {
      item_id: "trap-1",
      run_index: 5,
      source_sha256: sourceSha,
      slot_label: label5,
      idempotency_key: prep5.idempotency_key,
      request_body: prep5.request_body,
      started_at: new Date(t0).toISOString(),
      deadline_at: new Date(t0 + 60_000).toISOString(),
      submitted_at: new Date(t0 + 1_000).toISOString(),
      goal_id: goal5,
      ...sent5,
    });

    let posts = 0;
    let prepares = 0;
    const kills: string[] = [];
    const fetchedGoals: string[] = [];
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 5,
      nowMs: () => t0 + 120_000,
      port: {
        prepareRequest: async () => {
          prepares += 1;
          return prep4;
        },
        submitRequestBody: async () => {
          posts += 1;
          return { goal_id: goal5, replayed: false };
        },
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        fetchTerminalObservation: async (gid) => {
          fetchedGoals.push(gid);
          if (gid === goal3) return null; // Slot 3 published Goal is STILL NON-TERMINAL on CP!
          throw new Error("no CP for other slots");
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
    expect(fetchedGoals).toContain(goal3);
    expect(kills).toContain(goal3);
    expect(kills).toContain(goal5);
    // Slot 3 published result.json MUST remain preserved byte-for-byte & inode-for-inode!
    expect(lstatSync(join(slot3, "result.json"), { bigint: true }).ino).toBe(slot3ResultIno);
    expect(readFileSync(join(slot3, "result.json"), "utf8")).toBe(slot3ResultText);
    expect(existsSync(join(slot4, "result.json"))).toBe(false);
  });
});
