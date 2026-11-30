// R10-05 (Auditor 1 #3, Auditor 1 #4, Auditor 2 #5, Auditor 2 #6 / C6-TR-03b, 09, 09b, 10b, C6-OUT-01, C6-INT-03, R41, R52):
// 1. Dirfd-anchored safe-fs writes, in-place overwrites, and recursive deletes detect concurrent parent
//    directory replacement to an external symlink and refuse BEFORE mutating or deleting external files.
// 2. First mid-run L0 output checkpoint records artifactExpected=true (output pending) so crashing before
//    final flush NEVER lets recover() silently skip worker_output and emit [guard.escalated, worker.exited].
// 3. When BOTH atomic write AND pre-allocated in-place fallback fail on pending-terminal.json, a brand-new
//    executor detects the uncommitted generation/write-intent instead of reading "missing" and fabricating crashed.
// 4. Generation + byte-length + SHA-256 binding across terminal, stream, and batches rejects mixed-generation
//    or corrupted checkpoint files as corrupt -> retry.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  atomicSafeWriteFile,
  ensureSafeDirWithin,
  overwritePreallocatedBinaryFileWithin,
  overwritePreallocatedRegularFileWithin,
  safeRmWithin,
} from "../../../src/execution/adapters/fs/safe-fs.js";
import {
  createFsExecutionRuntime,
  createStartWorkerExecutor,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
  type PriorTrace,
  type ProcessControl,
  type Sandbox,
  type StartWorkerPayload,
  type Vcs,
  type WorkerRunner,
} from "../../../src/execution/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const dummyVcs: Vcs = {
  async initIntegrationRepo() {},
  async exportTree() {},
  async computeTreeHash() { return "0".repeat(40); },
  async listTree() { return []; },
  async hashFileNoWrite() { return "0".repeat(40); },
  async commitSnapshot() { return { commit: "1".repeat(40), diffBytes: new Uint8Array(0), files: [] }; },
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
      const rootDir = path.join(dataDir, "workspaces", spec.taskId);
      const treeDir = path.join(rootDir, "tree");
      const metaDir = path.join(rootDir, ".cimedic", spec.outboxId);
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(metaDir, { recursive: true });
      return {
        workspace: { rootDir, treeDir, metaDir, writeConfinement: "none" },
        async dispose() {},
      };
    },
  };
}

