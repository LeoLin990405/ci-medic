// R1-C5 (Auditor1 #6 / Auditor2 C10, H-18 S5/S7):
// Verifies notified (fsynced before go), narrowed start (only after exec-shim X + O_CLOEXEC EOF without E),
// exec_failed (with ZERO start on nonexistent executable, C6-TR-12b), same PID/PGID via process.execve,
// start <= notified invariant, and run_review INV-RR-4 recovery consuming notified.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";

const tmpDirs: string[] = [];
function makeTmpWorkspace(): { dataDir: string; treeDir: string; metaDir: string; tempDir: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-r1c5-")));
  tmpDirs.push(base);
  const dataDir = path.join(base, "data");
  const rootDir = path.join(dataDir, "workspaces", "t_r1c5");
  const treeDir = path.join(rootDir, "tree");
  const metaDir = path.join(rootDir, ".cimedic", "o_r1c5");
  const tempDir = path.join(rootDir, "tmp");
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { dataDir, treeDir, metaDir, tempDir };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R1-C5: H-18 S5/S7 exec-shim.js + notified/start/exec_failed + review notified recovery", () => {
  it("writes notified before go and start after confirmed process.execve with same leader PID/PGID", async () => {
    const ws = makeTmpWorkspace();
    const outChunks: Buffer[] = [];
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r1c5_ok",
      taskId: "t_r1c5",
      outboxId: "o_r1c5_ok",
      role: "worker",
      command: process.execPath,
      args: ["-e", "process.stdout.write(String(process.pid))"],
      onOutput: (c) => {
        if (c.stream === "stdout") outChunks.push(Buffer.from(c.chunk));
      },
    });
    const started = await session.release();
    const exit = await session.wait();
    expect(exit.exitCode).toBe(0);

    // Same PID via process.execve (group B leader identity preserved!)
    const targetPid = Number(Buffer.concat(outChunks).toString("utf8").trim());
    expect(targetPid).toBe(started.leaderPid);
    expect(targetPid).toBe(started.pgid);

    const rows = readLifecycleFromDir(ws.dataDir, "g_r1c5_ok", { task_id: "t_r1c5" });
    // Stage-3 S5: conservative 'notified' before go, confirmed 'start' only after post-go execve success
    expect(rows.map((r) => `${r.kind}:${r.source}`)).toEqual([
      "notified:supervisor",
      "start:undefined",
      "exit:process",
      "exit:supervisor",
    ]);
  });

  it("C6-TR-12b: nonexistent executable logs notified + exec_failed with ZERO start rows (start <= notified)", async () => {
    const ws = makeTmpWorkspace();
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r1c5_enoent",
      taskId: "t_r1c5",
      outboxId: "o_r1c5_enoent",
      role: "worker",
      command: "/nonexistent/cimedic-missing-executable-xyz",
      args: ["--version"],
    });
    await expect(session.release()).rejects.toThrow(/exec|start|failed/i);
    const exit = await session.wait();
    expect(exit.exitCode).not.toBe(0);
    expect(exit.execFailed).toBe(true);

    const rows = readLifecycleFromDir(ws.dataDir, "g_r1c5_enoent", { task_id: "t_r1c5" });
    const kinds = rows.map((r) => r.kind);
    expect(kinds).toContain("notified");
    expect(kinds).toContain("exec_failed");
    expect(kinds).not.toContain("start");
    expect(rows.filter((r) => r.kind === "start").length).toBeLessThanOrEqual(
      rows.filter((r) => r.kind === "notified").length,
    );
  });

  it("INV-RR-4: run_review recover consumes lifecycle notified (even without start or release_authorized) and refuses to rerun", async () => {
    let launched = 0;
    const goal: GoalSnapshot = {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: "a".repeat(40),
        allowed_scope: ["src/**"],
        manifest_sha256: "f".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };
    const ctx: ExecContext = {
      holder: "disp-1",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext(taskId) {
        return {
          task_id: taskId,
          role: "worker",
          scope_globs: ["src/**"],
          start_command: null,
          has_worker_started: false,
          has_worker_exited: false,
        };
      },
      artifacts: {
        async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const exec = createRunReviewExecutorForTesting({
      copyPreparer: {
        async prepareCopies() {
          return {
            baseDir: "/v/b",
            headDir: "/v/h",
            changedPaths: ["src/a.ts"],
            diffSecrets: [],
            headTreeFiles: [],
            testFilesReplacedFromBase: true,
            async dispose() {},
          };
        },
      },
      commandRunner: {
        async start() {
          launched += 1;
          throw new Error("must not rerun when notified exists");
        },
      },
      meta: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        hasLifecycleStart() { return false; },
        hasLifecycleNotified() { return true; }, // ONLY notified exists!
        async stopReviewGroupB() { return { confirmedGone: true }; },
        metaDirForReview() { return "/v/rev"; },
      } as unknown as Parameters<typeof createRunReviewExecutorForTesting>[0]["meta"],
      verifyReviewTrust: async () => ({ ok: true }),
    });

    const cmd: ClaimedCommand<Record<string, unknown>> = {
      outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      kind: "run_review",
      payload: {
        base: { kind: "fixture", commit: "a".repeat(40) },
        head: "b".repeat(40),
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_01ARZ3NDEKTSV4RRFFQ69G5FAW"],
      },
      attempts: 2,
      claim_token: "0123456789abcdef0123456789abcdef",
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: "2026-11-28T00:00:00.000Z",
      spawn_host: "host-a",
    };

    const res = await exec.recover(
      cmd as unknown as Parameters<typeof exec.recover>[0],
      { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a", events_for_outbox: [] },
      ctx,
    );
    expect(launched).toBe(0);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("review.rejected");
      const checks = res.drafts[0]?.payload["checks"] as Array<{ id: string; detail: string }>;
      expect(checks.find((c) => c.id === "fresh_clone_tests")?.detail).toBe("interrupted; not rerun");
    }
  });
});
