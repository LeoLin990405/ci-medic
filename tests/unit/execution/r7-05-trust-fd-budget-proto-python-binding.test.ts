// R7-05 (A2 C4, C5, C6 + A1 Imp-2, Imp-3):
// 1. fixture-trust.ts verifies fixtures/ and <fixture> realpaths & non-symlink ancestors BEFORE opening any file,
//    opens strictly via O_RDONLY|O_NOFOLLOW|O_NONBLOCK + fstat regular-file & <= 1 MiB check (0 opens on outside paths).
// 2. assertLive({ lock: true }) supports budgetExhausted?: boolean; when true at pre-go locked check,
//    start_worker refuses go (0 execs), stops waiting launcher cleanly, and completes without executing worker.
// 3. output-translator.ts preserves own "__proto__" key via Object.defineProperty so JCS tool_signature matches
//    independent RFC 8785 vector and never collides with {}.
// 4. preflightSandbox resolves & returns a verified absolute python_binary (rejecting relative PATH lookup)
//    and launcher.js reuses that exact verified pythonBinary across probe-lock flock, exec-shim, and watchdog.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { preflightSandbox } from "../../../src/execution/adapters/preflight.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import {
  createDefaultFixtureMockModeResolver,
  createDefaultManifestTrustVerifier,
} from "../../../src/execution/adapters/runtime/fixture-trust.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { computeToolSignatureFromLine } from "../../../src/execution/adapters/worker/output-translator.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type {
  ClaimedCommand,
  ExecContext,
  GoalSnapshot,
} from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import type { WorkerRunner } from "../../../src/execution/ports/worker-runner.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function sha256Hex(data: string | Uint8Array): string {
  return (createHash("sha256") as unknown as {
    update(d: string | Uint8Array): { digest(e: "hex"): string };
  })
    .update(data)
    .digest("hex");
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R7-05: Confined fixture-trust FD reads, pre-go budgetExhausted, __proto__ JCS preservation, and Python path binding", () => {
  it("fixture-trust.ts verifies directory realpaths & non-symlink ancestors BEFORE opening files, enforces 1 MiB FD read limit, and makes 0 open/readFileSync calls on outside-root symlinked parent paths", async () => {
    const root = makeTempDir("cimedic-r7-05-trust-");
    const repoRoot = path.join(root, "repo");
    const fixturesRoot = path.join(repoRoot, "fixtures");
    const fixtureDir = path.join(fixturesRoot, "shop");
    const outsideDir = path.join(root, "outside-secret-dir");
    fs.mkdirSync(fixtureDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const outsideMockFile = path.join(outsideDir, "escaped-mock.json");
    fs.writeFileSync(outsideMockFile, JSON.stringify({ mode: "noop", patch: "p.diff" }), "utf8");
    // Symlink a parent directory inside the fixture to outsideDir (leaf file is a regular file!)
    fs.symlinkSync(outsideDir, path.join(fixtureDir, "mocks"));

    const manifestObj = {
      name: "shop",
      scenarios: [
        {
          id: "off-by-one",
          base_commit: "a".repeat(40),
          mock: "mocks/escaped-mock.json",
          acceptance: { command_id: "test", argv: ["node", "--test"] },
        },
      ],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj), "utf8");
    const manifestSha = sha256Hex(manifestBytes);
    fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

    const lockPath = path.join(fixturesRoot, "TRUSTED.lock");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        entries: [
          {
            name: "shop",
            manifest_sha256: manifestSha,
            scenarios: [{ id: "off-by-one", base_commit: "a".repeat(40), base_tree: "b".repeat(40) }],
          },
        ],
      }),
      "utf8",
    );

    const goal: GoalSnapshot = {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FC1",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: "a".repeat(40),
        allowed_scope: ["src/**"],
        manifest_sha256: manifestSha,
      },
      acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const openSpy = vi.spyOn(fs, "openSync");
    const readFileSpy = vi.spyOn(fs, "readFileSync");

    const verifyManifest = createDefaultManifestTrustVerifier({
      repoRoot,
      fixturesRoot,
      trustedLockPath: lockPath,
    });
    const res = await verifyManifest(goal, "a".repeat(40), "fixture");
    expect(res.ok).toBe(false);

    const resolveMock = createDefaultFixtureMockModeResolver({
      repoRoot,
      fixturesRoot,
      trustedLockPath: lockPath,
    });
    const mockMode = await resolveMock(goal, {
      outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FC1",
      goal_id: goal.goal_id,
      task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FC1",
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
      attempts: 1,
      claim_token: "tok",
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FC0",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    });
    expect(mockMode).toBeNull();

    // CRITICAL (A2 C4): ZERO openSync or readFileSync calls may ever touch escaped-mock.json or outside-secret-dir!
    const badOpens = openSpy.mock.calls.filter(
      (c) => String(c[0]).includes("escaped-mock.json") || String(c[0]).includes("outside-secret-dir"),
    );
    const badReads = readFileSpy.mock.calls.filter(
      (c) => String(c[0]).includes("escaped-mock.json") || String(c[0]).includes("outside-secret-dir"),
    );
    expect(badOpens).toHaveLength(0);
    expect(badReads).toHaveLength(0);

    // Also verify > 1 MiB manifest file is rejected without full readFileSync!
    const bigDir = path.join(fixturesRoot, "big");
    fs.mkdirSync(bigDir, { recursive: true });
    const bigManifest = path.join(bigDir, "cimedic.json");
    const bigFd = fs.openSync(bigManifest, "w", 0o600);
    fs.ftruncateSync(bigFd, 2 * 1024 * 1024);
    fs.closeSync(bigFd);
    const bigSha = "f".repeat(64);
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ entries: [{ name: "big", manifest_sha256: bigSha, scenarios: [] }] }),
      "utf8",
    );
    readFileSpy.mockClear();
    const bigRes = await verifyManifest(
      { ...goal, target: { ...goal.target, fixture: "big", manifest_sha256: bigSha } },
      "a".repeat(40),
      "fixture",
    );
    expect(bigRes.ok).toBe(false);
    expect(readFileSpy.mock.calls.filter((c) => String(c[0]).includes("big/cimedic.json"))).toHaveLength(0);
  });

  it("start_worker refuses go (0 release/execs) and stops waiting launcher cleanly when locked assertLive({ lock: true }) reports budgetExhausted: true", async () => {
    const dataDir = makeTempDir("cimedic-r7-05-budget-");
    const vcs: Vcs = {
      async initIntegrationRepo() {},
      async listTree() { return []; },
      async exportTree() {},
      async computeTreeHash() { return "0".repeat(40); },
      async hashFileNoWrite() { return "0".repeat(40); },
      async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
      async diffNames() { return []; },
      async diffText() { return ""; },
      async countObjects() { return 0; },
    };
    const runtime = createFsExecutionRuntime(dataDir, vcs);
    const pc: ProcessControl = {
      async scanByOutbox() { return []; },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
    };
    const sandbox: Sandbox = {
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

    let releaseCalls = 0;
    let stopGraceCalled: number | null = null;
    let disposeCalls = 0;
    const runner: WorkerRunner = {
      async start() {
        return {
          handle: {
            pgid: 91200,
            launcherPid: 91199,
            leaderStart: "1764200000.000123",
            async release() { releaseCalls += 1; },
            async stop(graceMs) { stopGraceCalled = graceMs; return true; },
            async shortenGrace() { return true; },
            wait: () => new Promise(() => {}),
          },
          async dispose() { disposeCalls += 1; },
        };
      },
    };

    const executor = createStartWorkerExecutor({
      sandbox,
      vcs,
      runner,
      processControl: pc,
      runtime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    const goal: GoalSnapshot = {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FC2",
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
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };
    const cmd: ClaimedCommand = {
      outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FC2",
      goal_id: goal.goal_id,
      task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FC2",
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
      attempts: 1,
      claim_token: "tok_b",
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FC0",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const ctx: ExecContext = {
      holder: "disp",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive(opts) {
        if (opts?.lock) {
          // Budget became exhausted AFTER beginSpawn and BEFORE final locked pre-go recheck!
          return {
            live: true,
            kill_requested: false,
            goal_terminal: false,
            stop_requested: false,
            budgetExhausted: true,
          };
        }
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await executor.execute(cmd, ctx);
    expect(releaseCalls).toBe(0);
    expect(stopGraceCalled).toBe(0);
    expect(disposeCalls).toBeGreaterThanOrEqual(1);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts.map((d) => d.type)).toEqual(["worker.exited"]);
      expect(res.drafts[0]?.payload["reason"]).toBe("cancelled");
      expect(String(res.drafts[0]?.payload["detail"] ?? "")).toMatch(/budget/i);
    }
  });

  it('output-translator.ts preserves own "__proto__" key through redaction and produces distinct RFC 8785 JCS tool_signature matching independent SHA-256 vector', () => {
    const lineProto = '{"type":"tool_call","tool":"edit","input":{"__proto__":{"x":1}}}';
    const lineEmpty = '{"type":"tool_call","tool":"edit","input":{}}';

    const sigProto = computeToolSignatureFromLine(lineProto);
    const sigEmpty = computeToolSignatureFromLine(lineEmpty);

    const expectedProtoSig = sha256Hex('edit\n{"__proto__":{"x":1}}');
    const expectedEmptySig = sha256Hex("edit\n{}");

    expect(sigEmpty).toBe(expectedEmptySig);
    expect(sigProto).toBe(expectedProtoSig);
    expect(sigProto).not.toBe(sigEmpty);

    // Also verify secret inside __proto__ value is redacted while keeping __proto__ key in JCS!
    const secretVal = "my-top-secret-token-r705";
    const lineProtoSecret = JSON.stringify({
      type: "tool_call",
      tool: "edit",
      input: JSON.parse(`{"__proto__":{"secret":"${secretVal}"}}`),
    });
    const sigRedacted = computeToolSignatureFromLine(lineProtoSecret, [secretVal]);
    const sigRedactedRaw = sha256Hex(`edit\n{"__proto__":{"secret":"${secretVal}"}}`);
    expect(sigRedacted).not.toBeNull();
    expect(sigRedacted).not.toBe(sigEmpty);
    expect(sigRedacted).not.toBe(sigRedactedRaw);
  });

  it("preflightSandbox rejects relative pythonBinary, returns verified absolute python_binary, and binds it through launcher.js probe-lock & exec-shim paths", async () => {
    const root = makeTempDir("cimedic-r7-05-py-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    // 1. Relative pythonBinary (relying on PATH lookup) MUST be rejected by preflightSandbox
    const relRes = preflightSandbox("worktree", { dataDir, pythonBinary: "python3" });
    expect(relRes.ok).toBe(false);
    if (!relRes.ok) {
      expect(relRes.reason).toMatch(/absolute/i);
    }

    // 2. Valid absolute pythonBinary succeeds and surfaces exact verified python_binary
    const absRes = preflightSandbox("worktree", { dataDir, pythonBinary: "/usr/bin/python3", requireSeatbelt: false } as Parameters<typeof preflightSandbox>[1]);
    expect(absRes.ok).toBe(true);
    if (absRes.ok) {
      expect((absRes as { python_binary?: string }).python_binary).toBe("/usr/bin/python3");
    }

    // 3. Passing verified absolute custom wrapper pythonBinary to launcher.js with chaosProbe=true
    //    MUST bind acquireKernelFlockOnFd and EXEC_SHIM_PROBE_PY to that exact pythonBinary!
    const traceFile = path.join(root, "py-invocations.log");
    const wrapperPy = path.join(root, "verified-python3.sh");
    fs.writeFileSync(
      wrapperPy,
      `#!/bin/sh
echo "CALLED:$1" >> "${traceFile}"
exec /usr/bin/python3 "$@"
`,
      { mode: 0o755 },
    );

    const metaDir = path.join(dataDir, "workspaces", "t_py", ".cimedic", "o_py");
    const treeDir = path.join(dataDir, "workspaces", "t_py", "tree");
    const tempDir = path.join(dataDir, "workspaces", "t_py", "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r7_05_py",
      taskId: "t_py",
      outboxId: "o_py",
      role: "worker",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      chaosProbe: true,
      pythonBinary: wrapperPy,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);
    await session.release();
    const exitInfo = await session.wait();
    expect(exitInfo.exitCode).toBe(0);

    // At least 3 invocations must have gone through wrapperPy: launcher_start + acquireKernelFlockOnFd + EXEC_SHIM_PROBE_PY!
    const traceLines = fs.existsSync(traceFile)
      ? fs.readFileSync(traceFile, "utf8").trim().split("\n").filter(Boolean)
      : [];
    expect(traceLines.length).toBeGreaterThanOrEqual(3);
  }, 10000);
});
