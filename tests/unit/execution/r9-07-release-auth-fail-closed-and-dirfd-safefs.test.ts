// R9-07 (A1 #6, A2 #7, A1 Imp #1 / C6-REV-08a[f,g], INV-RR-4, C6-TR-03b/08/12, C6-SBX-02, R45b):
// 1. Unreadable (chmod 0o000), symlinked, or corrupt `release_authorized` AND corrupt/symlinked lifecycle
//    logs MUST fail closed in run_review.recover() as { kind: "retry" } with ZERO new beginSpawn/release.
// 2. readBoundedRegularFileWithin (and PID/lifecycle readers built on it) MUST anchor parent directories
//    with O_DIRECTORY|O_NOFOLLOW dirfds and verify ancestor + leaf (dev, ino) AFTER openSync BEFORE reading
//    any bytes — catching both persistent parent-dir swaps and fleeting ABA parent-dir swaps right before openSync!
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readBoundedRegularFileWithin,
} from "../../../src/execution/adapters/fs/safe-fs.js";
import { readLifecycleStateFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import type {
  ClaimedCommand,
  ExecContext,
  GoalSnapshot,
  PriorTrace,
} from "../../../src/execution/index.js";
import {
  createFsReviewMetaPort,
  createReviewExecutor,
  type ReviewCopyPreparer,
  type RunReviewPayload,
} from "../../../src/review/index.js";

const tmpDirs: string[] = [];
const chmodRestore: Array<{ readonly target: string; readonly mode: number }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const item of chmodRestore.splice(0)) {
    try {
      fs.chmodSync(item.target, item.mode);
    } catch {
      // ignore
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function makeDummyGoal(goalId: string): GoalSnapshot {
  return {
    goal_id: goalId,
    status: "running",
    sandbox_kind: "worktree",
    worker_kind: "mock",
    target: {
      origin: "fixture",
      fixture: "shop",
      scenario: "bug1",
      base_commit: "a".repeat(40),
      manifest_sha256: "b".repeat(64),
      allowed_scope: ["src/**"],
    },
    acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    limits_snapshot: { worker_timeout_ms: 30_000, guard_output_bytes_max: 4 * 1024 * 1024 },
  };
}

function makeReviewCmd(goalId: string, taskId: string, outboxId: string): ClaimedCommand<RunReviewPayload> {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: taskId,
    kind: "run_review",
    attempts: 2,
    claim_token: "tok_r9_07",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_01J00000000000000000R907",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: "2026-11-28T00:00:01.000Z",
    spawn_host: "host-a",
    payload: {
      task_id: taskId,
      base: { kind: "fixture", commit: "a".repeat(40) },
      head: "d".repeat(40),
      mode: "step",
      plan_version: 1,
      target_task_ids: ["t_01J00000000000000000WORK"],
      scope_globs: ["src/**"],
    },
  };
}

describe("R9-07: fail-closed release_authorized recovery and dirfd-anchored safe-fs parent-swap defense", () => {
  it("refuses to rerun in run_review.recover() when release_authorized is unreadable (chmod 0o000), symlinked, corrupt, or lifecycle log is corrupt (A1 #6)", async () => {
    const dataDir = makeTempDir("cimedic-r9-07-auth-");
    const outsideDir = makeTempDir("cimedic-r9-07-out-");
    const goalId = "g_01J00000000000000000R907";
    const taskId = "t_01J00000000000000000R907";
    const meta = createFsReviewMetaPort({
      dataDir,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });

    let prepareCalls = 0;
    let beginSpawnCalls = 0;
    const copyPreparer: ReviewCopyPreparer = {
      async prepareCopies() {
        prepareCalls += 1;
        return {
          baseDir: path.join(dataDir, "base"),
          headDir: path.join(dataDir, "head"),
          changedPaths: ["src/a.ts"],
          diffSecrets: [],
          headTreeFiles: [],
          testFilesReplacedFromBase: true,
          async dispose() {},
        };
      },
    };

    const executor = createReviewExecutor({
      copyPreparer,
      meta,
      verifyReviewTrust: async () => ({ ok: true }),
    });

    const ctx: ExecContext = {
      holder: "disp-r9-07",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() {
        beginSpawnCalls += 1;
        return { ok: true };
      },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return makeDummyGoal(goalId); },
      async getTaskContext(tid) {
        return {
          task_id: tid,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: true,
          start_command: null,
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "0".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [],
    };

    // Case 1: release_authorized exists with chmod 0o000 (unreadable EACCES) -> MUST retry, 0 rerun!
    const outboxUnreadable = "o_01J00000000000000000R97A";
    const metaUnreadable = meta.metaDirForReview(taskId, outboxUnreadable);
    fs.mkdirSync(metaUnreadable, { recursive: true });
    const authFile = path.join(metaUnreadable, "release_authorized");
    fs.writeFileSync(authFile, JSON.stringify({ run: "base", authorized_at: "2026-11-28T00:00:02.000Z" }), "utf8");
    fs.chmodSync(authFile, 0o000);
    chmodRestore.push({ target: authFile, mode: 0o600 });

    const resUnreadable = await executor.recover(makeReviewCmd(goalId, taskId, outboxUnreadable), prior, ctx);
    expect(resUnreadable.kind).toBe("retry");
    expect(prepareCalls).toBe(0);
    expect(beginSpawnCalls).toBe(0);

    // Case 2: release_authorized is a symlink -> MUST retry, 0 rerun!
    const outboxSymlink = "o_01J00000000000000000R97B";
    const metaSymlink = meta.metaDirForReview(taskId, outboxSymlink);
    fs.mkdirSync(metaSymlink, { recursive: true });
    const outsideAuth = path.join(outsideDir, "release_authorized");
    fs.writeFileSync(outsideAuth, JSON.stringify({ run: "base", authorized_at: "2026-11-28T00:00:02.000Z" }), "utf8");
    fs.symlinkSync(outsideAuth, path.join(metaSymlink, "release_authorized"));

    const resSymlink = await executor.recover(makeReviewCmd(goalId, taskId, outboxSymlink), prior, ctx);
    expect(resSymlink.kind).toBe("retry");
    expect(prepareCalls).toBe(0);
    expect(beginSpawnCalls).toBe(0);

    // Case 3: release_authorized contains corrupt JSON -> MUST retry, 0 rerun!
    const outboxCorrupt = "o_01J00000000000000000R97C";
    const metaCorrupt = meta.metaDirForReview(taskId, outboxCorrupt);
    fs.mkdirSync(metaCorrupt, { recursive: true });
    fs.writeFileSync(path.join(metaCorrupt, "release_authorized"), "{not-valid-json", "utf8");

    const resCorrupt = await executor.recover(makeReviewCmd(goalId, taskId, outboxCorrupt), prior, ctx);
    expect(resCorrupt.kind).toBe("retry");
    expect(prepareCalls).toBe(0);
    expect(beginSpawnCalls).toBe(0);

    // Case 4: release_authorized is genuinely missing (ENOENT) BUT lifecycle log is corrupt JSON -> MUST retry, 0 rerun!
    const outboxCorruptLc = "o_01J00000000000000000R97D";
    const lcDir = path.join(dataDir, "lifecycle");
    fs.mkdirSync(lcDir, { recursive: true });
    fs.writeFileSync(path.join(lcDir, `${goalId}.jsonl`), "{corrupt-lifecycle-row\n", "utf8");

    const resCorruptLc = await executor.recover(makeReviewCmd(goalId, taskId, outboxCorruptLc), prior, ctx);
    expect(resCorruptLc.kind).toBe("retry");
    expect(prepareCalls).toBe(0);
    expect(beginSpawnCalls).toBe(0);
  });

  it("detects persistent AND fleeting ABA parent-directory swaps right before leaf openSync in safe-fs, PID hint reads, and lifecycle reads (A2 #7, A1 Imp #1)", () => {
    // Part A: Persistent parent-dir swap right before leaf openSync on worker.pid
    {
      const dataDir = makeTempDir("cimedic-r9-07-swap1-");
      const outsideDir = makeTempDir("cimedic-r9-07-ext1-");
      const metaDir = path.join(dataDir, "workspaces", "t_swap", ".cimedic", "o_swap");
      fs.mkdirSync(metaDir, { recursive: true });
      const realPidFile = path.join(metaDir, "worker.pid");
      fs.writeFileSync(
        realPidFile,
        JSON.stringify({ pgid_B: 11111, leader_pid: 11111, leader_start: "1.0", outbox_id: "o_swap" }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(outsideDir, "worker.pid"),
        JSON.stringify({ pgid_B: 99999, leader_pid: 99999, leader_start: "9.0", outbox_id: "o_swap" }),
        "utf8",
      );

      const origOpenSync = fs.openSync;
      let swapped = false;
      vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        const p = String(args[0]);
        if (!swapped && p.endsWith(`${path.sep}worker.pid`)) {
          swapped = true;
          // Race window: swap parent directory to external symlink RIGHT BEFORE leaf openSync!
          fs.renameSync(metaDir, `${metaDir}.bak`);
          fs.symlinkSync(outsideDir, metaDir);
        }
        return origOpenSync(...args);
      });

      const rawRes = readBoundedRegularFileWithin(dataDir, realPidFile, 16 * 1024);
      expect(swapped).toBe(true);
      expect(rawRes.ok).toBe(false);
      if (!rawRes.ok) {
        expect(rawRes.code).toBe("ESCAPE_OR_SYMLINK");
      }

      // Restore directory and verify runtime.readWorkerPidState also fails closed (corrupt) on swap
      vi.restoreAllMocks();
      fs.unlinkSync(metaDir);
      fs.renameSync(`${metaDir}.bak`, metaDir);

      let swapped2 = false;
      vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        const p = String(args[0]);
        if (!swapped2 && p.endsWith(`${path.sep}worker.pid`)) {
          swapped2 = true;
          fs.renameSync(metaDir, `${metaDir}.bak`);
          fs.symlinkSync(outsideDir, metaDir);
        }
        return origOpenSync(...args);
      });
      const runtime = createFsExecutionRuntime(dataDir);
      const pidState = runtime.readWorkerPidState?.(metaDir);
      expect(swapped2).toBe(true);
      expect(pidState?.status).toBe("corrupt");
      vi.restoreAllMocks();
    }

    // Part B: Fleeting ABA parent-directory swap (swapped to outside BEFORE openSync, restored IMMEDIATELY AFTER openSync!)
    {
      const dataDir = makeTempDir("cimedic-r9-07-aba-");
      const outsideDir = makeTempDir("cimedic-r9-07-ext2-");
      const metaDir = path.join(dataDir, "workspaces", "t_aba", ".cimedic", "o_aba");
      fs.mkdirSync(metaDir, { recursive: true });
      const realPidFile = path.join(metaDir, "worker.pid");
      fs.writeFileSync(
        realPidFile,
        JSON.stringify({ pgid_B: 22222, leader_pid: 22222, leader_start: "2.0", outbox_id: "o_aba" }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(outsideDir, "worker.pid"),
        JSON.stringify({ pgid_B: 88888, leader_pid: 88888, leader_start: "8.0", outbox_id: "o_aba" }),
        "utf8",
      );

      const origOpenSync = fs.openSync;
      let abaTriggered = false;
      vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        const p = String(args[0]);
        if (!abaTriggered && p.endsWith(`${path.sep}worker.pid`)) {
          abaTriggered = true;
          fs.renameSync(metaDir, `${metaDir}.bak`);
          fs.symlinkSync(outsideDir, metaDir);
          try {
            return origOpenSync(...args);
          } finally {
            // Immediately swap back to real directory after openSync returns the external fd!
            fs.unlinkSync(metaDir);
            fs.renameSync(`${metaDir}.bak`, metaDir);
          }
        }
        return origOpenSync(...args);
      });

      const abaRes = readBoundedRegularFileWithin(dataDir, realPidFile, 16 * 1024);
      expect(abaTriggered).toBe(true);
      expect(abaRes.ok).toBe(false);
      if (!abaRes.ok) {
        expect(abaRes.code).toBe("ESCAPE_OR_SYMLINK");
      }
      vi.restoreAllMocks();
    }

    // Part C: Parent-dir swap right before leaf openSync on lifecycle/<goalId>.jsonl
    {
      const dataDir = makeTempDir("cimedic-r9-07-lc-");
      const outsideDir = makeTempDir("cimedic-r9-07-ext3-");
      const lcDir = path.join(dataDir, "lifecycle");
      fs.mkdirSync(lcDir, { recursive: true });
      const goalId = "g_swap_lc";
      fs.writeFileSync(path.join(lcDir, `${goalId}.jsonl`), "", "utf8");
      fs.writeFileSync(
        path.join(outsideDir, `${goalId}.jsonl`),
        `${JSON.stringify({ kind: "exit", role: "worker", goal_id: goalId, task_id: "t1", outbox_id: "o1", pgid: 123, source: "supervisor", monotonic_ms: 1, wall_ts: "2026-11-28T00:00:00Z" })}\n`,
        "utf8",
      );

      const origOpenSync = fs.openSync;
      let lcSwapped = false;
      vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        const p = String(args[0]);
        if (!lcSwapped && p.endsWith(`${path.sep}${goalId}.jsonl`)) {
          lcSwapped = true;
          fs.renameSync(lcDir, `${lcDir}.bak`);
          fs.symlinkSync(outsideDir, lcDir);
        }
        return origOpenSync(...args);
      });

      const lcState = readLifecycleStateFromDir(dataDir, goalId);
      expect(lcSwapped).toBe(true);
      expect(lcState.status).toBe("corrupt");
      vi.restoreAllMocks();
    }
  });
});
