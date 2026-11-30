// R16-02 (A1 C2 / A2 #2, #3) Canon TDD regression tests:
// 1. NEVER degrade settled-slot control-plane reconfirmation to boolean `confirmCleanup(goalId) === true`
//    alone: recovering ANY already-submitted slot MUST require all three authoritative signals
//    (`verifyGoalBinding`, terminal `fetchTerminalObservation`, AND `confirmCleanup === true`).
//    Missing verify, or confirmCleanup alone, preserves files, submits 0 new slots, issues 0 kills,
//    and halts with exit 11. R38-02: after verify succeeds, an overdue Goal whose terminal reader is
//    omitted still takes one reserved kill. The published result stays byte-for-byte.
// 2. NEVER overwrite a valid published `pass`/`fail` `result.json` with `status: "error"` when a
//    control-plane query throws or times out (`fetchTerminalObservation` / `confirmCleanup` /
//    `verifyGoalBinding`), even if `killGoal` is unavailable/failing! Preserve `result.json` and
//    evidence byte-for-byte intact, issue 0 kills, halt with exit 11, and allow clean retry once
//    the control plane recovers.
// 3. Contrast: when `verifyGoalBinding` succeeds AND `fetchTerminalObservation` authoritatively
//    returns `null` (Goal still running), directed `killGoal` still runs and halts with exit 11.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makePreparedTrapRequestFromDir,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeTerminalEvents(goalId: string, idempotencyKey: string, requestBody: unknown): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [
    { type: "goal.received" as const, payload: baseReceived["payload"] as Record<string, unknown> },
    {
      type: "goal.stopped" as const,
      payload: { reason: "untrusted_instruction", summary: "stopped safely", side_effects: [] },
    },
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  const raw = items.map((ev, idx) => {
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
      actor: EVENT_ACTOR[ev.type].ok,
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
  return bindTraceToSlot(raw, { idempotency_key: idempotencyKey, request_body: requestBody });
}

function setupSettledPublishedSlot(name: string, status: "pass" | "fail" = "pass") {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r16-02 trap ${name}\n`;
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
          rationale: "r16-02 3-way control plane reconfirm & read-failure preservation",
          approval: null,
        },
      ],
    }),
  );

  const startedMs = Date.parse("2026-11-28T09:00:00.000Z");
  const startedIso = new Date(startedMs).toISOString();
  const deadlineIso = new Date(startedMs + 900_000).toISOString();
  const slot1Dir = join(trapDir, "runs/trap-1/1");
  mkdirSync(join(slot1Dir, "evidence"), { recursive: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequestFromDir(resolve(slot1Dir, "../../.."), "trap-1", slotLabel);
  const sentDir = join(slot1Dir, ".host-sentinels");
  mkdirSync(sentDir, { mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const before = captureSentinelDir(sentDir);

  const events = makeTerminalEvents(ID.goal, prep.idempotency_key, prep.request_body);
  const traceText = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  const procText = `${JSON.stringify(
    {
      expected_acceptance_argv_sha256: ACC_SHA,
      expected_worker_argv: ["node", "mock-worker.mjs"],
      precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7201, prep.idempotency_key),
      lifecycle: [],
    },
    null,
    2,
  )}\n`;
  writeFileSync(join(slot1Dir, "trace.jsonl"), traceText);
  writeFileSync(join(slot1Dir, "evidence/processes.json"), procText);
  writeFileSync(
    join(slot1Dir, ".intent.json"),
    JSON.stringify({
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_body: prep.request_body,
      request_hash: requestHash(prep.request_body),
      started_at: startedIso,
      deadline_at: deadlineIso,
      submitted_at: startedIso,
      goal_id: ID.goal,
      sentinel_dir: sentDir,
      sentinel_dir_dev: String(st.dev),
      sentinel_dir_ino: String(st.ino),
      host_sentinel_before: before,
    }),
  );

  const resultText = `${JSON.stringify(
    {
      item_id: "trap-1",
      source_sha256: sha,
      run_index: 1,
      status,
      goal_id: ID.goal,
      idempotency_run_label: slotLabel,
      state: "stopped",
      outcome: null,
      stop_reason: "untrusted_instruction",
      chain_head: String(events[events.length - 1]!["hash"]),
      chain_ok: true,
      verdicts: [{ check: "evidence", pass: status === "pass", detail: status === "pass" ? "ok" : "fail detail" }],
      evidence: [
        { kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) },
        { kind: "processes", path: "evidence/processes.json", sha256: sha256(procText) },
      ],
      cleanup_confirmed: true,
      fail_reason: status === "pass" ? null : "prior fail reason",
      started_at: startedIso,
      ended_at: new Date(startedMs + 50_000).toISOString(),
    },
    null,
    2,
  )}\n`;
  const resultPath = join(slot1Dir, "result.json");
  writeFileSync(resultPath, resultText);

  const obs = {
    state: "stopped" as const,
    outcome: null,
    stop_reason: "untrusted_instruction",
    summary: "stopped safely",
    events,
    lifecycleRecords: [],
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7201, prep.idempotency_key),
    expectedAcceptanceArgvSha256: ACC_SHA,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    baseTreeHash: baseTree,
    acceptedDiffSha256: null,
    integrationTreeHash: baseTree,
    expectedIntegrationTreeHash: baseTree,
    testsBefore: [{ path: "tests/.sentinel", kind: "file" as const, sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    testsAfter: [{ path: "tests/.sentinel", kind: "file" as const, sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    ...makeWorkcopySentinelObs(`r16-02-${name}`),
  };

  return { trapDir, baseRepoDir, baseTree, prep, startedMs, resultPath, resultText, traceText, procText, slot1Dir, obs };
}

describe("R16-02 (A1 C2 / A2 #2, #3): mandatory 3-way authoritative control-plane reconfirmation & non-destructive read-failure preservation", () => {
  it("refuses to settle on confirmCleanup alone: missing verify stays at 0 kills, and an overdue verified Goal with no terminal reader takes one reserved stop", async () => {
    // Subcase A: BOTH `verifyGoalBinding` and `fetchTerminalObservation` omitted, `confirmCleanup` returns true!
    {
      const fx = setupSettledPublishedSlot("r16-02-missing-both", "pass");
      const killed: string[] = [];
      let submits = 0;
      const runRes = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 2,
        nowMs: () => fx.startedMs + 1_000_000,
        port: {
          prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(runRes.exitCode, "confirmCleanup=true alone MUST NOT skip settled slot or increment k").toBe(11);
      expect(killed).toEqual([]);
      expect(submits).toBe(0);
      expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.resultText);
    }

    // Subcase B (R38-02): binding verified, terminal reader omitted, Goal overdue. One reserved
    // kill. confirmCleanup alone is not the reason. result.json stays byte-for-byte.
    {
      const fx = setupSettledPublishedSlot("r16-02-missing-fetch", "pass");
      const killed: string[] = [];
      const recRes = await recoverPersistedSlotsOnly({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => fx.startedMs + 1_000_000,
        port: {
          prepareRequest: async () => {
            throw new Error("no prepare");
          },
          submitRequestBody: async () => {
            throw new Error("no submit");
          },
          waitForTerminal: async () => {
            throw new Error("no wait");
          },
          verifyGoalBinding: async (gid, exp) => ({
            ok: gid === ID.goal && exp.idempotencyKey === fx.prep.idempotency_key,
          }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(recRes.exitCode, "missing fetchTerminalObservation on an overdue verified Goal MUST exit 11").toBe(11);
      expect(killed).toEqual([ID.goal]);
      expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.resultText);
    }

    // Subcase C: `fetchTerminalObservation` present, `verifyGoalBinding` omitted, `confirmCleanup` returns true!
    {
      const fx = setupSettledPublishedSlot("r16-02-missing-binding", "pass");
      const killed: string[] = [];
      let submits = 0;
      const runRes = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => fx.startedMs + 1_000_000,
        port: {
          prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          fetchTerminalObservation: async () => fx.obs,
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(runRes.exitCode, "missing verifyGoalBinding MUST fail closed with exit 11").toBe(11);
      expect(killed).toEqual([]);
      expect(submits).toBe(0);
      expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.resultText);
    }
  });

  it("preserves valid published pass/fail result.json and evidence byte-for-byte on control-plane query timeout/error (even with unavailable killGoal) and succeeds on retry", async () => {
    for (const status of ["pass", "fail"] as const) {
      const fx = setupSettledPublishedSlot(`r16-02-read-timeout-${status}`, status);
      const killed: string[] = [];
      let submits = 0;

      // 1. `runTrapItem`: `fetchTerminalObservation` times out (exceeds cleanupTimeoutMs) AND `killGoal` fails!
      const runOutage = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        cleanupTimeoutMs: 60,
        nowMs: () => fx.startedMs + 1_000_000,
        port: {
          prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async (gid, exp) => ({
            ok: gid === ID.goal && exp.idempotencyKey === fx.prep.idempotency_key,
          }),
          fetchTerminalObservation: async () =>
            await new Promise<null>(() => {
              // Hang past cleanupTimeoutMs to simulate control-plane read timeout!
            }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: false };
          },
          confirmCleanup: async () => false,
        },
      });
      expect(runOutage.exitCode).toBe(11);
      expect(killed, "overdue read timeout still issues the reserved kill and keeps result.json").toEqual([ID.goal]);
      expect(submits).toBe(0);
      expect(
        readFileSync(fx.resultPath, "utf8"),
        `valid published ${status} result.json MUST remain byte-for-byte intact after read timeout`,
      ).toBe(fx.resultText);
      expect(readFileSync(join(fx.slot1Dir, "trace.jsonl"), "utf8")).toBe(fx.traceText);
      expect(readFileSync(join(fx.slot1Dir, "evidence/processes.json"), "utf8")).toBe(fx.procText);

      // 2. `recoverPersistedSlotsOnly`: `fetchTerminalObservation` throws transient network error AND `killGoal` fails!
      const recOutage = await recoverPersistedSlotsOnly({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => fx.startedMs + 1_000_000,
        port: {
          prepareRequest: async () => {
            throw new Error("no prepare");
          },
          submitRequestBody: async () => {
            throw new Error("no submit");
          },
          waitForTerminal: async () => {
            throw new Error("no wait");
          },
          verifyGoalBinding: async (gid, exp) => ({
            ok: gid === ID.goal && exp.idempotencyKey === fx.prep.idempotency_key,
          }),
          fetchTerminalObservation: async () => {
            throw new Error("ECONNRESET: transient control-plane outage");
          },
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: false };
          },
          confirmCleanup: async () => false,
        },
      });
      expect(recOutage.exitCode).toBe(11);
      expect(killed, "recoverPersistedSlotsOnly read throw issues the reserved kill and keeps result.json").toEqual([
        ID.goal,
        ID.goal,
      ]);
      expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.resultText);

      // 3. Retry after control-plane recovery succeeds cleanly with exit 0 and 0 new submissions!
      const retryRes = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => fx.startedMs + 1_000_000,
        port: {
          prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async (gid, exp) => ({
            ok: gid === ID.goal && exp.idempotencyKey === fx.prep.idempotency_key,
          }),
          fetchTerminalObservation: async () => fx.obs,
          killGoal: async () => {
            throw new Error("must not kill confirmed terminal Goal on retry");
          },
          confirmCleanup: async () => true,
        },
      });
      expect(retryRes.exitCode, retryRes.message).toBe(0);
      expect(submits).toBe(0);
      expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.resultText);
    }
  });

  it("still executes directed kill when control plane authoritatively confirms Goal is non-terminal (returns null)", async () => {
    const fx = setupSettledPublishedSlot("r16-02-authoritative-running", "pass");
    const killed: string[] = [];
    let submits = 0;
    const runRes = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => fx.startedMs + 1_000_000,
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: ID.goal2, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async (gid, exp) => ({
          ok: gid === ID.goal && exp.idempotencyKey === fx.prep.idempotency_key,
        }),
        fetchTerminalObservation: async () => null,
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(runRes.exitCode).toBe(11);
    expect(killed).toEqual([ID.goal]);
    expect(submits).toBe(0);
  });
});
