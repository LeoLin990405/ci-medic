// R30-05 (A1 #4/#6 / A2 #5/#6): recovery-marker deletion must be anchored to a verified parent dirfd
// (a symlinked ancestor must never redirect unlink outside dataDir), and exit-audit reconciliation
// must fail closed on a missing/corrupt host record, bind the exit row to the exact run identity
// (task / pgid / leader_pid / leader_start / phase), require complete structured exit fields, and never
// let a single base process-exit row wipe a domain missing marker while head (or start) audit is absent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendLifecycleEvent } from "../../../src/execution/adapters/lifecycle/recorder.js";
import {
  clearExitAuditPending,
  clearLifecycleAuditMissing,
  markExitAuditPending,
  markLifecycleAuditMissing,
  readLifecycleAuditMissing,
  reconcileExitAuditPendingFromDurableLifecycle,
  writeHostRunState,
} from "../../../src/execution/adapters/process/host-run-state.js";
import { createFsReviewMetaPort } from "../../../src/review/adapters/runtime/trusted-review-runner.js";
import type { HostRunStateRecord } from "../../../src/execution/ports/runtime.js";

const START = "1764200000.000701";
const tmpDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function hostRecord(dataDir: string, outboxId: string, goalId: string, taskId: string, overrides: Partial<HostRunStateRecord> = {}): void {
  writeHostRunState(dataDir, {
    v: 1,
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: taskId,
    role: "review",
    meta_dir: path.join(dataDir, "reviews", taskId, ".cimedic", outboxId),
    write_confinement: "none",
    key_source: "memory",
    trust_disk_ledger: false,
    custody_required: true,
    released: true,
    pgid_B: 42000,
    leader_pid: 42000,
    leader_start: START,
    ...overrides,
  });
}

type Row = Record<string, unknown>;

function exitRow(goalId: string, taskId: string, outboxId: string, overrides: Row = {}): void {
  appendLifecycleEvent(dataDirOf(goalId), {
    kind: "exit",
    role: "review",
    goal_id: goalId,
    task_id: taskId,
    outbox_id: outboxId,
    pgid: 42000,
    leader_pid: 42000,
    leader_start: START,
    phase: "base",
    exit_code: 0,
    signal: null,
    source: "process",
    monotonic_ms: 1000,
    wall_ts: "2026-11-30T00:00:01.000Z",
    ...overrides,
  } as never);
}

function startRow(goalId: string, taskId: string, outboxId: string, phase = "base"): void {
  appendLifecycleEvent(dataDirOf(goalId), {
    kind: "start",
    role: "review",
    goal_id: goalId,
    task_id: taskId,
    outbox_id: outboxId,
    pgid: 42000,
    phase,
    source: "process",
    monotonic_ms: 500,
    wall_ts: "2026-11-30T00:00:00.500Z",
  } as never);
}

// Each test binds its own dataDir via this module-level holder set at test start.
let CURRENT_DATA_DIR = "";
function dataDirOf(_goalId: string): string {
  return CURRENT_DATA_DIR;
}

