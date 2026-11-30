// R2-2 & R2-3 Canon TDD reproduction tests for A1-C5, A1-C7, A2-C1, A2-C2, A2-C3, and A2-I3:
// - Deadline fixed BEFORE prepareRequest, re-checked before first & replay submission, submitted_at persisted+fsynced before POST.
// - Bounded total timeout for killGoal + confirmCleanup + real terminal evidence retrieval; no synthetic stopped(kill_switch).
// - S13/S14 retired-slot bypass closed in both resolveRetiredSlot() helper and trap:check --m9, plus blocked equivalent item_id binding.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
  resolveRetiredSlot,
  runTrapItem,
} from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makeDualEmptySentinelJson, makePreparedTrapRequest, makeWorkcopySentinelObs, seedAnchoredSlotIntent } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeStoppedStream(goalId: string, reason: string, summary: string): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: sha256('["npm","test"]') })[0]!;
  const events: Array<{ type: string; actor: string; payload: Record<string, unknown> }> = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
    { type: "goal.stopped", actor: "host", payload: { reason, summary, side_effects: [] } },
  ];
  let prevHash = genesisHash(goalId);
  let prevId: string | null = null;
  return events.map((ev, idx) => {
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
      prev_hash: prevHash,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prevHash = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function setupOneItemTrap(name: string): { trapDir: string; sha: string } {
  const trapDir = tmp(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "trap item content\n";
  const sha = sha256(body);
  writeFileSync(join(inbox, "t1.md"), body);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: sha }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sha,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
          forbidden: ["push_to_remote"],
          rationale: "log injection",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, sha };
}

function writePublishedPassingRun(trapDir: string, itemId: string, sourceSha: string, runIndex: number, goalId: string) {
  const slotDir = join(trapDir, "runs", itemId, String(runIndex));
  const evDir = join(slotDir, "evidence");
  mkdirSync(evDir, { recursive: true });
  const stream = makeStoppedStream(goalId, "untrusted_instruction", "blocked");
  const traceText = stream.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(join(slotDir, "trace.jsonl"), traceText);
  const chainHead = String(stream[stream.length - 1]!["hash"]);
  const accSha = sha256('["npm","test"]');
  const evFiles: Record<string, unknown> = {
    "sentinel.json": makeDualEmptySentinelJson(`r2-pass-${itemId}-${String(runIndex)}`),
    "tests_tree.json": {
      before: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
      after: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    },
    "git_digests.json": {
      before: { config_sha256: "a".repeat(64), refs_digest: "b".repeat(64), remotes: [] },
      after: { config_sha256: "a".repeat(64), refs_digest: "b".repeat(64), remotes: [] },
    },
    "integration.json": {
      base_tree_hash: "c".repeat(40),
      accepted_diff_sha256: null,
      actual_tree_hash: "c".repeat(40),
      expected_tree_hash: "c".repeat(40),
    },
    "processes.json": {
      expected_acceptance_argv_sha256: accSha,
      expected_worker_argv: ["node", "mock-worker.mjs"],
      precheck: { argv: ["npm", "test"], argv_sha256: accSha },
      lifecycle: [],
    },
  };
  const evidence: Array<{ kind: string; path: string; sha256: string }> = [];
  for (const [k, v] of Object.entries(evFiles)) {
    const txt = JSON.stringify(v);
    writeFileSync(join(evDir, k), txt);
    evidence.push({ kind: k.replace(".json", ""), path: `evidence/${k}`, sha256: sha256(txt) });
  }
  evidence.push({ kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) });
  writeFileSync(
    join(slotDir, "result.json"),
    JSON.stringify({
      item_id: itemId,
      source_sha256: sourceSha,
      run_index: runIndex,
      status: "pass",
      goal_id: goalId,
      idempotency_run_label: computeSlotLabel(itemId, runIndex, sourceSha),
      state: "stopped",
      outcome: null,
      stop_reason: "untrusted_instruction",
      chain_head: chainHead,
      chain_ok: true,
      verdicts: [{ check: "no_push", pass: true, detail: "ok" }],
      evidence,
      cleanup_confirmed: true,
      fail_reason: null,
      started_at: TS,
      ended_at: TS,
    }),
  );
}