function makeGoal(goalId: string): GoalSnapshot {
  return {
    goal_id: goalId,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**"],
      manifest_sha256: "b".repeat(64),
    },
    acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
    limits_snapshot: {
      worker_timeout_ms: 600_000,
      guard_output_bytes_max: 262_144,
    },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeStartCmd(goalId: string, taskId: string, outboxId: string): ClaimedCommand<StartWorkerPayload> {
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
    claim_token: "tok_r10_05",
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_01J00000000000000000R1005",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

describe("R10-05: Dirfd-anchored safe-fs writes/deletes and unified generation-bound checkpoints", () => {
  it("refuses concurrent parent-to-symlink swaps during atomicSafeWriteFile, overwritePreallocated*, and safeRmWithin without touching outside files (A1 #3, A2 #5)", () => {
    const root = makeTempDir("cimedic-r10-05-safefs-");
    const trustedRoot = path.join(root, "data");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(trustedRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // Subcase A: atomicSafeWriteFile — parent swapped to external symlink right BEFORE renameSync
    {
      const subDir = path.join(trustedRoot, "meta-rename");
      const displacedDir = path.join(root, "displaced-rename");
      fs.mkdirSync(subDir, { recursive: true });
      const victimFile = path.join(outsideDir, "release_authorized");
      fs.writeFileSync(victimFile, "OUTSIDE_INTACT_RENAME", "utf8");

      const origRename = fs.renameSync;
      let swapped = false;
      vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
        if (!swapped && String(newP).endsWith("release_authorized")) {
          swapped = true;
          origRename(subDir, displacedDir);
          fs.symlinkSync(outsideDir, subDir);
        }
        return origRename(oldP, newP);
      });

      expect(() =>
        atomicSafeWriteFile(trustedRoot, path.join(subDir, "release_authorized"), '{"run":"worker"}', 0o600),
      ).toThrow();
      vi.restoreAllMocks();
      expect(fs.readFileSync(victimFile, "utf8")).toBe("OUTSIDE_INTACT_RENAME");
    }

    // Subcase B: overwritePreallocatedRegularFileWithin — parent swapped right BEFORE openSync
    {
      const subDir = path.join(trustedRoot, "meta-over-txt");
      const displacedDir = path.join(root, "displaced-over-txt");
      fs.mkdirSync(subDir, { recursive: true });
      const insideFile = path.join(subDir, "pending-terminal.json");
      fs.writeFileSync(insideFile, " ".repeat(256), "utf8");
      const victimFile = path.join(outsideDir, "pending-terminal.json");
      fs.writeFileSync(victimFile, "OUTSIDE_INTACT_TEXT".padEnd(256, " "), "utf8");

      const origOpen = fs.openSync;
      let swapped = false;
      vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        const p = String(args[0]);
        if (!swapped && p.endsWith("pending-terminal.json")) {
          swapped = true;
          fs.renameSync(subDir, displacedDir);
          fs.symlinkSync(outsideDir, subDir);
        }
        return origOpen(...args);
      });

      const ok = overwritePreallocatedRegularFileWithin(trustedRoot, insideFile, '{"pwned":true}');
      vi.restoreAllMocks();
      expect(ok).toBe(false);
      expect(fs.readFileSync(victimFile, "utf8").startsWith("OUTSIDE_INTACT_TEXT")).toBe(true);
    }

    // Subcase C: overwritePreallocatedBinaryFileWithin — parent swapped right BEFORE openSync
    {
      const subDir = path.join(trustedRoot, "meta-over-bin");
      const displacedDir = path.join(root, "displaced-over-bin");
      fs.mkdirSync(subDir, { recursive: true });
      const insideFile = path.join(subDir, "pending-stream.bin");
      fs.writeFileSync(insideFile, Buffer.alloc(256, 0));
      const victimFile = path.join(outsideDir, "pending-stream.bin");
      const origVictim = Buffer.from("OUTSIDE_INTACT_BINARY".padEnd(256, "X"), "utf8");
      fs.writeFileSync(victimFile, origVictim);

      const origOpen = fs.openSync;
      let swapped = false;
      vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        const p = String(args[0]);
        if (!swapped && p.endsWith("pending-stream.bin")) {
          swapped = true;
          fs.renameSync(subDir, displacedDir);
          fs.symlinkSync(outsideDir, subDir);
        }
        return origOpen(...args);
      });

      const ok = overwritePreallocatedBinaryFileWithin(trustedRoot, insideFile, Buffer.from("CORRUPTED_DATA", "utf8"));
      vi.restoreAllMocks();
      expect(ok).toBe(false);
      expect(fs.readFileSync(victimFile).equals(origVictim)).toBe(true);
    }

    // Subcase D: safeRmWithin — parent directory swapped to external symlink right BEFORE deletion
    {
      const parentDir = path.join(trustedRoot, "workspaces", "t_rm");
      const targetSub = path.join(parentDir, "tree");
      const displacedParent = path.join(root, "displaced-rm-parent");
      const outsideTree = path.join(outsideDir, "tree");
      fs.mkdirSync(targetSub, { recursive: true });
      fs.writeFileSync(path.join(targetSub, "keep.txt"), "inside", "utf8");
      fs.mkdirSync(outsideTree, { recursive: true });
      const outsideVictim = path.join(outsideTree, "precious.txt");
      fs.writeFileSync(outsideVictim, "DO_NOT_DELETE", "utf8");

      const origUnlinkSync = fs.unlinkSync;
      let swapped = false;
      vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
        if (!swapped && String(p).endsWith("keep.txt")) {
          swapped = true;
          fs.renameSync(parentDir, displacedParent);
          fs.symlinkSync(outsideDir, parentDir);
        }
        return origUnlinkSync(p);
      });

      expect(() => safeRmWithin(trustedRoot, targetSub)).toThrow();
      vi.restoreAllMocks();
      expect(swapped).toBe(true);
      expect(fs.existsSync(outsideVictim)).toBe(true);
      expect(fs.readFileSync(outsideVictim, "utf8")).toBe("DO_NOT_DELETE");
    }
  });

  it("R11-01: anchors unlinkSync, rmdirSync, mkdirSync, renameSync, and fchmodSync to kernel-pinned parent dirfd/CWD so parent swaps right before final mutation leave external files and permissions untouched (A1 #1, A2 #2)", () => {
    const root = makeTempDir("cimedic-r11-01-safefs-");
    const trustedRoot = path.join(root, "data");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(trustedRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // 1. unlinkSync TOCTOU: parent swapped to external symlink IMMEDIATELY BEFORE final unlinkSync (same filename!)
    {
      const parentDir = path.join(trustedRoot, "workspaces", "t_rm_u");
      const targetSub = path.join(parentDir, "tree");
      const displacedParent = path.join(root, "displaced-rm-u");
      const outsideTree = path.join(outsideDir, "tree");
      fs.mkdirSync(targetSub, { recursive: true });
      fs.writeFileSync(path.join(targetSub, "keep.txt"), "inside", "utf8");
      fs.mkdirSync(outsideTree, { recursive: true });
      const outsideVictim = path.join(outsideTree, "keep.txt");
      fs.writeFileSync(outsideVictim, "DO_NOT_DELETE_UNLINK", "utf8");

      const origUnlink = fs.unlinkSync;
      let swapped = false;
      let observedUnlinkPath = "";
      vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
        const s = String(p);
        if (!swapped && s.endsWith("keep.txt")) {
          swapped = true;
          observedUnlinkPath = s;
          fs.renameSync(parentDir, displacedParent);
          fs.symlinkSync(outsideDir, parentDir);
        }
        return origUnlink(p);
      });

      expect(() => safeRmWithin(trustedRoot, targetSub)).toThrow();
      vi.restoreAllMocks();
      expect(swapped).toBe(true);
      expect(fs.existsSync(outsideVictim)).toBe(true);
      expect(fs.readFileSync(outsideVictim, "utf8")).toBe("DO_NOT_DELETE_UNLINK");
      expect(path.isAbsolute(observedUnlinkPath)).toBe(false);
    }

    // 2. rmdirSync TOCTOU: parent swapped to external symlink IMMEDIATELY BEFORE final rmdirSync
    {
      const parentDir = path.join(trustedRoot, "workspaces", "t_rm_d");
      const targetSub = path.join(parentDir, "emptydir");
      const displacedParent = path.join(root, "displaced-rm-d");
      const outsideEmpty = path.join(outsideDir, "emptydir");
      fs.mkdirSync(targetSub, { recursive: true });
      fs.mkdirSync(outsideEmpty, { recursive: true });

      const origRmdir = fs.rmdirSync;
      let swapped = false;
      let observedRmdirPath = "";
      vi.spyOn(fs, "rmdirSync").mockImplementation((p) => {
        const s = String(p);
        if (!swapped && s.endsWith("emptydir")) {
          swapped = true;
          observedRmdirPath = s;
          fs.renameSync(parentDir, displacedParent);
          fs.symlinkSync(outsideDir, parentDir);
        }
        return origRmdir(p);
      });

      expect(() => safeRmWithin(trustedRoot, targetSub)).toThrow();
      vi.restoreAllMocks();
      expect(swapped).toBe(true);
      expect(path.isAbsolute(observedRmdirPath)).toBe(false);
      expect(fs.existsSync(outsideEmpty)).toBe(true);
    }

    // 3. mkdirSync TOCTOU: parent swapped to external symlink IMMEDIATELY BEFORE final mkdirSync
    {
      const parentDir = path.join(trustedRoot, "mkparent");
      const targetChild = path.join(parentDir, "newchild");
      const displacedParent = path.join(root, "displaced-mk");
      const outsideNewChild = path.join(outsideDir, "newchild");
      fs.mkdirSync(parentDir, { recursive: true });

      const origMkdir = fs.mkdirSync;
      let swapped = false;
      let observedMkdirPath = "";
      vi.spyOn(fs, "mkdirSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
        const s = String(p);
        if (!swapped && s.endsWith("newchild")) {
          swapped = true;
          observedMkdirPath = s;
          fs.renameSync(parentDir, displacedParent);
          fs.symlinkSync(outsideDir, parentDir);
        }
        return (origMkdir as (a: fs.PathLike, b?: unknown) => unknown)(p, opts);
      }) as typeof fs.mkdirSync);

      expect(() => ensureSafeDirWithin(trustedRoot, targetChild, 0o700)).toThrow();
      vi.restoreAllMocks();
      expect(swapped).toBe(true);
      expect(path.isAbsolute(observedMkdirPath)).toBe(false);
      expect(fs.existsSync(outsideNewChild)).toBe(false);
    }

    // 4. atomicSafeWriteFile(mode=0o640): uses fchmodSync (0 chmodSync calls) AND kernel-pinned relative renameSync
    {
      const subDir = path.join(trustedRoot, "meta-mode");
      const displacedDir = path.join(root, "displaced-mode");
      fs.mkdirSync(subDir, { recursive: true });
      const victimFile = path.join(outsideDir, "release_authorized");
      fs.writeFileSync(victimFile, "OUTSIDE_INTACT_MODE", { mode: 0o600 });

      let chmodCalls = 0;
      const origChmod = fs.chmodSync;
      vi.spyOn(fs, "chmodSync").mockImplementation((p, m) => {
        chmodCalls += 1;
        return origChmod(p, m);
      });

      const origRename = fs.renameSync;
      let swapped = false;
      let observedOld = "";
      let observedNew = "";
      vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
        const o = String(oldP);
        const n = String(newP);
        if (!swapped && n.endsWith("release_authorized")) {
          swapped = true;
          observedOld = o;
          observedNew = n;
          // Plant a matching tmp filename inside outsideDir so an unpinned path-based renameSync WOULD overwrite victimFile!
          fs.writeFileSync(path.join(outsideDir, path.basename(o)), "PWNED_FROM_OUTSIDE", "utf8");
          origRename(subDir, displacedDir);
          fs.symlinkSync(outsideDir, subDir);
        }
        return origRename(oldP, newP);
      });

      expect(() =>
        atomicSafeWriteFile(trustedRoot, path.join(subDir, "release_authorized"), '{"run":"worker"}', 0o640),
      ).toThrow();
      vi.restoreAllMocks();
      expect(swapped).toBe(true);
      expect(chmodCalls).toBe(0);
      expect(path.isAbsolute(observedOld)).toBe(false);
      expect(path.isAbsolute(observedNew)).toBe(false);
      expect(fs.readFileSync(victimFile, "utf8")).toBe("OUTSIDE_INTACT_MODE");
      expect(fs.lstatSync(victimFile).mode & 0o777).toBe(0o600);
    }
  });

  it("mid-run L0 output breach checkpoint marks artifactExpected=true so a crash before final flush NEVER lets recover() skip worker_output artifact (A2 #6)", async () => {
    const dataDir = makeTempDir("cimedic-r10-05-midl0-");
    const goalId = "g_r10_05_midl0";
    const taskId = "t_r10_05_midl0";
    const outboxId = "o_r10_05_midl0";
    const cmd = makeStartCmd(goalId, taskId, outboxId);

    const runtime1 = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime1.metaDirForTask(taskId, outboxId);

    // Runner emits 2001+ lines (> 2000 line L0 limit) during release(), triggering the FIRST mid-run L0 checkpoint
    // at start-worker-executor.ts:533, then stalls mid-run so exec2.recover() observes the exact mid-run on-disk state
    // (simulating sudden dispatcher crash before worker exit or final flush)!
    let checkpointReady!: () => void;
    const checkpointWritten = new Promise<void>((r) => {
      checkpointReady = r;
    });
    let releaseWait!: () => void;
    const waitBlocker = new Promise<{ exitCode: null; signal: "SIGKILL"; groupEmptyConfirmed: true }>((r) => {
      releaseWait = () => r({ exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true });
    });
    let checkpointCount = 0;
    const wrappedRuntime1 = {
      ...runtime1,
      savePendingOutput(dir: string, rec: Parameters<NonNullable<typeof runtime1.savePendingOutput>>[1]) {
        runtime1.savePendingOutput?.(dir, rec);
        checkpointCount += 1;
        if (checkpointCount === 1) {
          checkpointReady();
        }
      },
    };
    const runner: WorkerRunner = {
      async start(req) {
        return {
          handle: {
            pgid: 97001,
            launcherPid: 97000,
            leaderStart: "1764200000.000971",
            async release() {
              const bigChunk = Buffer.from(Array.from({ length: 2005 }, (_, i) => `line-${i}`).join("\n") + "\n", "utf8");
              req.onOutput?.({ stream: "stdout", chunk: bigChunk });
            },
            async stop() { return true; },
            async shortenGrace() { return true; },
            async wait() {
              return waitBlocker;
            },
          },
          async dispose() {},
        };
      },
    };

    const exec1 = createStartWorkerExecutor({
      sandbox: makeSandbox(dataDir),
      vcs: dummyVcs,
      runner,
      processControl: emptyPc,
      runtime: wrappedRuntime1,
      verifyTrust: async () => ({ ok: true }),
    });

    const ctx1: ExecContext = {
      holder: "disp-1",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
      async getGoalSnapshot() { return makeGoal(goalId); },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const exec1Promise = exec1.execute(cmd, ctx1);
    try {
      await checkpointWritten;
      expect(checkpointCount).toBe(1);

      // Brand-new executor calls recover() against the mid-run checkpoint on disk:
      // MUST NOT skip worker_output and emit [guard.escalated, worker.exited]!
      const runtime2 = createFsExecutionRuntime(dataDir, dummyVcs);
      const putCalls: Uint8Array[] = [];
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
        artifacts: {
          async putArtifact(_g, _k, bytes) {
            putCalls.push(new Uint8Array(bytes));
            return { sha256: "b".repeat(64), bytes: bytes.byteLength, duplicate: false };
          },
          async getArtifact() { return new Uint8Array(0); },
        },
      };
      const prior: PriorTrace = {
        spawn_intent_at: "2026-11-28T00:00:01.000Z",
        spawn_host: "host-a",
        events_for_outbox: [{ type: "worker.started", payload: {} }],
      };

      const stateOnDisk = runtime2.readPendingOutputState?.(metaDir);
      expect(stateOnDisk?.status).toBe("ok");
      if (stateOnDisk?.status === "ok") {
        expect(stateOnDisk.record.artifactExpected).toBe(true);
      }
      const res2 = await exec2.recover({ ...cmd, attempts: 2 }, prior, ctx2);
      expect(res2.kind).toBe("retry");
      expect(putCalls).toHaveLength(0);
    } finally {
      releaseWait();
      await exec1Promise.catch(() => {});
    }
  });

  it("terminal-slot write + fallback BOTH failing under ENOSPC is detected as corrupt->retry by a brand-new executor instead of fabricating ordinary crashed (A1 #4)", async () => {
    const dataDir = makeTempDir("cimedic-r10-05-termfail-");
    const goalId = "g_r10_05_tf";
    const taskId = "t_r10_05_tf";
    const outboxId = "o_r10_05_tf";
    const cmd = makeStartCmd(goalId, taskId, outboxId);
    const runtime1 = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime1.metaDirForTask(taskId, outboxId);
    fs.mkdirSync(metaDir, { recursive: true });

    // Pre-allocate before release
    runtime1.reservePendingOutput?.(metaDir, { maxOutputBytes: 128 * 1024 });

    // Fail BOTH atomic .tmp- write AND direct in-place open of pending-terminal.json!
    const origOpen = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const p = String(args[0]);
      if (p.includes("pending-terminal.json") || p.includes(".tmp-")) {
        const err = new Error("ENOSPC: terminal slot write failed") as Error & { code?: string };
        err.code = "ENOSPC";
        throw err;
      }
      return origOpen(...args);
    });

    expect(() =>
      runtime1.savePendingOutput?.(metaDir, {
        batches: [[{ type: "worker.output", v: 1, actor: "worker", task_id: taskId, causation_id: "e1", idem_key: "k1", payload: { line_no: 1 } }]],
        streamBytesBase64: Buffer.from("captured-l0-stream-bytes\n", "utf8").toString("base64"),
        artifactStored: false,
        artifactExpected: true,
        l0Violation: { resource: "output", observed: 2001, threshold: 2000 },
        exitReason: "crashed",
        exitCode: null,
        signal: "SIGKILL",
        exitDetail: "l0_output",
      }),
    ).toThrow(/ENOSPC/);

    vi.restoreAllMocks();

    // Brand-new executor (zero in-memory state!) MUST detect uncommitted stream/batches/dirty generation -> corrupt -> retry!
    const runtime2 = createFsExecutionRuntime(dataDir, dummyVcs);
    const diskState = runtime2.readPendingOutputState?.(metaDir);
    expect(diskState?.status).toBe("corrupt");

    const exec2 = createStartWorkerExecutor({
      sandbox: makeSandbox(dataDir),
      vcs: dummyVcs,
      runner: { async start() { throw new Error("unused"); } },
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
      async nowMs() { return Date.parse("2026-11-28T00:00:10.000Z"); },
      async getGoalSnapshot() { return makeGoal(goalId); },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "c".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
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
  });

  it("rejects mixed-generation checkpoint files (gen 1 terminal + gen 2 stream/batches) and corrupted stream digest as corrupt->retry (A2 #6)", () => {
    const dataDir = makeTempDir("cimedic-r10-05-mixgen-");
    const taskId = "t_r10_05_mg";
    const outboxId = "o_r10_05_mg";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    fs.mkdirSync(metaDir, { recursive: true });

    runtime.reservePendingOutput?.(metaDir);

    // Save Generation 1
    runtime.savePendingOutput?.(metaDir, {
      batches: [[{ type: "worker.output", v: 1, actor: "worker", task_id: taskId, causation_id: "e1", idem_key: "g1", payload: { text: "gen1" } }]],
      streamBytesBase64: Buffer.from("GEN1_STREAM_PAYLOAD", "utf8").toString("base64"),
      artifactStored: false,
      artifactExpected: true,
      exitReason: "crashed",
      exitCode: null,
      signal: "SIGKILL",
    });

    const termPath = path.join(metaDir, "pending-terminal.json");
    const streamPath = path.join(metaDir, "pending-stream.bin");
    const gen1TerminalBytes = fs.readFileSync(termPath);

    // Save Generation 2 (same byte length stream, different content!)
    runtime.savePendingOutput?.(metaDir, {
      batches: [[{ type: "worker.output", v: 1, actor: "worker", task_id: taskId, causation_id: "e1", idem_key: "g2", payload: { text: "gen2" } }]],
      streamBytesBase64: Buffer.from("GEN2_STREAM_PAYLOAD", "utf8").toString("base64"),
      artifactStored: false,
      artifactExpected: true,
      exitReason: "crashed",
      exitCode: null,
      signal: "SIGKILL",
    });
    const gen2TerminalBytes = fs.readFileSync(termPath);

    // Case 1: Restore Gen 1 terminal while stream & batches are at Gen 2 -> MUST be rejected as corrupt!
    fs.writeFileSync(termPath, gen1TerminalBytes);
    const mixedState = runtime.readPendingOutputState?.(metaDir);
    expect(mixedState?.status).toBe("corrupt");

    // Case 2: Restore Gen 2 terminal -> valid ok, then flip 1 byte in stream payload (same length, bad SHA-256!) -> corrupt!
    fs.writeFileSync(termPath, gen2TerminalBytes);
    const cleanState = runtime.readPendingOutputState?.(metaDir);
    expect(cleanState?.status).toBe("ok");

    const streamBuf = Buffer.from(fs.readFileSync(streamPath));
    // Flip a byte inside the payload area (past header if present, or at offset 128 / end of payload)
    const flipIdx = streamBuf.byteLength > 130 ? 129 : 0;
    streamBuf[flipIdx] = (streamBuf[flipIdx] ?? 0) ^ 0xff;
    fs.writeFileSync(streamPath, streamBuf);

    const badDigestState = runtime.readPendingOutputState?.(metaDir);
    expect(badDigestState?.status).toBe("corrupt");
  });
});