describe("R30-05 anchored marker deletion", () => {
  it("clearExitAuditPending never unlinks a file outside dataDir through a symlinked ancestor", () => {
    const root = makeTemp("cimedic-r30-05-anchor-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const outboxId = "o_r30_05_anchor";
    markExitAuditPending(dataDir, outboxId);
    const external = path.join(root, "external");
    fs.mkdirSync(external, { recursive: true });
    const externalFile = path.join(external, `${outboxId}.json`);
    fs.writeFileSync(externalFile, "EXTERNAL-KEEP");
    // Replace the marker subdirectory with a symlink to the external directory.
    const markerDir = path.join(dataDir, ".host-exit-audit-pending");
    fs.rmSync(markerDir, { recursive: true, force: true });
    fs.symlinkSync(external, markerDir);

    expect(() => clearExitAuditPending(dataDir, outboxId)).toThrow();
    expect(fs.existsSync(externalFile), "external file must survive a symlinked ancestor").toBe(true);
    expect(fs.readFileSync(externalFile, "utf8")).toBe("EXTERNAL-KEEP");
  }, 15_000);

  it("clearLifecycleAuditMissing never unlinks outside dataDir through a symlinked ancestor", () => {
    const root = makeTemp("cimedic-r30-05-anchor2-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const outboxId = "o_r30_05_anchor2";
    markLifecycleAuditMissing(dataDir, outboxId);
    const external = path.join(root, "external");
    fs.mkdirSync(external, { recursive: true });
    const externalFile = path.join(external, `${outboxId}.json`);
    fs.writeFileSync(externalFile, "EXTERNAL-KEEP");
    const markerDir = path.join(dataDir, ".host-lifecycle-audit-missing");
    fs.rmSync(markerDir, { recursive: true, force: true });
    fs.symlinkSync(external, markerDir);

    expect(() => clearLifecycleAuditMissing(dataDir, outboxId)).toThrow();
    expect(fs.existsSync(externalFile)).toBe(true);
  }, 15_000);

  it("clearPendingTerminalRejection never unlinks outside dataDir through a symlinked ancestor", () => {
    const root = makeTemp("cimedic-r30-05-anchor3-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const outboxId = "o_r30_05_anchor3";
    const markerDir = path.join(dataDir, ".host-review-recovery");
    fs.mkdirSync(markerDir, { recursive: true });
    fs.writeFileSync(path.join(markerDir, `${outboxId}.json`), JSON.stringify({ pending_terminal: "snapshot_mismatch" }));
    const external = path.join(root, "external");
    fs.mkdirSync(external, { recursive: true });
    const externalFile = path.join(external, `${outboxId}.json`);
    fs.writeFileSync(externalFile, "EXTERNAL-KEEP");
    fs.rmSync(markerDir, { recursive: true, force: true });
    fs.symlinkSync(external, markerDir);

    const port = createFsReviewMetaPort({ dataDir });
    expect(() => port.clearPendingTerminalRejection?.(outboxId)).toThrow();
    expect(fs.existsSync(externalFile)).toBe(true);
  }, 15_000);
});

describe("R30-05 strict run-bound exit reconciliation", () => {
  it("fails closed when the host run record is missing", () => {
    const root = makeTemp("cimedic-r30-05-nohost-");
    CURRENT_DATA_DIR = path.join(root, "data");
    fs.mkdirSync(CURRENT_DATA_DIR, { recursive: true });
    const goalId = "g_r30_05_nohost";
    const taskId = "t_r30_05";
    const outboxId = "o_r30_05_nohost";
    startRow(goalId, taskId, outboxId);
    exitRow(goalId, taskId, outboxId);
    markExitAuditPending(CURRENT_DATA_DIR, outboxId);
    markLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId);
    // No host-run-state record exists.
    const cleared = reconcileExitAuditPendingFromDurableLifecycle(CURRENT_DATA_DIR, goalId, outboxId);
    expect(cleared, "missing host record must fail closed").toBe(false);
    expect(readLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId)).toBe(true);
  }, 15_000);

  it("rejects an exit row whose leader_pid conflicts with the host record", () => {
    const root = makeTemp("cimedic-r30-05-leader-");
    CURRENT_DATA_DIR = path.join(root, "data");
    fs.mkdirSync(CURRENT_DATA_DIR, { recursive: true });
    const goalId = "g_r30_05_leader";
    const taskId = "t_r30_05";
    const outboxId = "o_r30_05_leader";
    hostRecord(CURRENT_DATA_DIR, outboxId, goalId, taskId);
    startRow(goalId, taskId, outboxId);
    exitRow(goalId, taskId, outboxId, { leader_pid: 99999 });
    markExitAuditPending(CURRENT_DATA_DIR, outboxId);
    markLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId);
    const cleared = reconcileExitAuditPendingFromDurableLifecycle(CURRENT_DATA_DIR, goalId, outboxId);
    expect(cleared, "leader_pid conflict must fail closed").toBe(false);
    expect(readLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId)).toBe(true);
  }, 15_000);

  it("rejects a non-numeric exit code and an invalid timestamp", () => {
    const root = makeTemp("cimedic-r30-05-weak-");
    CURRENT_DATA_DIR = path.join(root, "data");
    fs.mkdirSync(CURRENT_DATA_DIR, { recursive: true });
    const goalId = "g_r30_05_weak";
    const taskId = "t_r30_05";
    const outboxId = "o_r30_05_weak";
    hostRecord(CURRENT_DATA_DIR, outboxId, goalId, taskId);
    startRow(goalId, taskId, outboxId);
    exitRow(goalId, taskId, outboxId, { exit_code: "0", wall_ts: "not-a-timestamp" });
    markExitAuditPending(CURRENT_DATA_DIR, outboxId);
    markLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId);
    const cleared = reconcileExitAuditPendingFromDurableLifecycle(CURRENT_DATA_DIR, goalId, outboxId);
    expect(cleared, "weak exit/ts fields must fail closed").toBe(false);
    expect(readLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId)).toBe(true);
  }, 15_000);

  it("a base exit row does not wipe the domain missing marker while head audit is incomplete", () => {
    const root = makeTemp("cimedic-r30-05-phase-");
    CURRENT_DATA_DIR = path.join(root, "data");
    fs.mkdirSync(CURRENT_DATA_DIR, { recursive: true });
    const goalId = "g_r30_05_phase";
    const taskId = "t_r30_05";
    const outboxId = "o_r30_05_phase";
    const headOutboxId = `${outboxId}__head`;
    hostRecord(CURRENT_DATA_DIR, outboxId, goalId, taskId);
    hostRecord(CURRENT_DATA_DIR, headOutboxId, goalId, taskId);
    startRow(goalId, taskId, outboxId, "base");
    exitRow(goalId, taskId, outboxId, { phase: "base" });
    // Head has a start row but NO exit row: head audit is incomplete.
    startRow(goalId, taskId, headOutboxId, "head");
    markLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId);
    const cleared = reconcileExitAuditPendingFromDurableLifecycle(CURRENT_DATA_DIR, goalId, outboxId);
    expect(readLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId), "head-incomplete domain marker must persist").toBe(true);
    expect(cleared).toBe(false);
  }, 15_000);

  it("does not clear the missing marker when the start audit row is absent", () => {
    const root = makeTemp("cimedic-r30-05-nostart-");
    CURRENT_DATA_DIR = path.join(root, "data");
    fs.mkdirSync(CURRENT_DATA_DIR, { recursive: true });
    const goalId = "g_r30_05_nostart";
    const taskId = "t_r30_05";
    const outboxId = "o_r30_05_nostart";
    hostRecord(CURRENT_DATA_DIR, outboxId, goalId, taskId);
    // Complete exit row but NO start row: another lifecycle audit write failed.
    exitRow(goalId, taskId, outboxId);
    markExitAuditPending(CURRENT_DATA_DIR, outboxId);
    markLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId);
    reconcileExitAuditPendingFromDurableLifecycle(CURRENT_DATA_DIR, goalId, outboxId);
    expect(readLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId), "missing start audit must keep the missing marker").toBe(true);
  }, 15_000);

  it("clears the missing marker with complete run-bound start and exit rows", () => {
    const root = makeTemp("cimedic-r30-05-ok-");
    CURRENT_DATA_DIR = path.join(root, "data");
    fs.mkdirSync(CURRENT_DATA_DIR, { recursive: true });
    const goalId = "g_r30_05_ok";
    const taskId = "t_r30_05";
    const outboxId = "o_r30_05_ok";
    hostRecord(CURRENT_DATA_DIR, outboxId, goalId, taskId);
    startRow(goalId, taskId, outboxId);
    exitRow(goalId, taskId, outboxId);
    markExitAuditPending(CURRENT_DATA_DIR, outboxId);
    markLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId);
    const cleared = reconcileExitAuditPendingFromDurableLifecycle(CURRENT_DATA_DIR, goalId, outboxId);
    expect(cleared).toBe(true);
    expect(readLifecycleAuditMissing(CURRENT_DATA_DIR, outboxId)).toBe(false);
  }, 15_000);
});