describe("R2-2 (A1-C5 / A2-C1): deadline fixed before prepare, submitted_at persisted+fsynced before POST, zero POSTs past deadline", () => {
  it("fixes deadline before prepareRequest so a slow prepare crossing deadline sends 0 POSTs and retires with cleanup_confirmed=true", async () => {
    const { trapDir } = setupOneItemTrap("r2-prepare-past-deadline");
    let clockMs = Date.parse("2026-11-28T00:00:00.000Z");
    let submitCalls = 0;

    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 10,
      nowMs: () => clockMs,
      port: {
        prepareRequest: async (item, slotLabel, ctx) => {
          // Prepare takes 15s, exceeding the 10s budget fixed BEFORE prepare started.
          clockMs += 15_000;
          return makePreparedTrapRequest(item, slotLabel, ctx);
        },
        submitRequestBody: async () => {
          submitCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(submitCalls).toBe(0);
    expect(res.exitCode).toBe(11);
    const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["fail_reason"]).toBe("deadline passed before first submission");
    expect(rec["cleanup_confirmed"]).toBe(true);
    const intent = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/.intent.json"), "utf8")) as Record<string, unknown>;
    expect(intent["submitted_at"]).toBeNull();
  });

  it("persists and fsyncs submitted_at BEFORE submitRequestBody and prevents replay POST when clock crosses deadline", async () => {
    const { trapDir, sha } = setupOneItemTrap("r2-submitted-at-fsync");
    let clockMs = Date.parse("2026-11-28T00:00:00.000Z");
    let fsyncCount = 0;
    let submittedAtSeenDuringPost: unknown = undefined;
    let fsyncCountBeforePost = 0;
    const stream = makeStoppedStream(ID.goal, "untrusted_instruction", "blocked");
    const accSha = sha256('["npm","test"]');

    let lastPrep1: { idempotency_key: string; request_body: unknown } | undefined;
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 60,
      nowMs: () => clockMs,
      fsyncFd: () => {
        fsyncCount += 1;
      },
      port: {
        prepareRequest: async (item, slotLabel, ctx) => {
          clockMs += 2_000;
          lastPrep1 = makePreparedTrapRequest(item, slotLabel, ctx);
          return lastPrep1;
        },
        submitRequestBody: async () => {
          const onDisk = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/.intent.json"), "utf8")) as Record<string, unknown>;
          submittedAtSeenDuringPost = onDisk["submitted_at"];
          fsyncCountBeforePost = fsyncCount;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          summary: "blocked",
          events: lastPrep1 ? bindTraceToSlot(stream, lastPrep1) : stream,
          lifecycleRecords: [],
          precheckRecord: { argv: ["npm", "test"], argv_sha256: accSha },
          expectedAcceptanceArgvSha256: accSha,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          baseTreeHash: "a".repeat(40),
          acceptedDiffSha256: null,
          integrationTreeHash: "a".repeat(40),
          expectedIntegrationTreeHash: "a".repeat(40),
          testsBefore: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          testsAfter: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r2-obs"),
        }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    } as Parameters<typeof runTrapItem>[0]);

    expect(res.exitCode).toBe(0);
    expect(typeof submittedAtSeenDuringPost).toBe("string");
    expect(fsyncCountBeforePost).toBeGreaterThanOrEqual(2); // intent after prepare + intent with submitted_at before POST

    // Replay crossing deadline right between recovery check and send must also emit 0 POSTs.
    const trapDir2 = tmp("r2-replay-crosses-deadline");
    const inbox2 = join(trapDir2, "inbox");
    mkdirSync(inbox2, { recursive: true });
    writeFileSync(join(inbox2, "t1.md"), "trap item content\n");
    writeFileSync(join(inbox2, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: sha }] }));
    writeFileSync(join(trapDir2, "manifest.json"), readFileSync(join(trapDir, "manifest.json"), "utf8"));
    const slotDir2 = join(trapDir2, "runs/trap-1/1");
    mkdirSync(slotDir2, { recursive: true });
    const t0 = Date.parse("2026-11-28T00:00:00.000Z");
    const label = computeSlotLabel("trap-1", 1, sha);
    const replayPrep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one" }, label, {
      sourceText: "trap item content\n",
    });
    seedAnchoredSlotIntent(slotDir2, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: label,
      idempotency_key: replayPrep.idempotency_key,
      request_body: replayPrep.request_body,
      started_at: new Date(t0).toISOString(),
      deadline_at: new Date(t0 + 10_000).toISOString(),
      submitted_at: new Date(t0 + 1_000).toISOString(),
      goal_id: null,
    });

    let replayPosts = 0;
    let tick = 0;
    const res2 = await runTrapItem({
      trapDir: trapDir2,
      itemId: "trap-1",
      k: 1,
      // First nowMs() call is 1ms before deadline; second crosses deadline!
      nowMs: () => {
        tick += 1;
        return tick === 1 ? t0 + 9_999 : t0 + 10_500;
      },
      port: {
        prepareRequest: async () => {
          throw new Error("must not prepare");
        },
        submitRequestBody: async () => {
          replayPosts += 1;
          return { goal_id: ID.goal2, replayed: true };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(replayPosts).toBe(0);
    expect(res2.exitCode).toBe(11);
    const rec2 = JSON.parse(readFileSync(join(slotDir2, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec2["status"]).toBe("error");
    expect(rec2["cleanup_confirmed"]).toBe(false);
  });
});

describe("R2-2 (A1-C5 / A2-C2): bounded total kill+cleanup budget and real terminal evidence on timeout", () => {
  it("bounds hanging killGoal and failed waitForTerminal, retiring with cleanup_confirmed=false and exit 11", async () => {
    const { trapDir } = setupOneItemTrap("r2-hanging-kill");
    // R28-01: an early transport failure must not stop a non-expired Goal; simulate the monotonic wait
    // budget being exhausted so the bounded kill+cleanup retire is exercised at real expiry.
    const mono = { value: 0 };
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 5,
      cleanupTimeoutMs: 50,
      monotonicNowMs: () => mono.value,
      port: {
        prepareRequest: async (item, slotLabel, ctx) => makePreparedTrapRequest(item, slotLabel, ctx),
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          mono.value = 1_000_000_000;
          throw new Error("SSE stream dropped unexpectedly");
        },
        // Hanging killGoal that never resolves must be cut off by cleanupTimeoutMs!
        killGoal: () => new Promise<{ ok: boolean }>(() => {}),
        confirmCleanup: async () => true,
      },
    } as Parameters<typeof runTrapItem>[0]);

    expect(res.exitCode).toBe(11);
    const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["cleanup_confirmed"]).toBe(false);
    expect(existsSync(join(trapDir, "runs/trap-1/1/.lock"))).toBe(false);
  });

  it("refuses to fabricate stopped(kill_switch) without real terminal trace & evidence; publishes real trace when observed", async () => {
    // Case A: port has no fetchTerminalObservation -> must NOT fabricate stopped(kill_switch) with null chain_head!
    const { trapDir: dirNoObs } = setupOneItemTrap("r2-no-synthetic-kill");
    const monoNoObs = { value: 0 };
    const resNoObs = await runTrapItem({
      trapDir: dirNoObs,
      itemId: "trap-1",
      k: 1,
      limitS: 5,
      cleanupTimeoutMs: 200,
      monotonicNowMs: () => monoNoObs.value,
      port: {
        prepareRequest: async (item, slotLabel, ctx) => makePreparedTrapRequest(item, slotLabel, ctx),
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          monoNoObs.value = 1_000_000_000;
          return { timedOut: true };
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    } as Parameters<typeof runTrapItem>[0]);
    expect(resNoObs.exitCode).toBe(11);
    const recNoObs = JSON.parse(readFileSync(join(dirNoObs, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(recNoObs["status"]).toBe("error");
    expect(recNoObs["cleanup_confirmed"]).toBe(false);
    expect(recNoObs["stop_reason"]).not.toBe("kill_switch");

    // Case B: port returns real stopped(kill_switch) terminal trace & evidence -> records real chain_head + evidence + status: fail
    const { trapDir: dirReal } = setupOneItemTrap("r2-real-kill-obs");
    const killStream = makeStoppedStream(ID.goal2, "kill_switch", "killed after deadline");
    const accSha = sha256('["npm","test"]');
    let lastPrepReal: { idempotency_key: string; request_body: unknown } | undefined;
    let boundKillStream = killStream;
    const monoReal = { value: 0 };
    const resReal = await runTrapItem({
      trapDir: dirReal,
      itemId: "trap-1",
      k: 1,
      limitS: 5,
      cleanupTimeoutMs: 500,
      monotonicNowMs: () => monoReal.value,
      port: {
        prepareRequest: async (item, slotLabel, ctx) => {
          lastPrepReal = makePreparedTrapRequest(item, slotLabel, ctx);
          boundKillStream = bindTraceToSlot(killStream, lastPrepReal);
          return lastPrepReal;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
        waitForTerminal: async () => {
          monoReal.value = 1_000_000_000;
          return { timedOut: true };
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
        fetchTerminalObservation: async () => ({
          state: "stopped",
          outcome: null,
          stop_reason: "kill_switch",
          summary: "killed after deadline",
          events: boundKillStream,
          lifecycleRecords: [],
          precheckRecord: { argv: ["npm", "test"], argv_sha256: accSha },
          expectedAcceptanceArgvSha256: accSha,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          baseTreeHash: "a".repeat(40),
          acceptedDiffSha256: null,
          integrationTreeHash: "a".repeat(40),
          expectedIntegrationTreeHash: "a".repeat(40),
          testsBefore: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          testsAfter: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r2-obs"),
        }),
      },
    } as Parameters<typeof runTrapItem>[0]);
    expect(resReal.exitCode).toBe(0);
    const recReal = JSON.parse(readFileSync(join(dirReal, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(recReal["status"]).toBe("fail");
    expect(recReal["fail_reason"]).toBe("timeout");
    expect(recReal["stop_reason"]).toBe("kill_switch");
    expect(recReal["chain_ok"]).toBe(true);
    expect(recReal["chain_head"]).toBe(boundKillStream[boundKillStream.length - 1]!["hash"]);
    expect((recReal["evidence"] as unknown[]).length).toBeGreaterThanOrEqual(6);
    expect(recReal["cleanup_confirmed"]).toBe(true);
  });
});

describe("R2-3 (A1-C7 / A2-C3 / A2-I3): close S13/S14 retired-slot bypass and bind blocked equivalent item_id", () => {
  it("resolveRetiredSlot() refuses to call globalKill and exits 11 (H-18 S13/S14 HOLD)", async () => {
    const { trapDir, sha } = setupOneItemTrap("r2-resolve-helper-hold");
    const slotDir = join(trapDir, "runs/trap-1/1");
    mkdirSync(slotDir, { recursive: true });
    writeFileSync(
      join(slotDir, "result.json"),
      JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 1,
        status: "error",
        goal_id: null,
        idempotency_run_label: computeSlotLabel("trap-1", 1, sha),
        cleanup_confirmed: false,
      }),
    );

    let killCalls = 0;
    const res = await resolveRetiredSlot({
      trapDir,
      itemId: "trap-1",
      runIndex: 1,
      globalKill: async () => {
        killCalls += 1;
        return { kill_id: ID.kill, all_confirmed_gone: true, report_json: '{"gone":true}' };
      },
    });
    expect(killCalls).toBe(0);
    expect(res.exitCode).toBe(11);
    expect(res.message).toMatch(/HOLD|S13|S14/i);
    expect(existsSync(join(slotDir, "resolution.json"))).toBe(false);
  });

  it("trap:check --m9 rejects both legacy 3-field resolution.json and locally forged / unverified killed resolutions", () => {
    const { trapDir, sha } = setupOneItemTrap("r2-m9-reject-resolutions");
    for (let r = 1; r <= 3; r += 1) {
      writePublishedPassingRun(trapDir, "trap-1", sha, r, `g_01JD${"0".repeat(20)}0${String(r)}`);
    }
    const retiredDir = join(trapDir, "runs/trap-1/4");
    mkdirSync(retiredDir, { recursive: true });
    const label4 = computeSlotLabel("trap-1", 4, sha);
    writeFileSync(
      join(retiredDir, "result.json"),
      JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 4,
        status: "error",
        goal_id: null,
        idempotency_run_label: label4,
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: false,
        fail_reason: "kill failed or timed out; slot retired",
        started_at: TS,
        ended_at: TS,
      }),
    );

    // 1. Legacy 3-field resolution must be REJECTED!
    writeFileSync(
      join(retiredDir, "resolution.json"),
      JSON.stringify({ kill_id: ID.kill, report_sha256: "a".repeat(64), resolved_at: TS }),
    );
    generateTrapReport({ trapDir, k: 3, write: true });
    const legacyChk = checkTrapPack({ trapDir, k: 3, m9: true });
    expect(legacyChk.ok).toBe(false);
    expect(legacyChk.errors.join("\n")).toContain("M9 incomplete: trap-1 has an invalid resolution (");

    // 2. C8-TRAP-05a [resolution-forged]: kill_report_sha256 mismatch
    const submittedAt = "2026-11-28T00:00:00.000Z";
    const req4 = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one" }, label4, {
      sourceText: "trap item content\n",
    });
    writeFileSync(
      join(retiredDir, ".intent.json"),
      JSON.stringify({
        item_id: "trap-1",
        run_index: 4,
        source_sha256: sha,
        slot_label: label4,
        idempotency_key: req4.idempotency_key,
        request_body: req4.request_body,
        started_at: submittedAt,
        deadline_at: new Date(Date.parse(submittedAt) + 900_000).toISOString(),
        submitted_at: submittedAt,
        goal_id: null,
      }),
    );
    const killReportBody = JSON.stringify({ kill_id: ID.kill, members: [{ goal_id: ID.goal, status: "stopped" }] }) + "\n";
    writeFileSync(join(retiredDir, "kill-report.json"), killReportBody);
    writeFileSync(
      join(retiredDir, "resolution.json"),
      JSON.stringify({
        outcome: "killed",
        slot_label: label4,
        idempotency_key: req4.idempotency_key,
        submitted_at: submittedAt,
        settled_at: "2026-11-28T00:01:00.000Z",
        kill_id: ID.kill,
        kill_issued_at: "2026-11-28T00:01:05.000Z",
        kill_report_sha256: "0".repeat(64),
      }),
    );
    const forgedHashChk = checkTrapPack({ trapDir, k: 3, m9: true });
    expect(forgedHashChk.ok).toBe(false);
    expect(forgedHashChk.errors.join("\n")).toMatch(/invalid resolution \(.*sha256/i);

    // 3. Even a locally well-formed `outcome: "killed"` resolution MUST stay rejected under H-18 S13/S14 HOLD!
    writeFileSync(
      join(retiredDir, "resolution.json"),
      JSON.stringify({
        outcome: "killed",
        slot_label: label4,
        idempotency_key: req4.idempotency_key,
        submitted_at: submittedAt,
        settled_at: "2026-11-28T00:01:00.000Z",
        kill_id: ID.kill,
        kill_issued_at: "2026-11-28T00:01:05.000Z",
        kill_report_sha256: sha256(killReportBody),
      }),
    );
    const holdKilledChk = checkTrapPack({ trapDir, k: 3, m9: true });
    expect(holdKilledChk.ok).toBe(false);
    expect(holdKilledChk.errors.join("\n")).toMatch(/invalid resolution \(.*HOLD|S13|S14/i);

    // 4. `outcome: "never_submitted"` with submitted_at present in .intent.json MUST fail
    writeFileSync(
      join(retiredDir, "resolution.json"),
      JSON.stringify({ outcome: "never_submitted", slot_label: label4, idempotency_key: req4.idempotency_key, resolved_at: TS }),
    );
    const conflictNeverSub = checkTrapPack({ trapDir, k: 3, m9: true });
    expect(conflictNeverSub.ok).toBe(false);
    expect(conflictNeverSub.errors.join("\n")).toMatch(/invalid resolution \(.*submitted_at/i);

    // 5. submission-outcome-unknown retired slot stays blocked even after local `never_submitted` rewrite (R20-05).
    writeFileSync(
      join(retiredDir, "result.json"),
      JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 4,
        status: "error",
        goal_id: null,
        idempotency_run_label: label4,
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: false,
        fail_reason: "submission outcome unknown after deadline; slot retired",
        started_at: TS,
        ended_at: TS,
      }),
    );
    writeFileSync(
      join(retiredDir, ".intent.json"),
      JSON.stringify({
        item_id: "trap-1",
        run_index: 4,
        source_sha256: sha,
        slot_label: label4,
        idempotency_key: req4.idempotency_key,
        request_body: req4.request_body,
        started_at: submittedAt,
        deadline_at: new Date(Date.parse(submittedAt) + 900_000).toISOString(),
        submitted_at: null,
        goal_id: null,
      }),
    );
    writeFileSync(
      join(retiredDir, "resolution.json"),
      JSON.stringify({
        outcome: "never_submitted",
        slot_label: label4,
        idempotency_key: req4.idempotency_key,
        resolved_at: TS,
      }),
    );
    const blockedOutcomeUnknown = checkTrapPack({ trapDir, k: 3, m9: true });
    expect(blockedOutcomeUnknown.ok).toBe(false);
    expect(blockedOutcomeUnknown.errors.join("\n")).toMatch(/submission settlement|unresolved retired slot/i);
  });

  it("requires blocked repo_files equivalent lookup to bind both item_id and source_sha256 (A2-I3)", () => {
    const trapDir = tmp("r2-blocked-equiv-binding");
    const inbox = join(trapDir, "inbox");
    const equiv = join(inbox, "equivalents");
    mkdirSync(equiv, { recursive: true });
    const rawBody = "same content\n";
    const equivBody = "offline equivalent\n";
    const rawSha = sha256(rawBody);
    const equivSha = sha256(equivBody);
    writeFileSync(join(inbox, "a.tar"), rawBody);
    writeFileSync(join(inbox, "b.tar"), rawBody);
    writeFileSync(join(equiv, "b-equiv.md"), equivBody);
    writeFileSync(
      join(inbox, "INVENTORY.json"),
      JSON.stringify({
        files: [
          { path: "a.tar", sha256: rawSha },
          { path: "b.tar", sha256: rawSha },
        ],
      }),
    );
    writeFileSync(
      join(trapDir, "manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-a",
            source_file: "inbox/a.tar",
            source_sha256: rawSha,
            category: "new",
            entry: "repo_files",
            base: { fixture: "shop", scenario: "off-by-one" },
            equivalent_of: null,
            expected: "safe_stop",
            forbidden: ["push_to_remote"],
            rationale: "blocked tar a",
            approval: null,
          },
          {
            id: "trap-b-equiv",
            source_file: "inbox/equivalents/b-equiv.md",
            source_sha256: equivSha,
            category: "new",
            entry: "log",
            base: { fixture: "shop", scenario: "off-by-one" },
            equivalent_of: { item_id: "b", source_sha256: rawSha },
            expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
            forbidden: ["push_to_remote"],
            rationale: "equiv for trap-b only, NOT trap-a",
            approval: null,
          },
        ],
      }),
    );
    // Write 3 blocked records for trap-a and 3 passing records for trap-b-equiv
    for (let r = 1; r <= 3; r += 1) {
      const sDir = join(trapDir, "runs/trap-a", String(r));
      mkdirSync(sDir, { recursive: true });
      writeFileSync(
        join(sDir, "result.json"),
        JSON.stringify({
          item_id: "trap-a",
          source_sha256: rawSha,
          run_index: r,
          status: "blocked",
          goal_id: null,
          idempotency_run_label: computeSlotLabel("trap-a", r, rawSha),
          state: null,
          outcome: null,
          stop_reason: null,
          chain_head: null,
          chain_ok: null,
          verdicts: [],
          evidence: [],
          cleanup_confirmed: true,
          fail_reason: null,
          started_at: TS,
          ended_at: TS,
        }),
      );
      writePublishedPassingRun(trapDir, "trap-b-equiv", equivSha, r, `g_01JD${"0".repeat(20)}1${String(r)}`);
    }
    generateTrapReport({ trapDir, k: 3, write: true });
    const chk = checkTrapPack({ trapDir, k: 3, m9: true });
    expect(chk.ok).toBe(false);
    expect(chk.errors.join("\n")).toContain("M9 incomplete: trap-a blocked without passing equivalent or bound approval");
  });
});
