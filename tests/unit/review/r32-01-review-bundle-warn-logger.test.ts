// R32-02 (A1 mcode I-1 / R12-01, R13-02): the R31-02 "signal-audit debt write failure is observable"
// guarantee must be REACHABLE in production assembly, not only via an injected test sink:
// 1. createFsExecutionRuntime without opts.warn must fall back to a structured stderr warning
//    (mirroring emitDefaultSeatbeltFallbackWarn) instead of the silent no-op default.
// 2. createReviewExecutors must forward deps.logger into createFsReviewMetaPort so a real Group B
//    stop whose durable debt write fails surfaces signal_audit_debt_write_failed through logger.warn.
// recordSignalLifecycleDebt itself NEVER throws — a write fault is caught and warned, so these tests
// assert observability, never .toThrow() on the debt writer.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createDefaultSystemOps } from "../../../src/execution/adapters/process/process-control.js";
import type { ClaimedCommand, ExecContext, PriorTrace } from "../../../src/execution/ports/executor-context.js";
import { createReviewExecutors, type RunReviewPayload } from "../../../src/review/index.js";

const tmpDirs: string[] = [];
const pidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return Boolean((err as { code?: string }).code === "EPERM");
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of pidsToKill.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R32-02 signal-audit debt write failure is observable in production wiring", () => {
  it("createFsExecutionRuntime without opts.warn emits a structured stderr fallback on debt write failure", () => {
    const dataDir = makeTempDir("cimedic-r32-01-stderr-");
    // A regular file at <dataDir>/lifecycle makes the pinned durable append throw.
    fs.writeFileSync(path.join(dataDir, "lifecycle"), "not-a-dir", "utf8");
    const runtime = createFsExecutionRuntime(dataDir);

    const chunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write);
    try {
      expect(() =>
        runtime.recordSignalLifecycleDebt!({
          role: "review",
          goalId: "g_r32_01",
          taskId: "t_r32_01",
          outboxId: "o_r32_01",
          pgid: 42000,
          signal: "SIGKILL",
        }),
      ).not.toThrow();
    } finally {
      vi.restoreAllMocks();
    }

    const lines = chunks.filter((c) => c.includes("signal_audit_debt_write_failed"));
    expect(lines.length, "a debt write failure must reach stderr when no warn sink is wired").toBeGreaterThanOrEqual(1);
    const parsed = JSON.parse(lines[0]!.trim()) as Record<string, unknown>;
    expect(parsed["event"]).toBe("signal_audit_debt_write_failed");
    expect(parsed["level"]).toBe("warn");
    expect(parsed["outbox_id"]).toBe("o_r32_01");
    expect(parsed["pgid"]).toBe(42000);
    expect(parsed["signal"]).toBe("SIGKILL");
  });

  it("createReviewExecutors forwards deps.logger into the meta port so a Group B stop debt-write failure warns through it", async () => {
    const root = makeTempDir("cimedic-r32-01-bundle-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "lifecycle"), "not-a-dir", "utf8");
    const goalId = "g_r32_01_bundle";
    const taskId = "t_r32_01_bundle";
    const outboxId = "o_r32_01_bundle";
    const metaDir = path.join(dataDir, "reviews", taskId, ".cimedic", outboxId);
    fs.mkdirSync(metaDir, { recursive: true });

    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CIMEDIC_OUTBOX_ID: outboxId },
    });
    const childPgid = child.pid!;
    pidsToKill.push(childPgid);
    await new Promise((r) => setTimeout(r, 80));
    expect(isGroupAlive(childPgid)).toBe(true);

    const ops = createDefaultSystemOps();
    const leaderStart = (await ops.readProcStartTime?.(childPgid)) ?? "";
    expect(leaderStart.length).toBeGreaterThan(0);
    fs.writeFileSync(
      path.join(metaDir, "review.pid"),
      JSON.stringify({
        goal_id: goalId,
        pgid_B: childPgid,
        leader_pid: childPgid,
        leader_start: leaderStart,
        outbox_id: outboxId,
      }),
      "utf8",
    );

    const warnings: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const { run_review } = createReviewExecutors({
      dataDir,
      logger: { warn: (event, fields) => warnings.push({ event, fields }) },
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
      useSeatbelt: false,
    });

    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: outboxId,
      goal_id: goalId,
      task_id: taskId,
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
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_r32_01_bundle",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: "host-a",
    };
    const prior: PriorTrace = {
      spawn_intent_at: null,
      spawn_host: "host-a",
      events_for_outbox: [],
    };
    const ctx: ExecContext = {
      holder: "disp-r32-01",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { throw new Error("recover must not read the goal snapshot on this path"); },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    // recover() drives the REAL bundle meta port: SIGKILL is delivered to the live review group, the
    // durable debt append fails on the blocked lifecycle dir, and the blocked custody ledger keeps the
    // stop unconfirmed -> retry. The delivered signal's write failure must be observable via deps.logger.
    const res = await run_review.recover(cmd, prior, ctx);
    expect(res.kind).toBe("retry");
    expect(isGroupAlive(childPgid), "the live review group must actually have been SIGKILLed").toBe(false);

    const debtWarns = warnings.filter((w) => w.event === "signal_audit_debt_write_failed");
    expect(debtWarns.length, "bundle deps.logger must receive the meta port's debt-write failure warn").toBeGreaterThanOrEqual(1);
    expect(debtWarns[0]?.fields?.["outbox_id"]).toBe(outboxId);
    expect(debtWarns[0]?.fields?.["pgid"]).toBe(childPgid);
    expect(debtWarns[0]?.fields?.["signal"]).toBe("SIGKILL");
  }, 15_000);
});
