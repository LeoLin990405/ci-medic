// R9-06 (A1 #5, A2 #6 / C6-OUT-01, C6-TR-09, C6-TR-10b, R41):
// 1. Legitimate >64 KiB worker output + L0 violation under ENOSPC (blocking new temp files) and
//    store append failure on Claim 1 MUST survive on disk and be recovered byte-for-byte identically
//    (full worker_output artifact + worker.output batches + [guard.escalated, worker.exited]) by a
//    BRAND-NEW start_worker executor instance (zero shared in-memory state).
// 2. When stream bytes genuinely exceed pre-allocated space and fail to persist under ENOSPC,
//    persistence MUST NOT silently drop streamBytesBase64 and report success, and recover() on a
//    brand-new executor MUST NOT skip putArtifact, flip artifactStored to true, or complete!
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createOutputTranslator } from "../../../src/execution/adapters/worker/output-translator.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type {
  ClaimedCommand,
  EventDraft,
  ExecContext,
  GoalSnapshot,
  PriorTrace,
} from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import type { WorkerRunner } from "../../../src/execution/ports/worker-runner.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

const dummyVcs: Vcs = {
  async initIntegrationRepo() {},
  async listTree() { return []; },
  async exportTree() {},
  async computeTreeHash() { return "a".repeat(40); },
  async hashFileNoWrite() { return "a".repeat(40); },
  async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
  async diffNames() { return []; },
  async diffText() { return ""; },
  async countObjects() { return 0; },
};

const emptyPc: ProcessControl = {
  async scanByOutbox() { return []; },
  async scanGroup() { return []; },
  async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
  async isGroupEmpty() { return true; },
  async signalGroup() {},
};

function makeSandbox(dataDir: string): Sandbox {
  return {
    async prepare(spec) {
      const wsBase = path.join(dataDir, "workspaces", spec.taskId);
      const treeDir = path.join(wsBase, "tree");
      const metaDir = path.join(wsBase, ".cimedic", spec.outboxId);
      const tempDir = path.join(wsBase, "tmp");
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });
      return {
        workspace: { treeDir, metaDir, tempDir, writeConfinement: "none" },
        async dispose() {},
      };
    },
  };
}

function makeGoal(goalId: string, maxOutputBytes: number): GoalSnapshot {
  return {
    goal_id: goalId,
    status: "running",
    sandbox_kind: "worktree",
    worker_kind: "mock",
    target: {
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**"],
      manifest_sha256: "b".repeat(64),
    },
    acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    limits_snapshot: {
      worker_timeout_ms: 600_000,
      guard_output_bytes_max: maxOutputBytes,
    },
  };
}

function makeStartCmd(goalId: string, taskId: string, outboxId: string): ClaimedCommand {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: taskId,
    kind: "start_worker",
    payload: {
      mode: "noop",
      base: { kind: "fixture", commit: "a".repeat(40) },
      scope_globs: ["src/**"],
      mock_output: null,
    },
    attempts: 1,
    claim_token: "tok_r9_06",
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_r9_06",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function buildLargeOutputChunks(lineCount: number, payloadLenPerLine: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < lineCount; i += 1) {
    const prefix = `LINE-${String(i).padStart(4, "0")}-`;
    const body = String.fromCharCode(65 + (i % 26)).repeat(Math.max(1, payloadLenPerLine - prefix.length - 1));
    chunks.push(Buffer.from(`${prefix}${body}\n`, "utf8"));
  }
  return chunks;
}

