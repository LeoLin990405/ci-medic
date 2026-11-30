// R31-03 (A2 step I2): clearPendingTerminalRejection became an anchored unlink that THROWS on a
// symlinked / identity-drifted marker. Both recover() call sites must catch that and fail closed to
// { kind: "retry", error: "pending_terminal_marker_unremovable: ..." } — never let the exception escape
// recover() (which would crash the advancement unit), and never fabricate a "complete".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaimedCommand, ExecContext, PriorTrace } from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import { createFsReviewMetaPort } from "../../../src/review/adapters/runtime/trusted-review-runner.js";
import { createRunReviewExecutor, type RunReviewPayload } from "../../../src/review/application/run-review-executor.js";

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

function emptyPc(): ProcessControl {
  return {
    async scanByOutbox() { return []; },
    async scanGroup() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
  };
}

function reviewCmd(outboxId: string): ClaimedCommand<RunReviewPayload> {
  return {
    outbox_id: outboxId,
    goal_id: "g_r31_03",
    task_id: "t_r31_03",
    kind: "run_review",
    payload: {
      base: "a".repeat(40),
      head: "b".repeat(40),
      mode: "step",
      plan_version: 1,
      target_task_ids: ["t_w"],
    },
    attempts: 2,
    claim_token: "tok",
    claimed_at: "2026-11-30T00:00:00.000Z",
    enqueued_event_id: "e_r31_03",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: "2026-11-30T00:00:01.000Z",
    spawn_host: "host-a",
  };
}

function reviewCtx(): ExecContext {
  return {
    holder: "disp-r31-03",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.parse("2026-11-30T00:00:02.000Z"); },
    async getGoalSnapshot() {
      return {
        goal_id: "g_r31_03",
        target: {
          kind: "local-fixture",
          origin: "fixture",
          fixture: "shop",
          scenario: "s1",
          base_commit: "a".repeat(40),
          allowed_scope: ["src/**"],
          manifest_sha256: "b".repeat(64),
        },
        acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
        limits_snapshot: { worker_timeout_ms: 600_000 },
        flags_snapshot: { "worker.real": false, "sandbox.container": false },
        sandbox_kind: "worktree",
        worker_kind: "mock",
      };
    },
    async getTaskContext() { return null; },
    artifacts: {
      async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

function prior(events: PriorTrace["events_for_outbox"]): PriorTrace {
  return {
    spawn_intent_at: "2026-11-30T00:00:01.000Z",
    spawn_host: "host-a",
    events_for_outbox: events,
  };
}

describe("R31-03 recover() cleanup drift fails closed to retry", () => {
  it("returns retry (not an escaped throw) when the committed-rejection marker is a symlink that cannot be unlinked", async () => {
    const dataDir = makeTemp("cimedic-r31-03-symlink-");
    const outboxId = "o_r31_03_symlink";
    const recoveryDir = path.join(dataDir, ".host-review-recovery");
    fs.mkdirSync(recoveryDir, { recursive: true, mode: 0o700 });
    // A real target file plus a symlinked marker leaf: safeUnlinkFileWithin refuses the symlink leaf.
    const target = path.join(dataDir, "real-marker-body.json");
    fs.writeFileSync(target, JSON.stringify({ pending_terminal: "snapshot_mismatch" }), "utf8");
    fs.symlinkSync(target, path.join(recoveryDir, `${outboxId}.json`));

    const meta = createFsReviewMetaPort({ dataDir, processControl: emptyPc() });
    const executor = createRunReviewExecutor({
      copyPreparer: { async prepareCopies() { throw new Error("must not prepare"); } },
      meta,
      verifyReviewTrust: async () => ({ ok: true }),
    });
    const res = await executor.recover(
      reviewCmd(outboxId),
      prior([{ type: "review.rejected", payload: { outcome: "checks_failed" } }]),
      reviewCtx(),
    );
    expect(res.kind, "an unremovable symlink marker must fail closed to retry, not throw out of recover()").toBe("retry");
    if (res.kind === "retry") {
      expect(res.error).toContain("pending_terminal_marker_unremovable");
    }
  }, 15_000);
});
