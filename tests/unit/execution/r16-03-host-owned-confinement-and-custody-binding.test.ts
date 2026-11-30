// R16-03 (Auditor 1 C3, Auditor 2 C3 / R45b, C6-STOP-01b, C6-TR-03b, D-3, D-10):
// 1. Run confinement mode (`write_confinement`) and custody key trust (`trust_disk_ledger`, `key_source`)
//    MUST be bound to host-owned `0700`/`0600` state strictly outside child-writable `<workspace>/.cimedic/`.
// 2. Under `write_confinement: "none"` on a Seatbelt-capable Darwin host, if a child overwrites
//    `.cimedic/<outbox_id>/worker.pid` & `launcher.json` with `write_confinement: "seatbelt"`, plants a forged
//    key in `.host-custody-keys/<outbox_id>.key`, and forges an HMAC-signed `descendants.jsonl` targeting an
//    unrelated live PID, restart recovery MUST reject the disk ledger and send ZERO signals to the planted PID!
// 3. `stopAndConfirmGroupB` MUST NEVER elevate trust from child-writable `pidRecord.write_confinement`.
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as custodyRegistry from "../../../src/execution/adapters/process/custody-key-registry.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { buildSeatbeltPolicy } from "../../../src/execution/adapters/sandbox/seatbelt.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import {
  createFsExecutionRuntime,
  createStopWorkerExecutor,
  type ClaimedCommand,
  type ExecContext,
  type StopWorkerPayload,
} from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R16-03: Host-owned confinement & custody key-source binding (never trusting child-writable worker.pid)", () => {
  it("rejects child-spoofed worker.pid write_confinement=seatbelt + planted disk key + forged descendant PID on Seatbelt-capable recovery with ZERO signals sent (A1 C3, A2 C3)", async () => {
    const root = makeTempDir("cimedic-r16-03-spoof-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r16_03_spoof";
    const taskId = "t_r16_03_spoof";
    const outboxId = `o_r16_03_spoof_${Date.now()}_${process.pid}`;
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // 1. Launch real worker under write_confinement="none" (degraded mode on host)
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId,
      outboxId,
      role: "worker",
      useSeatbelt: true,
      preResolvedWriteConfinement: "none",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {},
    });
    sessionsToClean.push(session);
    const started = await session.release();
    await session.wait();
    await session.waitLauncherExit();

    // Verify host-owned run-state directory exists strictly outside workspaces/ with 0700/0600!
    const hostRunStateDir = path.join(dataDir, ".host-run-state");
    const hostRunStateFile = path.join(hostRunStateDir, `${outboxId}.json`);
    expect(fs.existsSync(hostRunStateDir)).toBe(true);
    expect(fs.existsSync(hostRunStateFile)).toBe(true);
    expect(fs.statSync(hostRunStateDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(hostRunStateFile).mode & 0o777).toBe(0o600);
    const persistedHostState = JSON.parse(fs.readFileSync(hostRunStateFile, "utf8")) as Record<string, unknown>;
    expect(persistedHostState.write_confinement).toBe("none");
    expect(persistedHostState.trust_disk_ledger).toBe(false);
    expect(persistedHostState.key_source).toBe("memory");

    // Verify Seatbelt policy denies read/write on .host-run-state as well as .host-custody-keys!
    const policy = buildSeatbeltPolicy({
      treeDir,
      tempDir,
      probeLockPath: path.join(dataDir, "probe", `${taskId}.lock`),
      custodyKeyDir: path.join(dataDir, ".host-custody-keys"),
      hostRunStateDir,
    } as Parameters<typeof buildSeatbeltPolicy>[0]);
    expect(policy).toContain(hostRunStateDir);

    // 2. Malicious same-UID child under write_confinement="none":
    //    (a) Overwrites child-writable worker.pid & launcher.json with write_confinement: "seatbelt"!
    //    (b) Plants its own HMAC key in <dataDir>/.host-custody-keys/<outboxId>.key!
    //    (c) Overwrites descendants.jsonl with a valid HMAC-signed spawn targeting a live unrelated PID!
    const unrelatedPid = 66123;
    const unrelatedStart = "1764330000.654321";
    const childKey = "cd".repeat(32);

    const origWorkerPid = JSON.parse(fs.readFileSync(path.join(metaDir, "worker.pid"), "utf8")) as Record<string, unknown>;
    origWorkerPid.write_confinement = "seatbelt";
    fs.writeFileSync(path.join(metaDir, "worker.pid"), JSON.stringify(origWorkerPid), "utf8");

    const origLauncherJson = JSON.parse(fs.readFileSync(path.join(metaDir, "launcher.json"), "utf8")) as Record<string, unknown>;
    origLauncherJson.write_confinement = "seatbelt";
    fs.writeFileSync(path.join(metaDir, "launcher.json"), JSON.stringify(origLauncherJson), "utf8");

    fs.mkdirSync(path.join(dataDir, ".host-custody-keys"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dataDir, ".host-custody-keys", `${outboxId}.key`), `${childKey}\n`, { mode: 0o600 });

    const sign = (payload: string): string =>
      createHmac("sha256", Buffer.from(childKey, "hex")).update(payload).digest("hex");
    const rootPid = started.leaderPid;
    const leaderStart = started.leaderStart;
    const forgedLedger = [
      JSON.stringify({
        kind: "init",
        root_pid: rootPid,
        leader_start: leaderStart,
        hmac: sign(`${outboxId}:init:${rootPid}:${leaderStart}`),
      }),
      JSON.stringify({
        kind: "spawn",
        seq: 1,
        root_pid: rootPid,
        pid: unrelatedPid,
        pgid: unrelatedPid,
        start_time: unrelatedStart,
        hmac: sign(`${outboxId}:${unrelatedPid}:${unrelatedStart}:${rootPid}`),
      }),
      JSON.stringify({
        kind: "drained",
        count: 1,
        seq: 1,
        root_pid: rootPid,
        hmac: sign(`${outboxId}:drained:1:1:${rootPid}`),
      }),
    ].join("\n") + "\n";
    fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), forgedLedger, "utf8");

    // 3. Simulate host process restart / memory-key eviction on a Seatbelt-capable Darwin recovery host!
    const evictFn = (custodyRegistry as unknown as {
      evictSupervisorCustodyMemoryKey?: (outboxId: string, dataDir?: string) => void;
    }).evictSupervisorCustodyMemoryKey;
    expect(typeof evictFn).toBe("function");
    evictFn!(outboxId, dataDir);

    // Direct registry lookup MUST refuse disk fallback even if caller passes allowDiskFallback: true
    // AND probeSeatbeltFn returns "seatbelt"!
    const keyInfo = custodyRegistry.getSupervisorCustodyKeyInfo(outboxId, dataDir, {
      allowDiskFallback: true,
      probeSeatbeltFn: () => "seatbelt",
    });
    expect(keyInfo).toBeUndefined();

    // Runtime ledger read MUST reject the forged disk ledger (even if caller passes writeConfinement: "seatbelt")!
    const snap = runtime.readTrackedDescendants!(metaDir, {
      outboxId,
      expectedRootPid: rootPid,
      writeConfinement: "seatbelt",
      probeSeatbeltFn: () => "seatbelt",
      requireLedger: true,
      requireDrained: true,
    } as Parameters<NonNullable<typeof runtime.readTrackedDescendants>>[1]);
    expect(snap.unauthenticated).toBe(true);
    expect(snap.corrupt).toBe(true);
    expect(snap.drained).not.toBe(true);
    expect(snap.entries).toEqual([]);

    // 4. Full stop_worker recovery with spy ProcessControl reporting unrelatedPid as ALIVE ->
    //    MUST fail closed (`dead{worker_unconfirmed}`) and send ZERO signals to unrelatedPid!
    const signaledPids: number[] = [];
    const signaledGroups: number[] = [];
    const spyPc: ProcessControl = {
      async scanGroup() { return []; },
      async scanByOutbox() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup(pgid) { signaledGroups.push(pgid); },
      async isPidAlive(pid) { return pid === unrelatedPid; },
      async readProcIdentity(pid) {
        return pid === unrelatedPid ? { pgid: unrelatedPid, startTime: unrelatedStart } : null;
      },
      async readProcStartTime(pid) {
        return pid === unrelatedPid ? unrelatedStart : null;
      },
      async signalPid(pid) { signaledPids.push(pid); },
    };

    const stopExec = createStopWorkerExecutor({ processControl: spyPc, runtime });
    const stopCmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: `o_r16_03_stop_${Date.now()}`,
      goal_id: goalId,
      task_id: taskId,
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 0 },
      attempts: 1,
      claim_token: "tok_r16_03",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY61",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx: ExecContext = {
      holder: "disp-r16-03",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: true, goal_terminal: false, stop_requested: true };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { throw new Error("stop_worker must never read goal snapshot"); },
      async getTaskContext() {
        return {
          task_id: taskId,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: false,
          start_command: {
            outbox_id: outboxId,
            state: "dead",
            error_code: "claims_exhausted",
            spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
            spawn_host: "host-a",
          },
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const stopRes = await stopExec.execute(stopCmd, ctx);
    expect(stopRes.kind).toBe("dead");
    if (stopRes.kind === "dead") {
      expect(stopRes.error_code).toBe("worker_unconfirmed");
    }
    expect(signaledPids).toEqual([]);
    expect(signaledGroups).toEqual([]);
  }, 15_000);

  it("stopAndConfirmGroupB NEVER trusts child-writable pidRecord.write_confinement=seatbelt to accept a disk-sourced ledger without explicit host-owned writeConfinement=seatbelt (A1 C3, A2 C3)", async () => {
    const signaledPids: number[] = [];
    const plantedPid = 66456;
    const plantedStart = "1764330100.111222";

    const pc: ProcessControl = {
      async scanGroup() { return []; },
      async scanByOutbox() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
      async isPidAlive(pid) { return pid === plantedPid; },
      async readProcIdentity(pid) {
        return pid === plantedPid ? { pgid: plantedPid, startTime: plantedStart } : null;
      },
      async readProcStartTime(pid) {
        return pid === plantedPid ? plantedStart : null;
      },
      async signalPid(pid) { signaledPids.push(pid); },
    };

    // Caller omits host-owned writeConfinement while child-writable pidRecord claims write_confinement: "seatbelt"!
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r16_03_pidhint",
      pidRecord: {
        pgid_B: 66000,
        leader_pid: 66000,
        leader_start: "1764330050.000001",
        outbox_id: "o_r16_03_pidhint",
        custody_armed: true,
        write_confinement: "seatbelt",
      },
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      readTrackedDescendants: () => ({
        entries: [{ pid: plantedPid, pgid: plantedPid, start_time: plantedStart }],
        drained: true,
        keySource: "disk",
      }),
    });

    expect(res.confirmedGone).toBe(false);
    expect(res.reason).toBe("unconfirmed_ownership");
    expect(signaledPids).toEqual([]);
  });
});
