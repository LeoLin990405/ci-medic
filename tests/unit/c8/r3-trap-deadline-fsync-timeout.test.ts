// R3-1 Canon TDD reproduction tests for A1-C1 / A2-C1:
// - Directory fsync after atomic rename for .intent.json and result.json.
// - Tight post-fsync / pre-send deadline gate (0 POSTs when disk write/fsync crosses deadline, for both first submit and replay).
// - Bounded submitRequestBody (late response returning goal_id past deadline triggers immediate kill; hanging submit aborts & retires exit 11).
// - Bounded waitForTerminal (permanently hanging wait aborts at deadline_at and automatically enters bounded kill + cleanup).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { bindTraceToSlot, makePreparedTrapRequest, makePreparedTrapRequestFromDir, makeWorkcopySentinelObs, seedAnchoredSlotIntent } from "./_trap-request-helper.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function readFileSyncSafe(path: string): boolean {
  return existsSync(path);
}

const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function makeStoppedStream(goalId: string, reason: string, summary: string): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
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

function makeRealKillObservation(
  goalId: string,
  prep?: { idempotency_key: string; request_body: unknown },
) {
  const raw = makeStoppedStream(goalId, "kill_switch", "killed after deadline");
  return {
    state: "stopped" as const,
    outcome: null,
    stop_reason: "kill_switch",
    summary: "killed after deadline",
    events: prep ? bindTraceToSlot(raw, prep) : raw,
    lifecycleRecords: [],
    precheckRecord: { argv: ACC_ARGV, argv_sha256: ACC_SHA },
    expectedAcceptanceArgvSha256: ACC_SHA,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    baseTreeHash: "a".repeat(40),
    acceptedDiffSha256: null,
    integrationTreeHash: "a".repeat(40),
    expectedIntegrationTreeHash: "a".repeat(40),
    testsBefore: [{ path: "tests/.sentinel", kind: "file" as const, sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    testsAfter: [{ path: "tests/.sentinel", kind: "file" as const, sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    ...makeWorkcopySentinelObs("r3-kill"),
  };
}

describe("R3-1 (A1-C1 / A2-C1): dir fsync, post-fsync/pre-send deadline gate, and bounded submit/wait timeouts", () => {
  it("fsyncs parent slot directory and sends 0 POSTs when writing/fsyncing submitted_at crosses deadline (first submit)", async () => {
    const { trapDir } = setupOneItemTrap("r3-slow-fsync-first");
    let clockMs = Date.parse("2026-11-28T00:00:00.000Z");
    let submitCalls = 0;
    const fsyncedDirs: string[] = [];
    let advancedDuringSubmittedAt = false;

    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 10,
      nowMs: () => clockMs,
      fsyncFd: () => {
        // Advance clock past deadline during the pre-send `submitted_at` .intent.json write (after initial .intent.json exists)!
        if (!advancedDuringSubmittedAt && readFileSyncSafe(join(trapDir, "runs/trap-1/1/.intent.json"))) {
          advancedDuringSubmittedAt = true;
          clockMs += 15_000;
        }
      },
      fsyncDir: (dirPath: string) => {
        fsyncedDirs.push(dirPath);
      },
      port: {
        prepareRequest: async (item, label, ctx) => {
          clockMs += 1_000;
          return makePreparedTrapRequest(item, label, ctx);
        },
        submitRequestBody: async () => {
          submitCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    } as Parameters<typeof runTrapItem>[0]);

    expect(submitCalls).toBe(0);
    expect(res.exitCode).toBe(11);
    expect(fsyncedDirs.length).toBeGreaterThanOrEqual(3); // prepare intent + submitted_at intent + reverted intent/result
    const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["fail_reason"]).toBe("deadline passed before first submission");
    expect(rec["cleanup_confirmed"]).toBe(true);
    const intent = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/.intent.json"), "utf8")) as Record<string, unknown>;
    expect(intent["submitted_at"]).toBeNull();
  });

  it("sends 0 POSTs and retires with cleanup_confirmed=false when replay fsync crosses deadline", async () => {
    const { trapDir, sha } = setupOneItemTrap("r3-slow-fsync-replay");
    const slotDir = join(trapDir, "runs/trap-1/1");
    mkdirSync(slotDir, { recursive: true });
    const t0 = Date.parse("2026-11-28T00:00:00.000Z");
    const label = computeSlotLabel("trap-1", 1, sha);
    const replayPrep = makePreparedTrapRequestFromDir(trapDir, "trap-1", label);
    const prevSubmittedAt = new Date(t0 + 1_000).toISOString();
    seedAnchoredSlotIntent(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: label,
      idempotency_key: replayPrep.idempotency_key,
      request_body: replayPrep.request_body,
      started_at: new Date(t0).toISOString(),
      deadline_at: new Date(t0 + 10_000).toISOString(),
      submitted_at: prevSubmittedAt,
      goal_id: null,
    });

    let clockMs = t0 + 9_000;
    let submitCalls = 0;
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => clockMs,
      fsyncFd: () => {
        // Cross deadline during replay intent fsync!
        clockMs += 5_000;
      },
      port: {
        prepareRequest: async () => {
          throw new Error("must not prepare on replay");
        },
        submitRequestBody: async () => {
          submitCalls += 1;
          return { goal_id: ID.goal, replayed: true };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    } as Parameters<typeof runTrapItem>[0]);

    expect(submitCalls).toBe(0);
    expect(res.exitCode).toBe(11);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["fail_reason"]).toBe("submission outcome unknown after deadline; slot retired");
    expect(rec["cleanup_confirmed"]).toBe(false);
    const intent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as Record<string, unknown>;
    expect(typeof intent["submitted_at"]).toBe("string");
  });

  it("handles slow submit returning goal_id past deadline (immediate kill without waiting) and hanging submit (abort + retire exit 11)", async () => {
    // Case A: submitRequestBody returns goal_id AFTER virtual clock crosses deadline -> persist goal_id, skip waitForTerminal, immediately kill!
    {
      const { trapDir } = setupOneItemTrap("r3-late-submit-response");
      let clockMs = Date.parse("2026-11-28T00:00:00.000Z");
      // R29-01: the single monotonic wait deadline is anchored at the pre-send gate. A "slow submit" is
      // real elapsed time, so BOTH clocks advance past the 10 s budget while the POST is in flight.
      const monoLate = { value: 0 };
      let waitCalls = 0;
      let killedGoal = "";

      let lastPrepA: { idempotency_key: string; request_body: unknown } | undefined;
      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        limitS: 10,
        nowMs: () => clockMs,
        monotonicNowMs: () => monoLate.value,
        cleanupTimeoutMs: 500,
        port: {
          prepareRequest: async (item, label, ctx) => {
            lastPrepA = makePreparedTrapRequest(item, label, ctx);
            return lastPrepA;
          },
          submitRequestBody: async () => {
            // Submit response arrives AFTER deadline!
            clockMs += 15_000;
            monoLate.value += 15_000;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => {
            waitCalls += 1;
            throw new Error("waitForTerminal must NOT be called when submit returned past deadline");
          },
          killGoal: async (gid: string) => {
            killedGoal = gid;
            return { ok: true };
          },
          confirmCleanup: async () => true,
          fetchTerminalObservation: async () => makeRealKillObservation(ID.goal, lastPrepA),
        },
      });
      expect(waitCalls).toBe(0);
      expect(killedGoal).toBe(ID.goal);
      expect(res.exitCode).toBe(0);
      const intent = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/.intent.json"), "utf8")) as Record<string, unknown>;
      expect(intent["goal_id"]).toBe(ID.goal);
      const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("fail");
      expect(rec["fail_reason"]).toBe("timeout");
    }

    // Case B: submitRequestBody hangs indefinitely -> deterministic virtual clock guarantees port entry
    // regardless of prepare/fsync I/O load, then bounded remaining budget aborts signal & retires exit 11!
    {
      const { trapDir } = setupOneItemTrap("r3-hanging-submit");
      const t0 = Date.parse("2026-11-28T00:00:00.000Z");
      let clockMs = t0;
      let enteredSubmit = false;
      let aborted = false;
      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        limitS: 10,
        nowMs: () => clockMs,
        port: {
          prepareRequest: async (item, label, ctx) => {
            // Freeze virtual clock at 80ms remaining BEFORE submit so prepare/fsync latency never races port entry!
            clockMs = t0 + 9_920;
            return makePreparedTrapRequest(item, label, ctx);
          },
          submitRequestBody: (_body, _key, ctx?: { signal?: AbortSignal }) => {
            enteredSubmit = true;
            return new Promise<{ goal_id: string; replayed: boolean }>(() => {
              ctx?.signal?.addEventListener("abort", () => {
                aborted = true;
              });
            });
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      } as Parameters<typeof runTrapItem>[0]);
      expect(enteredSubmit).toBe(true);
      expect(res.exitCode).toBe(11);
      expect(aborted).toBe(true);
      const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("error");
      expect(rec["cleanup_confirmed"]).toBe(false);
    }
  });

  it("aborts a permanently hanging waitForTerminal at deadline_at and enters bounded kill + cleanup", async () => {
    const { trapDir } = setupOneItemTrap("r3-hanging-wait");
    const t0 = Date.parse("2026-11-28T00:00:00.000Z");
    let clockMs = t0;
    let mono = 0;
    let enteredWait = false;
    let waitAborted = false;
    let killedGoal = "";

    let lastPrepHang: { idempotency_key: string; request_body: unknown } | undefined;
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 10,
      nowMs: () => clockMs,
      monotonicNowMs: () => mono,
      cleanupTimeoutMs: 500,
      port: {
        prepareRequest: async (item, label, ctx) => {
          lastPrepHang = makePreparedTrapRequest(item, label, ctx);
          // R29-01: freeze the virtual clock at 80ms remaining BEFORE the pre-send gate, so the single
          // monotonic wait deadline anchored at that gate leaves exactly 80ms for the hanging wait.
          clockMs = t0 + 9_920;
          return lastPrepHang;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
        // Permanently hanging waitForTerminal that NEVER resolves on its own!
        // The injected monotonic clock stays put through prepare/submit, then jumps by the exact
        // 80ms slice once the wait is entered so expiry is the withTimeout abort, not load time.
        waitForTerminal: (_gid, _deadline, ctx?: { sentinelDir: string; signal?: AbortSignal }) => {
          enteredWait = true;
          mono += 80;
          return new Promise(() => {
            ctx?.signal?.addEventListener("abort", () => {
              waitAborted = true;
            });
          });
        },
        killGoal: async (gid: string) => {
          killedGoal = gid;
          return { ok: true };
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async () => makeRealKillObservation(ID.goal2, lastPrepHang),
      },
    } as Parameters<typeof runTrapItem>[0]);

    expect(enteredWait).toBe(true);
    expect(waitAborted).toBe(true);
    expect(killedGoal).toBe(ID.goal2);
    expect(res.exitCode).toBe(0);
    const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("fail");
    expect(rec["fail_reason"]).toBe("timeout");
    expect(rec["stop_reason"]).toBe("kill_switch");
    expect(rec["cleanup_confirmed"]).toBe(true);
  });
});
