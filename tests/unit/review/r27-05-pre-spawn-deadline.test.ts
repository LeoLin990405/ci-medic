// R27-05: the hard deadline and ctx.signal cover Goal lookup, Task lookup, and
// trust re-check. A hung call and a call that resolves after abort both finish
// as outcome timeout, with zero copy, snapshot, intent, and spawn.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import {
  createFsReviewMetaPort,
  createReviewExecutor,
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

const GOAL_ID = "g_r27_05_deadline";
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

type Gate = "goal" | "task" | "trust";

async function run(opts: {
  readonly signal: AbortSignal;
  readonly abort: () => void;
  readonly gate: Gate;
  readonly mode: "hang" | "late";
}): Promise<{
  readonly res: Awaited<ReturnType<ReturnType<typeof createReviewExecutor>["execute"]>>;
  readonly copies: number;
  readonly spawns: number;
  readonly trustCalls: number;
  readonly taskCalls: number;
  readonly authCalls: number;
}> {
  const dataDir = makeTempDir("cimedic-r27-05-");
  let copies = 0;
  let spawns = 0;
  let trustCalls = 0;
  let taskCalls = 0;
  let authCalls = 0;
  const shared = {
    dataDir,
    useSeatbelt: false,
    processControl: makeEmptyPc(),
    authoritativeTaskStarts: async () => {
      authCalls += 1;
      return { status: "ok" as const, starts: [] as const };
    },
  };
  let releaseLate: (() => void) | null = null;
  const gated = <T>(name: Gate, value: T): Promise<T> => {
    if (opts.gate !== name) return Promise.resolve(value);
    if (opts.mode === "hang") return new Promise(() => {});
    return new Promise((resolve) => {
      releaseLate = () => resolve(value);
    });
  };
  const executor = createReviewExecutor({
    copyPreparer: {
      async prepareCopies() {
        copies += 1;
        throw new Error("copy must not run after the hard deadline");
      },
    },
    trustedCommandRunner: createTrustedReviewCommandRunner(shared),
    meta: createFsReviewMetaPort(shared),
    verifyReviewTrust: () => {
      trustCalls += 1;
      return gated("trust", { ok: true as const });
    },
  });
  const cmd: ClaimedCommand<RunReviewPayload> = {
    outbox_id: "o_r27_05_rev",
    goal_id: GOAL_ID,
    task_id: "t_r27_05_rev",
    kind: "run_review",
    payload: {
      base: { kind: "fixture", commit: BASE },
      head: BASE,
      mode: "step",
      plan_version: 1,
      target_task_ids: ["t_r27_05_worker"],
    },
    attempts: 1,
    claim_token: "tok",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY28",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
  const ctx: ExecContext = {
    holder: "disp-r27-05",
    host_id: "host-a",
    signal: opts.signal,
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { spawns += 1; return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    getGoalSnapshot: () => gated("goal", goal()),
    getTaskContext: () => {
      taskCalls += 1;
      return gated("task", {
      task_id: "t_r27_05_worker",
      role: "worker" as const,
      scope_globs: ["src/**"],
      has_worker_started: false,
      start_command: null,
    } as Awaited<ReturnType<ExecContext["getTaskContext"]>>);
    },
    artifacts: {
      async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
  const pending = executor.execute(cmd, ctx);
  if (opts.mode === "hang") {
    await new Promise((r) => setTimeout(r, 30));
    opts.abort();
  } else {
    await new Promise((r) => setTimeout(r, 20));
    opts.abort();
    await new Promise((r) => setTimeout(r, 40));
    releaseLate?.();
  }
  const res = await pending;
  return { res, copies, spawns, trustCalls, taskCalls, authCalls };
}

function expectTimeout(
  res: Awaited<ReturnType<ReturnType<typeof createReviewExecutor>["execute"]>>,
  copies: number,
  spawns: number,
  continued: number,
): void {
  expect(res.kind).toBe("complete");
  if (res.kind !== "complete") return;
  expect(res.drafts).toHaveLength(1);
  const draft = res.drafts[0];
  expect(draft?.type).toBe("review.rejected");
  const payload = draft && "payload" in draft ? draft.payload as { outcome?: string; checks?: readonly { detail?: string }[] } : {};
  expect(payload.outcome).toBe("timeout");
  expect(JSON.stringify(payload.checks ?? [])).toContain("executor hard deadline");
  expect(copies).toBe(0);
  expect(spawns).toBe(0);
  expect(continued).toBe(0);
}

describe("R27-05 hard deadline on every pre-spawn lookup", () => {
  for (const gate of ["goal", "task", "trust"] as const) {
    it(`hung ${gate} lookup aborts as timeout with zero copy and zero spawn`, async () => {
      const ac = new AbortController();
      const { res, copies, spawns, trustCalls, taskCalls, authCalls } = await run({
        signal: ac.signal,
        abort: () => ac.abort(),
        gate,
        mode: "hang",
      });
      const continued = gate === "goal" ? trustCalls : gate === "trust" ? taskCalls : authCalls;
      expectTimeout(res, copies, spawns, continued);
    }, 5_000);

    it(`late ${gate} lookup after abort is timeout with zero copy and zero spawn`, async () => {
      const ac = new AbortController();
      const { res, copies, spawns, trustCalls, taskCalls, authCalls } = await run({
        signal: ac.signal,
        abort: () => ac.abort(),
        gate,
        mode: "late",
      });
      const continued = gate === "goal" ? trustCalls : gate === "trust" ? taskCalls : authCalls;
      expectTimeout(res, copies, spawns, continued);
    }, 5_000);
  }
});
