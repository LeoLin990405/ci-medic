// R27-04: production Goal review factories ignore requireAuthoritativeTaskStarts: false.
// A caller cannot skip the authoritative read and continue while sibling tasks exist.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import {
  createFsReviewMetaPort,
  createReviewExecutor,
  createReviewExecutors,
  createTrustedReviewCommandRunner,
  type RunReviewPayload,
} from "../../../src/review/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeEmptyPc(): ProcessControl {
  return {
    async scanGroup() { return []; },
    async scanByOutbox() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
  };
}

const GOAL_ID = "g_r27_04_starts";
const TASK_ID = "t_r27_04_worker";
const BASE = "a".repeat(40);

function goal(): GoalSnapshot {
  return {
    goal_id: GOAL_ID,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "s1",
      base_commit: BASE,
      allowed_scope: ["src/**"],
      manifest_sha256: "b".repeat(64),
    },
    acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4_194_300 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

async function runEntry(
  which: "executors" | "executor",
): Promise<{ readonly kind: string; readonly copies: number; readonly snapshots: number; readonly spawns: number }> {
  const dataDir = makeTempDir("cimedic-r27-04-");
  let copies = 0;
  let snapshots = 0;
  let spawns = 0;
  const copyPreparer = {
    async prepareCopies() {
      copies += 1;
      return {
        baseDir: dataDir,
        headDir: dataDir,
        changedPaths: ["src/index.ts"],
        diffSecrets: [],
        headTreeFiles: [],
        testFilesReplacedFromBase: true,
        async dispose() {},
      };
    },
  };
  const shared = {
    dataDir,
    useSeatbelt: false,
    processControl: makeEmptyPc(),
    hasActiveGoalProcess: async () => false,
    requireAuthoritativeTaskStarts: false as const,
    onSnapshotReady: () => { snapshots += 1; },
    copyPreparer,
    verifyReviewTrust: async () => ({ ok: true as const }),
  };
  const executor = which === "executors"
    ? createReviewExecutors(shared).run_review
    : createReviewExecutor({
        copyPreparer,
        trustedCommandRunner: createTrustedReviewCommandRunner(shared),
        meta: createFsReviewMetaPort(shared),
        verifyReviewTrust: async () => ({ ok: true }),
      });
  const cmd: ClaimedCommand<RunReviewPayload> = {
    outbox_id: "o_r27_04_rev",
    goal_id: GOAL_ID,
    task_id: "t_r27_04_rev",
    kind: "run_review",
    payload: {
      base: { kind: "fixture", commit: BASE },
      head: BASE,
      mode: "step",
      plan_version: 1,
      target_task_ids: [TASK_ID],
    },
    attempts: 1,
    claim_token: "tok",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY27",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
  const ctx: ExecContext = {
    holder: "disp-r27-04",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { spawns += 1; return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() { return goal(); },
    async getTaskContext(tid: string) {
      if (tid !== TASK_ID) return null;
      return {
        task_id: TASK_ID,
        role: "worker",
        scope_globs: ["src/**"],
        has_worker_started: false,
        start_command: null,
      } as Awaited<ReturnType<ExecContext["getTaskContext"]>>;
    },
    artifacts: {
      async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
  const res = await executor.execute(cmd, ctx);
  return { kind: res.kind, copies, snapshots, spawns };
}

describe("R27-04 production review entries cannot disable authoritative starts", () => {
  for (const which of ["executors", "executor"] as const) {
    it(`${which}: requireAuthoritativeTaskStarts false still retries with zero copy, snapshot, and spawn`, async () => {
      const res = await runEntry(which);
      expect(res.kind).toBe("retry");
      expect(res.copies).toBe(0);
      expect(res.snapshots).toBe(0);
      expect(res.spawns).toBe(0);
    });
  }
});
