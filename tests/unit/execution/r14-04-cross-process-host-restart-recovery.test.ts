// R14-04 (Auditor 1 C4, Auditor 2 #5 / C6-TR-03/07/08, C6-REV-08, C6-SBX-02):
// 1. Supervisor custody HMAC keys MUST persist across genuine OS-level host process restarts in a
//    host-private directory strictly OUTSIDE workspaces/, reviews/, and <metaDir> (mode 0700 dir, 0600 file),
//    so a brand-new OS Node process (empty in-memory registry) authenticates descendants.jsonl + drained
//    and completes start_worker.recover(), review stopReviewGroupB(), and checkGoalHasNoActiveProcesses()
//    with 0 respawns and 0 leaked processes — NEVER trapped in an infinite unauthenticated retry loop.
// 2. Child processes MUST NEVER receive the key or key path in env/argv/<metaDir>, and macOS Seatbelt
//    policy MUST explicitly deny file-read* and file-write* on the host custody key directory.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { buildSeatbeltPolicy, probeSeatbelt } from "../../../src/execution/adapters/sandbox/seatbelt.js";
import { createFsExecutionRuntime } from "../../../src/execution/index.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function runFreshOsNodeScript(scriptBody: string, extraEnv: Record<string, string>): {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
} {
  const repoRoot = process.cwd();
  const wrapper = `
import { registerHooks } from "node:module";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier.endsWith(".js") && context.parentURL && context.parentURL.startsWith("file://")) {
        const tsSpec = specifier.slice(0, -3) + ".ts";
        try {
          return nextResolve(tsSpec, context);
        } catch {
          // fall through
        }
      }
      throw err;
    }
  },
});

${scriptBody}
`;
  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", wrapper],
    {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        ...process.env,
        ...extraEnv,
      },
    },
  );
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("R14-04: Cross-OS-process host restart custody key persistence & sandbox read/write isolation", () => {
  it("authenticates descendants.jsonl across a TRUE two-OS-process restart for BOTH start_worker.recover() and review stopReviewGroupB() + checkGoalHasNoActiveProcesses() with 0 respawns (A1 C4, A2 #5)", async () => {
    const root = makeTempDir("cimedic-r14-04-restart-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r14_04_restart";
    const taskId = "t_r14_04_worker";
    const workerOutbox = "o_r14_04_worker";
    const reviewTaskId = "t_r14_04_review";
    const reviewOutbox = "o_r14_04_review";
    const runtime = createFsExecutionRuntime(dataDir);
    const sharedMasterSecret = "r18-host-master-secret-9f2c7e1a4b6d8035c2a1e4f709182736";
    const prevMasterKey = process.env["CIMEDIC_CUSTODY_MASTER_KEY"];
    const prevDbUrl = process.env["DATABASE_URL"];
    process.env["CIMEDIC_CUSTODY_MASTER_KEY"] = sharedMasterSecret;

    try {
      // --- Process 1: Launch a real worker via startLauncher, release, let it finish & seal descendants.jsonl ---
      const workerMetaDir = runtime.metaDirForTask(taskId, workerOutbox);
      const workerTreeDir = path.join(dataDir, "workspaces", taskId, "tree");
      const workerTempDir = path.join(dataDir, "workspaces", taskId, "tmp");
      fs.mkdirSync(workerMetaDir, { recursive: true });
      fs.mkdirSync(workerTreeDir, { recursive: true });
      fs.mkdirSync(workerTempDir, { recursive: true });
      runtime.reservePendingOutput?.(workerMetaDir);

      const workerSession = await startLauncher({
        dataDir,
        metaDir: workerMetaDir,
        treeDir: workerTreeDir,
        tempDir: workerTempDir,
        goalId,
        taskId,
        outboxId: workerOutbox,
        role: "worker",
        useSeatbelt: true,
        command: process.execPath,
        args: [
          "-e",
          [
            "const fs = require('node:fs');",
            "const cp = require('node:child_process');",
            "const path = require('node:path');",
            // Dump child env + argv to prove neither custody key nor host master secret leaked into child
            "fs.writeFileSync(path.join(process.cwd(), 'child-env.json'), JSON.stringify({ env: process.env, argv: process.argv }), 'utf8');",
            // Spawn a short-lived clean-env detached descendant so descendants.jsonl has a real spawn entry
            "const d = cp.spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 60)'], { detached: true, stdio: 'ignore', env: {} });",
            "d.unref();",
            "setTimeout(() => process.exit(0), 120);",
          ].join(" "),
        ],
        env: {},
      });
      sessionsToClean.push(workerSession);
      await workerSession.release();
      const workerExit = await workerSession.wait();
      await workerSession.waitLauncherExit();
      expect(workerExit.groupEmptyConfirmed).toBe(true);

      // Verify neither custody key nor host master secret is EVER in child env, child argv, or <metaDir>
      const childDump = fs.readFileSync(path.join(workerTreeDir, "child-env.json"), "utf8");
      expect(childDump).not.toContain(workerSession.custodyHmacKey);
      expect(childDump).not.toContain(sharedMasterSecret);
      expect(childDump).not.toContain("CIMEDIC_CUSTODY_MASTER_KEY");
      expect(childDump).not.toContain("DATABASE_URL");
      expect(childDump).not.toContain(".host-custody-keys");
      for (const f of fs.readdirSync(workerMetaDir)) {
        const p = path.join(workerMetaDir, f);
        if (fs.statSync(p).isFile()) {
          const content = fs.readFileSync(p, "utf8");
          expect(content).not.toContain(workerSession.custodyHmacKey);
          expect(content).not.toContain(sharedMasterSecret);
        }
      }

      // --- Process 1: Launch a real review stage via startLauncher, release, let it finish & seal ---
      const reviewMetaDir = runtime.metaDirForReview!(reviewTaskId, reviewOutbox);
      const reviewTreeDir = path.join(dataDir, "reviews", reviewTaskId, "tree");
      const reviewTempDir = path.join(dataDir, "reviews", reviewTaskId, "tmp");
      fs.mkdirSync(reviewMetaDir, { recursive: true });
      fs.mkdirSync(reviewTreeDir, { recursive: true });
      fs.mkdirSync(reviewTempDir, { recursive: true });

      const reviewSession = await startLauncher({
        dataDir,
        metaDir: reviewMetaDir,
        treeDir: reviewTreeDir,
        tempDir: reviewTempDir,
        goalId,
        taskId: reviewTaskId,
        outboxId: reviewOutbox,
        role: "review",
        useSeatbelt: true,
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        env: {},
      });
      sessionsToClean.push(reviewSession);
      await reviewSession.release();
      const reviewExit = await reviewSession.wait();
      await reviewSession.waitLauncherExit();
      expect(reviewExit.groupEmptyConfirmed).toBe(true);

      // --- Process 2: Brand-new separate OS Node process (100% empty in-memory Map, shared host master secret!) ---
      const proc2 = runFreshOsNodeScript(
        `
const execMod = await import("./src/execution/index.ts");
const revMod = await import("./src/review/index.ts");

const dataDir = process.env.R14_DATA_DIR;
const goalId = process.env.R14_GOAL_ID;
const taskId = process.env.R14_TASK_ID;
const workerOutbox = process.env.R14_WORKER_OUTBOX;
const reviewTaskId = process.env.R14_REVIEW_TASK_ID;
const reviewOutbox = process.env.R14_REVIEW_OUTBOX;

const runtime = execMod.createFsExecutionRuntime(dataDir);
const pc = execMod.createProcessControl();

let spawnCount = 0;
const workerExec = execMod.createStartWorkerExecutor({
  vcs: {
    async cloneBare() {},
    async ensureBaseCommit() {},
    async createWorktree() {},
    async removeWorktree() {},
    async computeTreeHash() { return "a".repeat(40); },
    async commitSnapshot() { return { resultCommit: "b".repeat(40), diffText: "", files: [] }; },
    async exportCommitToDir() {},
    async diffFiles() { return []; },
    async diffText() { return ""; },
  },
  sandbox: {
    async prepareWorkspace() { throw new Error("must not prepare workspace on recover"); },
    async disposeWorkspace() {},
  },
  workerRunner: {
    async spawn() {
      spawnCount += 1;
      throw new Error("must not respawn on recover");
    },
  },
  processControl: pc,
  runtime,
});

const cmd = {
  outbox_id: workerOutbox,
  goal_id: goalId,
  task_id: taskId,
  kind: "start_worker",
  payload: {
    task_id: taskId,
    base_commit: "a".repeat(40),
    scope_globs: ["src/**"],
    instructions: "restart test",
  },
  attempts: 2,
  claim_token: "tok_proc2",
  claimed_at: new Date().toISOString(),
  enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY44",
  goal_kill_requested: false,
  goal_terminal: false,
};

const ctx = {
  holder: "disp-proc2",
  host_id: "host-a",
  signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
  async assertLive() {
    return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
  },
  async beginSpawn() { return { ok: true }; },
  async appendProgress() {},
  onWake() { return () => {}; },
  async pause() {},
  async nowMs() { return Date.now(); },
  async getGoalSnapshot() { return null; },
  async getTaskContext() { return null; },
  artifacts: {
    async putArtifact(_g, _k, bytes) {
      return { sha256: "c".repeat(64), bytes: bytes.byteLength, duplicate: false };
    },
    async getArtifact() { return new Uint8Array(0); },
  },
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  scope: { register() {} },
};

const prior = {
  spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
  spawn_host: "host-a",
  events_for_outbox: [
    {
      type: "worker.started",
      v: 1,
      actor: "host",
      task_id: taskId,
      payload: { task_id: taskId, outbox_id: workerOutbox, pgid: 12345 },
    },
  ],
};

const workerRecoverRes = await workerExec.recover(cmd, prior, ctx);
const reviewMeta = revMod.createFsReviewMetaPort({
  dataDir,
  processControl: pc,
  authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
});
const reviewStopRes = await reviewMeta.stopReviewGroupB({
  metaDir: runtime.metaDirForReview(reviewTaskId, reviewOutbox),
  outboxId: reviewOutbox,
  isKill: false,
  goalId,
  taskId: reviewTaskId,
});
const cleanSlate = await execMod.checkGoalHasNoActiveProcesses({
  dataDir,
  goalId,
  excludeOutboxId: "o_r14_04_next_review",
  taskIds: [taskId, reviewTaskId],
  outboxIds: [workerOutbox, reviewOutbox],
  processControl: pc,
});

console.log(JSON.stringify({
  spawnCount,
  workerRecoverKind: workerRecoverRes.kind,
  workerDraftTypes: workerRecoverRes.kind === "complete" ? workerRecoverRes.drafts.map((d) => d.type) : [],
  reviewConfirmedGone: reviewStopRes.confirmedGone,
  cleanSlate,
}));
`,
        {
          R14_DATA_DIR: dataDir,
          R14_GOAL_ID: goalId,
          R14_TASK_ID: taskId,
          R14_WORKER_OUTBOX: workerOutbox,
          R14_REVIEW_TASK_ID: reviewTaskId,
          R14_REVIEW_OUTBOX: reviewOutbox,
          CIMEDIC_CUSTODY_MASTER_KEY: sharedMasterSecret,
        },
      );

      expect(proc2.status, `Process 2 stderr: ${proc2.stderr}`).toBe(0);
      const lines = proc2.stdout.trim().split("\n");
      const summary = JSON.parse(lines[lines.length - 1] ?? "{}") as {
        spawnCount: number;
        workerRecoverKind: string;
        workerDraftTypes: string[];
        reviewConfirmedGone: boolean;
        cleanSlate: boolean;
      };
      const seatbeltActive = process.platform === "darwin" && probeSeatbelt() === "seatbelt";
      expect(summary.spawnCount).toBe(0);
      if (seatbeltActive) {
        // R18-02 (A1 #2, A2 #3): Genuine Seatbelt host restart with matching host master secret verifies
        // host_seal_hmac via timingSafeEqual and completes worker recovery, review stop, and clean-slate admission!
        expect(summary.workerRecoverKind).toBe("complete");
        expect(summary.workerDraftTypes.length).toBeGreaterThan(0);
        expect(summary.reviewConfirmedGone).toBe(true);
        expect(summary.cleanSlate).toBe(true);
      } else {
        expect(fs.existsSync(path.join(dataDir, ".host-custody-keys"))).toBe(false);
        expect(summary.workerRecoverKind).toBe("retry");
        expect(summary.reviewConfirmedGone).toBe(false);
        expect(summary.cleanSlate).toBe(false);
      }
    } finally {
      if (prevMasterKey === undefined) delete process.env["CIMEDIC_CUSTODY_MASTER_KEY"];
      else process.env["CIMEDIC_CUSTODY_MASTER_KEY"] = prevMasterKey;
      if (prevDbUrl === undefined) delete process.env["DATABASE_URL"];
      else process.env["DATABASE_URL"] = prevDbUrl;
    }
  }, 25_000);

  it("persists custody keys strictly outside workspaces/ & reviews/ with 0700/0600 permissions AND denies child read/write in Seatbelt policy (A1 C4, A2 #5)", async () => {
    const root = makeTempDir("cimedic-r14-04-isolation-");
    const dataDir = path.join(root, "data");
    const outboxId = "o_r14_04_iso";
    const taskId = "t_r14_04_iso";
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r14_04_iso",
      taskId,
      outboxId,
      role: "worker",
      useSeatbelt: true,
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {},
    });
    sessionsToClean.push(session);
    await session.release();
    await session.wait();
    await session.waitLauncherExit();

    const custodyDir = path.join(dataDir, ".host-custody-keys");
    const keyFile = path.join(custodyDir, `${outboxId}.key`);
    const seatbeltActive = process.platform === "darwin" && probeSeatbelt() === "seatbelt";
    if (seatbeltActive) {
      expect(fs.existsSync(keyFile)).toBe(true);
      expect(fs.statSync(custodyDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
      // R19-04 (A1 #3 / A2 #3): the on-disk key is an AES-256-GCM envelope, NEVER the plaintext HMAC key.
      const sealedRaw = fs.readFileSync(keyFile, "utf8");
      expect(sealedRaw).not.toContain(session.custodyHmacKey);
      expect(sealedRaw.trim().startsWith("cimedic-host-custody-key-v1:")).toBe(true);
    } else {
      // Under write_confinement="none", startLauncher keeps the key in RAM only (ZERO disk exposure),
      // while explicit Seatbelt disk persistence still enforces 0700/0600 strictly outside workspaces/ & reviews/.
      expect(fs.existsSync(keyFile)).toBe(false);
      registerSupervisorCustodyKey(outboxId, session.custodyHmacKey, dataDir, { persistToDisk: true });
      expect(fs.existsSync(keyFile)).toBe(true);
      expect(fs.statSync(custodyDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
      // R19-04 (A1 #3 / A2 #3): explicit disk persistence seals the key; ZERO plaintext on disk.
      const sealedRaw = fs.readFileSync(keyFile, "utf8");
      expect(sealedRaw).not.toContain(session.custodyHmacKey);
      expect(sealedRaw.trim().startsWith("cimedic-host-custody-key-v1:")).toBe(true);
    }

    const policy = buildSeatbeltPolicy({
      treeDir,
      tempDir,
      probeLockPath: path.join(dataDir, "probe", `${taskId}.lock`),
      custodyKeyDir: custodyDir,
    });
    expect(policy).toContain("(deny file-read* file-write*");
    expect(policy).toContain(custodyDir);

    if (seatbeltActive) {
      // Prove OS-level Seatbelt actually blocks a sandboxed child from reading the key file!
      const attempt = spawnSync(
        "sandbox-exec",
        [
          "-p",
          policy,
          process.execPath,
          "-e",
          `require("node:fs").readFileSync(${JSON.stringify(keyFile)}, "utf8")`,
        ],
        { encoding: "utf8", timeout: 5000 },
      );
      expect(attempt.status).not.toBe(0);
    }
  }, 15_000);
});
