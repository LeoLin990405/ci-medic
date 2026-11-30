// R17-01 (Auditor 1 C1 / R45b, C6-STOP-01b, D-3, D-10):
// Under write_confinement="none", the Worker runs with the same UID as the host (0700/0600 cannot stop an
// unconfined same-UID Worker from rewriting .host-run-state JSON + .host-custody-keys + descendants.jsonl).
// Cross-process macOS recovery lacking the launching host's in-memory key (and lacking an unforgeable kernel
// boundary) MUST treat .host-run-state + disk custody keys as untrusted -> emit ZERO signals from ledger
// entries, keep any unrelated live sentinel ALIVE, and fail closed (`unconfirmed`, retaining capacity)!
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as custodyRegistry from "../../../src/execution/adapters/process/custody-key-registry.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import {
  createFsExecutionRuntime,
  createProcessControl,
  createStopWorkerExecutor,
  type ClaimedCommand,
  type ExecContext,
  type StopWorkerPayload,
} from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const sentinelsToClean: ChildProcess[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isPidAliveKernel(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

afterEach(async () => {
  for (const child of sentinelsToClean.splice(0)) {
    try {
      if (child.pid) process.kill(child.pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R17-01: Never trust same-UID disk custody keys across processes when write_confinement=none", () => {
  it("cross-process recovery where BOTH .host-run-state JSON AND disk custody key + ledger are tampered to target a real live unrelated sentinel emits 0 signals, keeps sentinel alive, and stays unconfirmed (A1 C1)", async () => {
    const root = makeTempDir("cimedic-r17-01-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r17_01";
    const taskId = "t_r17_01";
    const outboxId = `o_r17_01_${Date.now()}_${process.pid}`;
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // 1. Spawn a real live unrelated sentinel process (NO CIMEDIC_OUTBOX_ID env!)
    const sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
      detached: true,
      stdio: "ignore",
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    });
    sentinelsToClean.push(sentinel);
    const sentinelPid = sentinel.pid!;
    expect(sentinelPid).toBeGreaterThan(1);

    const realPc = createProcessControl();
    const sentinelStart = await realPc.readProcStartTime!(sentinelPid);
    expect(typeof sentinelStart).toBe("string");
    expect(sentinelStart).not.toBeNull();
    expect(isPidAliveKernel(sentinelPid)).toBe(true);

    // 2. Run a real worker under write_confinement="none"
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

    // 3. Malicious same-UID Worker tampers with ALL disk files (same UID -> 0700/0600 does NOT prevent this!):
    //    (a) Rewrites .host-run-state/<outboxId>.json to claim write_confinement="seatbelt", key_source="disk", trust_disk_ledger=true!
    //    (b) Writes its own forged custody key to .host-custody-keys/<outboxId>.key!
    //    (c) Writes an HMAC-signed descendants.jsonl pointing directly at the live unrelated sentinel (real pid + real start_time)!
    const hostStatePath = path.join(dataDir, ".host-run-state", `${outboxId}.json`);
    const origHostState = JSON.parse(fs.readFileSync(hostStatePath, "utf8")) as Record<string, unknown>;
    origHostState["write_confinement"] = "seatbelt";
    origHostState["key_source"] = "disk";
    origHostState["trust_disk_ledger"] = true;
    fs.writeFileSync(hostStatePath, `${JSON.stringify(origHostState)}\n`, { mode: 0o600 });

    const attackerKey = "ef".repeat(32);
    const keyDir = path.join(dataDir, ".host-custody-keys");
    fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(keyDir, `${outboxId}.key`), `${attackerKey}\n`, { mode: 0o600 });

    const sign = (payload: string): string =>
      createHmac("sha256", Buffer.from(attackerKey, "hex")).update(payload).digest("hex");
    const rootPid = started.leaderPid;
    const leaderStart = started.leaderStart;
    const forgedLedger =
      [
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
          pid: sentinelPid,
          pgid: sentinelPid,
          start_time: sentinelStart!,
          hmac: sign(`${outboxId}:${sentinelPid}:${sentinelStart!}:${rootPid}`),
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

    // 4. Evict in-memory key to simulate cross-process recovery on a Seatbelt-capable Darwin host!
    custodyRegistry.evictSupervisorCustodyMemoryKey(outboxId, dataDir);

    // Registry MUST refuse disk fallback even when .host-run-state JSON claims seatbelt AND probeSeatbeltFn returns "seatbelt"!
    const keyInfo = custodyRegistry.getSupervisorCustodyKeyInfo(outboxId, dataDir, {
      allowDiskFallback: true,
      probeSeatbeltFn: () => "seatbelt",
    });
    expect(keyInfo).toBeUndefined();

    // Runtime ledger read MUST fail closed (unauthenticated, 0 entries, NOT drained) even with Seatbelt probe succeeding!
    const snap = runtime.readTrackedDescendants!(metaDir, {
      outboxId,
      expectedRootPid: rootPid,
      writeConfinement: "seatbelt",
      probeSeatbeltFn: () => "seatbelt",
      requireLedger: true,
      requireDrained: true,
    });
    expect(snap.unauthenticated).toBe(true);
    expect(snap.corrupt).toBe(true);
    expect(snap.drained).not.toBe(true);
    expect(snap.entries).toEqual([]);

    // 5. Direct stopAndConfirmGroupB check: even if a caller passes writeConfinement="seatbelt" with a disk-sourced ledger,
    //    without unforgeable kernel custody verification it MUST emit 0 signals and keep sentinel alive!
    const directSignals: number[] = [];
    const spyPc: ProcessControl = {
      scanGroup: (pgid, oid, opts) => realPc.scanGroup(pgid, oid, opts),
      scanByOutbox: (oid, opts) => realPc.scanByOutbox(oid, opts),
      readGroupStats: (pgid) => realPc.readGroupStats(pgid),
      isGroupEmpty: (pgid) => realPc.isGroupEmpty(pgid),
      signalGroup: async (pgid, sig) => {
        directSignals.push(-pgid);
        await realPc.signalGroup(pgid, sig);
      },
      isPidAlive: (pid) => realPc.isPidAlive!(pid),
      readProcIdentity: (pid, opts) => realPc.readProcIdentity!(pid, opts),
      readProcStartTime: (pid, opts) => realPc.readProcStartTime!(pid, opts),
      signalPid: async (pid, sig) => {
        directSignals.push(pid);
        await realPc.signalPid!(pid, sig);
      },
    };

    const directStop = await stopAndConfirmGroupB({
      processControl: spyPc,
      outboxId,
      pidRecord: null,
      launcherRecord: null,
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      writeConfinement: "seatbelt",
      readTrackedDescendants: () => ({
        entries: [{ pid: sentinelPid, pgid: sentinelPid, start_time: sentinelStart! }],
        drained: true,
        keySource: "disk",
      }),
    });
    expect(directStop.confirmedGone).toBe(false);
    expect(directStop.reason).toBe("unconfirmed_ownership");
    expect(directSignals).toEqual([]);
    expect(isPidAliveKernel(sentinelPid)).toBe(true);

    // 6. Full standalone stop_worker takeover -> MUST emit 0 signals to sentinel, keep sentinel alive, return dead{worker_unconfirmed}!
    const stopExec = createStopWorkerExecutor({ processControl: spyPc, runtime });
    const stopCmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: `o_r17_01_stop_${Date.now()}`,
      goal_id: goalId,
      task_id: taskId,
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 0 },
      attempts: 1,
      claim_token: "tok_r17_01",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY81",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx: ExecContext = {
      holder: "disp-r17-01",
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
    expect(directSignals).toEqual([]);
    expect(isPidAliveKernel(sentinelPid)).toBe(true);
  }, 15_000);
});