describe("R9-06: fail-safe >64 KiB output persistence & fresh-executor ENOSPC recovery", () => {
  it("persists >64 KiB (~100 KiB) worker output + L0 handoff under ENOSPC and recovers byte-for-byte identical artifact on a brand-new executor (A1 #5, A2 #6)", async () => {
    const dataDir = makeTempDir("cimedic-r9-06-large-");
    const goalId = "g_r9_06_large";
    const taskId = "t_r9_06_large";
    const outboxId = "o_r9_06_large";
    const maxOutputBytes = 256 * 1024;
    const cmd = makeStartCmd(goalId, taskId, outboxId);
    const chunks = buildLargeOutputChunks(100, 1024); // 100 KiB (> 64 KiB!)

    // Compute exact expected artifact bytes via the real OutputTranslator
    const refTranslator = createOutputTranslator({ maxOutputBytes });
    for (const chunk of chunks) {
      refTranslator.push("stdout", chunk);
    }
    const expectedArtifactBytes = refTranslator.finish().streamBytes;
    expect(expectedArtifactBytes.byteLength).toBeGreaterThan(96 * 1024);

    const origOpenSync = fs.openSync;
    let blockNewTmpFiles = false;
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const p = String(args[0]);
      if (blockNewTmpFiles && p.includes(".tmp-")) {
        const err = new Error("ENOSPC: no space left on device") as Error & { code?: string };
        err.code = "ENOSPC";
        throw err;
      }
      return origOpenSync(...args);
    });

    const runner: WorkerRunner = {
      async start(req) {
        return {
          handle: {
            pgid: 96001,
            launcherPid: 96000,
            leaderStart: "1764200000.000961",
            async release() {
              // Simulate disk full AFTER prepare / reservePendingOutput!
              blockNewTmpFiles = true;
              for (const chunk of chunks) {
                req.onOutput?.({ stream: "stdout", chunk });
              }
            },
            async stop() { return true; },
            async shortenGrace() { return true; },
            async wait() {
              return {
                exitCode: null,
                signal: "SIGKILL",
                groupEmptyConfirmed: true,
                launcherExitedAbnormally: false,
                l0Exceeded: { resource: "memory", observed: 2100, threshold: 2048 },
              };
            },
          },
          async dispose() {},
        };
      },
    };

    const committedProgress: EventDraft[] = [];
    const uploadedArtifacts: Uint8Array[] = [];
    const runtime1 = createFsExecutionRuntime(dataDir, dummyVcs);
    const exec1 = createStartWorkerExecutor({
      sandbox: makeSandbox(dataDir),
      vcs: dummyVcs,
      runner,
      processControl: emptyPc,
      runtime: runtime1,
      verifyTrust: async () => ({ ok: true }),
    });

    const ctx1: ExecContext = {
      holder: "disp-1",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress(drafts) {
        if (drafts.some((d) => d.type === "worker.output")) {
          throw new Error("store unavailable during claim 1 output flush");
        }
        committedProgress.push(...drafts);
      },
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:10.000Z"); },
      async getGoalSnapshot() { return makeGoal(goalId, maxOutputBytes); },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact(_g, _k, bytes) {
          uploadedArtifacts.push(new Uint8Array(bytes));
          return { sha256: "e".repeat(64), bytes: bytes.byteLength, duplicate: false };
        },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    // Claim 1: fails output flush while disk rejects new temp files -> returns retry
    const res1 = await exec1.execute(cmd, ctx1);
    expect(res1.kind).toBe("retry");
    expect(uploadedArtifacts).toHaveLength(0);

    // Full dispatcher restart: brand-new runtime & executor instance (ZERO shared in-memory map!)
    blockNewTmpFiles = false;
    vi.restoreAllMocks();
    const runtime2 = createFsExecutionRuntime(dataDir, dummyVcs);
    {
      const mDir = runtime2.metaDirForTask(taskId, outboxId);
      fs.mkdirSync(mDir, { recursive: true });
      const keyHex = "cd".repeat(32);
      registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
      const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
      const rows = [
        JSON.stringify({ kind: "init", root_pid: 84001, leader_start: "1764200000.000841", hmac: sign(`${outboxId}:init:84001:1764200000.000841`) }),
        JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 84001, hmac: sign(`${outboxId}:drained:0:0:84001`) }),
      ].join("\n") + "\n";
      fs.writeFileSync(path.join(mDir, "descendants.jsonl"), rows, "utf8");
    }
    const exec2 = createStartWorkerExecutor({
      sandbox: makeSandbox(dataDir),
      vcs: dummyVcs,
      runner,
      processControl: emptyPc,
      runtime: runtime2,
      verifyTrust: async () => ({ ok: true }),
    });
    const ctx2: ExecContext = {
      ...ctx1,
      holder: "disp-2",
      async appendProgress(drafts) {
        committedProgress.push(...drafts);
      },
    };
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: committedProgress.map((d) => ({ type: d.type, idem_key: d.idem_key })),
    };

    const res2 = await exec2.recover({ ...cmd, attempts: 2 }, prior, ctx2);
    expect(res2.kind).toBe("complete");
    if (res2.kind === "complete") {
      expect(res2.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
      expect(res2.drafts[0]?.payload["detector"]).toBe("resource_memory");
      expect(res2.drafts[1]?.payload["reason"]).toBe("crashed");
    }

    // MUST have uploaded the EXACT full >100 KiB worker_output artifact byte-for-byte!
    expect(uploadedArtifacts).toHaveLength(1);
    expect(Buffer.from(uploadedArtifacts[0] ?? new Uint8Array(0)).equals(Buffer.from(expectedArtifactBytes))).toBe(true);

    // MUST have replayed ALL 100 worker.output lines!
    const outputEvents = committedProgress.filter((d) => d.type === "worker.output");
    expect(outputEvents).toHaveLength(100);
    expect(String(outputEvents[0]?.payload["text"])).toContain("LINE-0000-");
    expect(String(outputEvents[99]?.payload["text"])).toContain("LINE-0099-");
  });

  it("refuses to silently drop streamBytes or mark artifactStored=true when output exceeds reserved slot under hard ENOSPC (A1 #5, A2 #6)", async () => {
    const dataDir = makeTempDir("cimedic-r9-06-overflow-");
    const goalId = "g_r9_06_over";
    const taskId = "t_r9_06_over";
    const outboxId = "o_r9_06_over";
    const cmd = makeStartCmd(goalId, taskId, outboxId);
    const runtime1 = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime1.metaDirForTask(taskId, outboxId);
    fs.mkdirSync(metaDir, { recursive: true });

    // Pre-allocate with default (or intentionally small) slot, then simulate hard ENOSPC when saving a
    // stream LARGER than the pre-allocated capacity!
    runtime1.reservePendingOutput?.(metaDir);
    const oversizedBytes = Buffer.alloc(5 * 1024 * 1024, 0x58); // 5 MiB (> any 4 MiB + 64 KiB reserved slot!)

    const origOpenSync = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const p = String(args[0]);
      if (p.includes(".tmp-")) {
        const err = new Error("ENOSPC: no space left on device") as Error & { code?: string };
        err.code = "ENOSPC";
        throw err;
      }
      return origOpenSync(...args);
    });

    // savePendingOutput MUST throw instead of silently stripping streamBytesBase64 and returning ok!
    expect(() =>
      runtime1.savePendingOutput?.(metaDir, {
        batches: [],
        streamBytesBase64: oversizedBytes.toString("base64"),
        artifactStored: false,
        l0Violation: { resource: "output", observed: 5_242_880, threshold: 4_194_304 },
        exitReason: "crashed",
        exitCode: null,
        signal: "SIGKILL",
        exitDetail: "l0 output exceeded",
        durationMs: 250,
      }),
    ).toThrow(/ENOSPC|space|stream/i);

    vi.restoreAllMocks();

    // Brand-new executor recovering from this partial/missing-stream checkpoint MUST NOT silently skip
    // putArtifact, flip artifactStored to true, or return complete!
    const runtime2 = createFsExecutionRuntime(dataDir, dummyVcs);
    const putCalls: Uint8Array[] = [];
    const exec2 = createStartWorkerExecutor({
      sandbox: makeSandbox(dataDir),
      vcs: dummyVcs,
      runner: {
        async start() {
          throw new Error("should not start during recover");
        },
      },
      processControl: emptyPc,
      runtime: runtime2,
      verifyTrust: async () => ({ ok: true }),
    });
    const ctx2: ExecContext = {
      holder: "disp-2",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:20.000Z"); },
      async getGoalSnapshot() { return makeGoal(goalId, 4 * 1024 * 1024); },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact(_g, _k, bytes) {
          putCalls.push(new Uint8Array(bytes));
          return { sha256: "f".repeat(64), bytes: bytes.byteLength, duplicate: false };
        },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [{ type: "worker.started", payload: {} }],
    };

    const res2 = await exec2.recover({ ...cmd, attempts: 2 }, prior, ctx2);
    expect(res2.kind).toBe("retry");
    expect(putCalls).toHaveLength(0);

    // Disk terminal state must still record artifactStored === false and preserve l0Violation!
    const postState = runtime2.readPendingOutputState?.(metaDir);
    expect(postState?.status).toBe("ok");
    if (postState?.status === "ok") {
      expect(postState.record.artifactStored).toBe(false);
      expect(postState.record.l0Violation?.resource).toBe("output");
    }
  });
});
