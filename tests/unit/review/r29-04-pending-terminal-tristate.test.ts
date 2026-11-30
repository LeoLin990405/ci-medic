// R29-04: a corrupt pending_terminal marker is retry, never a fabricated snapshot_mismatch.
// recover deletes the marker only after the matching rejection is already committed.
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

function markerPath(dataDir: string, outboxId: string): string {
  return path.join(dataDir, ".host-review-recovery", `${outboxId}.json`);
}

function writeMarker(dataDir: string, outboxId: string, body: string): void {
  const file = markerPath(dataDir, outboxId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, body, { mode: 0o600 });
}

function reviewCmd(outboxId: string): ClaimedCommand<RunReviewPayload> {
  return {
    outbox_id: outboxId,
    goal_id: "g_r29_04",
    task_id: "t_r29_04",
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
    enqueued_event_id: "e_r29_04",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: "2026-11-30T00:00:01.000Z",
    spawn_host: "host-a",
  };
}

function reviewCtx(): ExecContext {
  return {
    holder: "disp-r29-04",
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
        goal_id: "g_r29_04",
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

describe("R29-04 pending terminal tri-state and anchored deletion", () => {
  it("returns retry for a corrupt marker and does not emit snapshot_mismatch", async () => {
    const dataDir = makeTemp("cimedic-r29-04-corrupt-");
    const outboxId = "o_r29_04_corrupt";
    writeMarker(dataDir, outboxId, "{not json");
    const meta = createFsReviewMetaPort({ dataDir, processControl: emptyPc() });
    const executor = createRunReviewExecutor({
      copyPreparer: { async prepareCopies() { throw new Error("must not prepare"); } },
      meta,
      verifyReviewTrust: async () => ({ ok: true }),
    });
    const res = await executor.recover(reviewCmd(outboxId), prior([]), reviewCtx());
    expect(res.kind).toBe("retry");
    if (res.kind === "complete") {
      const draft = res.drafts.find((d) => d.type === "review.rejected");
      expect(draft, "corrupt marker must not become a terminal rejection").toBeUndefined();
    }
    expect(fs.existsSync(markerPath(dataDir, outboxId)), "corrupt marker must stay until it can be read").toBe(true);
  }, 15_000);

  it("returns retry for an unreadable marker", async () => {
    const dataDir = makeTemp("cimedic-r29-04-unreadable-");
    const outboxId = "o_r29_04_unreadable";
    const file = markerPath(dataDir, outboxId);
    fs.mkdirSync(file, { recursive: true, mode: 0o700 });
    const meta = createFsReviewMetaPort({ dataDir, processControl: emptyPc() });
    const executor = createRunReviewExecutor({
      copyPreparer: { async prepareCopies() { throw new Error("must not prepare"); } },
      meta,
      verifyReviewTrust: async () => ({ ok: true }),
    });
    const res = await executor.recover(reviewCmd(outboxId), prior([]), reviewCtx());
    expect(res.kind).toBe("retry");
  }, 15_000);

  it("re-emits the rejection while the marker is uncommitted, then deletes it once the rejection is committed", async () => {
    const dataDir = makeTemp("cimedic-r29-04-reclaim-");
    const outboxId = "o_r29_04_reclaim";
    writeMarker(
      dataDir,
      outboxId,
      `${JSON.stringify({ v: 1, outbox_id: outboxId, pending_terminal: "snapshot_mismatch" })}\n`,
    );
    const meta = createFsReviewMetaPort({ dataDir, processControl: emptyPc() });
    const executor = createRunReviewExecutor({
      copyPreparer: { async prepareCopies() { throw new Error("must not prepare"); } },
      meta,
      verifyReviewTrust: async () => ({ ok: true }),
    });
    const cmd = reviewCmd(outboxId);
    const first = await executor.recover(cmd, prior([]), reviewCtx());
    expect(first.kind).toBe("complete");
    if (first.kind === "complete") {
      expect(first.drafts.some((d) => d.type === "review.rejected")).toBe(true);
    }
    expect(fs.existsSync(markerPath(dataDir, outboxId)), "marker must survive a failed completeCommand").toBe(true);

    const second = await executor.recover(
      cmd,
      prior([{ type: "review.rejected", payload: { outcome: "checks_failed" } }]),
      reviewCtx(),
    );
    expect(second.kind).toBe("complete");
    expect(fs.existsSync(markerPath(dataDir, outboxId)), "committed rejection must delete the marker").toBe(false);
  }, 15_000);
});
