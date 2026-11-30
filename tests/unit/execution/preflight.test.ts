// D9 unit tests: preflightSandbox, public entry wiring (execution/index.ts, review/index.ts),
// R19 fresh review copy test-file replacement, held R44 stubs, and testing.ts pause hooks.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const PREFLIGHT_MOD = "src/execution/adapters/preflight.ts";
const EXEC_INDEX_MOD = "src/execution/index.ts";
const REV_INDEX_MOD = "src/review/index.ts";
const REV_COPY_MOD = "src/review/adapters/runtime/fs-review-copy.ts";
const EXEC_TEST_MOD = "src/execution/testing.ts";
const REV_TEST_MOD = "src/review/testing.ts";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("preflightSandbox, public entries, R19 review copy preparer, and pause hooks (D9)", () => {
  it("preflightSandbox('container') returns { ok: false, reason: 'sandbox_unavailable' }", async () => {
    const preflightSandbox = await importOrFail<
      (kind: "worktree" | "container", cfg: { dataDir: string }) => { ok: boolean; reason?: string }
    >(PREFLIGHT_MOD, "preflightSandbox");

    const res = preflightSandbox("container", { dataDir: makeTmpDir("cimedic-d9-pf-") });
    expect(res).toEqual({ ok: false, reason: "sandbox_unavailable" });
  });

  it("preflightSandbox('worktree') validates git, launcher, TRUSTED.lock, writable dataDir, reports write_confinement, and omits worker_cli", async () => {
    const preflightSandbox = await importOrFail<
      (
        kind: "worktree" | "container",
        cfg: { dataDir: string; trustedLockPath?: string; requireSeatbelt?: boolean },
      ) => Record<string, unknown>
    >(PREFLIGHT_MOD, "preflightSandbox");

    const dir = makeTmpDir("cimedic-d9-pf-ok-");
    const lockPath = path.join(dir, "TRUSTED.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ fixtures: [] }));

    const res = preflightSandbox("worktree", { dataDir: dir, trustedLockPath: lockPath, requireSeatbelt: false });
    expect(res["ok"]).toBe(true);
    expect(["seatbelt", "none"]).toContain(res["write_confinement"]);
    expect("worker_cli" in res).toBe(false);
  });

  it("preflightSandbox('worktree') fails cleanly when TRUSTED.lock is missing", async () => {
    const preflightSandbox = await importOrFail<
      (
        kind: "worktree" | "container",
        cfg: { dataDir: string; trustedLockPath?: string },
      ) => { ok: boolean; reason?: string }
    >(PREFLIGHT_MOD, "preflightSandbox");

    const dir = makeTmpDir("cimedic-d9-pf-bad-");
    const res = preflightSandbox("worktree", {
      dataDir: dir,
      trustedLockPath: path.join(dir, "missing-TRUSTED.lock"),
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("TRUSTED.lock");
  });

  it("src/execution/index.ts exports createExecutionExecutors, readLifecycle, preflightSandbox, and held R44 stubs", async () => {
    const createExecutionExecutors = await importOrFail<
      (deps: { dataDir: string }) => { start_worker: { kind: string }; stop_worker: { kind: string } }
    >(EXEC_INDEX_MOD, "createExecutionExecutors");
    const readLifecycle = await importOrFail<
      (goalId: string, opts?: { task_id?: string; dataDir?: string }) => unknown[]
    >(EXEC_INDEX_MOD, "readLifecycle");
    const runCommandInSandbox = await importOrFail<
      (req: Record<string, unknown>) => Promise<{ ok: boolean; code?: string; reason?: string }>
    >(EXEC_INDEX_MOD, "runCommandInSandbox");
    const runTrustedCommand = await importOrFail<
      (req: Record<string, unknown>) => Promise<unknown>
    >(EXEC_INDEX_MOD, "runTrustedCommand");

    const dataDir = makeTmpDir("cimedic-d9-idx-");
    const executors = createExecutionExecutors({ dataDir });
    expect(executors.start_worker.kind).toBe("start_worker");
    expect(executors.stop_worker.kind).toBe("stop_worker");
    expect(readLifecycle("g_empty", { dataDir })).toEqual([]);

    // C6-REV-11a [d]: container returns sandbox_unavailable / container_not_implemented
    const containerRes = await runCommandInSandbox({ sandbox: "container" });
    expect(containerRes).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "container_not_implemented",
    });

    // R4-6 (A1-#6 / C6-SBX-02a[h]): missing lock entry is rejected structurally BEFORE reaching HeldSpecError
    expect(await runTrustedCommand({})).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "missing_lock_entry",
    });
  });

  it("C6-REV-05a [e] & R19: createFsReviewCopyPreparer exports fresh base/head copies and replaces head test_globs from base (delete then copy)", async () => {
    const createFsReviewCopyPreparer = await importOrFail<
      (cfg: { dataDir: string }) => {
        prepareCopies(params: {
          goalId: string;
          taskId: string;
          outboxId: string;
          baseCommit: string;
          headCommit: string;
        }): Promise<{
          baseDir: string;
          headDir: string;
          changedPaths: string[];
          testFilesReplacedFromBase: boolean;
          dispose(): Promise<void>;
        }>;
      }
    >(REV_COPY_MOD, "createFsReviewCopyPreparer");
    const createReviewExecutor = await importOrFail<
      (deps: Record<string, unknown>) => { kind: string }
    >(REV_INDEX_MOD, "createReviewExecutor");
    expect(typeof createReviewExecutor).toBe("function");

    const dataDir = makeTmpDir("cimedic-d9-rev-");
    const repoDir = path.join(dataDir, "repos", "g_r19.git");
    const srcDir = makeTmpDir("cimedic-d9-src-");
    const gitEnv = {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "T",
      GIT_AUTHOR_EMAIL: "t@local",
      GIT_COMMITTER_NAME: "T",
      GIT_COMMITTER_EMAIL: "t@local",
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    };
    spawnSync("git", ["init", "--quiet"], { cwd: srcDir, env: gitEnv });
    fs.mkdirSync(path.join(srcDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(srcDir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(srcDir, "src", "a.ts"), "export const v = 1;\n");
    fs.writeFileSync(path.join(srcDir, "tests", "a.test.ts"), "BASE_TEST_CONTENT\n");
    spawnSync("git", ["add", "-A"], { cwd: srcDir, env: gitEnv });
    spawnSync("git", ["commit", "-m", "base"], { cwd: srcDir, env: gitEnv });
    const baseCommit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: srcDir, encoding: "utf8", env: gitEnv }).stdout.trim();

    // Candidate tampers with tests/a.test.ts AND adds tests/sneaky.test.ts
    fs.writeFileSync(path.join(srcDir, "src", "a.ts"), "export const v = 2;\n");
    fs.writeFileSync(path.join(srcDir, "tests", "a.test.ts"), "TAMPERED_TEST_CONTENT\n");
    fs.writeFileSync(path.join(srcDir, "tests", "sneaky.test.ts"), "SNEAKY_TEST\n");
    spawnSync("git", ["add", "-A"], { cwd: srcDir, env: gitEnv });
    spawnSync("git", ["commit", "-m", "head"], { cwd: srcDir, env: gitEnv });
    const headCommit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: srcDir, encoding: "utf8", env: gitEnv }).stdout.trim();

    // Clone bare into <dataDir>/repos/g_r19.git
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    spawnSync("git", ["clone", "--bare", "--quiet", srcDir, repoDir], { env: gitEnv });

    const preparer = createFsReviewCopyPreparer({ dataDir });
    const copies = await preparer.prepareCopies({
      goalId: "g_r19",
      taskId: "t_r19",
      outboxId: "cmd_r19",
      baseCommit,
      headCommit,
    });

    expect(copies.testFilesReplacedFromBase).toBe(true);
    // Head copy has candidate's src/a.ts, base's tests/a.test.ts byte-for-byte, and sneaky.test.ts DELETED!
    expect(fs.readFileSync(path.join(copies.headDir, "src", "a.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(fs.readFileSync(path.join(copies.headDir, "tests", "a.test.ts"), "utf8")).toBe("BASE_TEST_CONTENT\n");
    expect(fs.existsSync(path.join(copies.headDir, "tests", "sneaky.test.ts"))).toBe(false);
    expect(copies.changedPaths).toContain("tests/a.test.ts");
    expect(copies.changedPaths).toContain("tests/sneaky.test.ts");

    await copies.dispose();
    expect(fs.existsSync(copies.headDir)).toBe(false);
  });

  it("execution/testing.ts and review/testing.ts expose C6 pause points and file-based pause/release helper", async () => {
    const EXECUTION_PAUSE_POINTS = await importOrFail<readonly string[]>(EXEC_TEST_MOD, "EXECUTION_PAUSE_POINTS");
    const createPauseController = await importOrFail<
      (dir: string) => {
        waitAt(point: string, timeoutMs?: number): Promise<boolean>;
        release(point: string): void;
        isReached(point: string): boolean;
      }
    >(EXEC_TEST_MOD, "createPauseController");
    const REVIEW_PAUSE_POINTS = await importOrFail<readonly string[]>(REV_TEST_MOD, "REVIEW_PAUSE_POINTS");

    expect(EXECUTION_PAUSE_POINTS).toContain("worker.after_started");
    expect(EXECUTION_PAUSE_POINTS).toContain("stop.after_read_records");
    expect(EXECUTION_PAUSE_POINTS).toContain("launcher.after_pid_record");
    expect(REVIEW_PAUSE_POINTS).toContain("review.after_started");
    expect(REVIEW_PAUSE_POINTS).toContain("review.after_base_run");

    const pauseDir = makeTmpDir("cimedic-d9-pause-");
    const ctrl = createPauseController(pauseDir);
    const waiting = ctrl.waitAt("worker.after_started", 2000);
    await new Promise((r) => setTimeout(r, 40));
    expect(ctrl.isReached("worker.after_started")).toBe(true);
    ctrl.release("worker.after_started");
    expect(await waiting).toBe(true);
  });
});
