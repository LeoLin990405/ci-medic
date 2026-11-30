// R12-01 (A1 C1, C2, C3; A2 #1, #2; A1/A2 Imp #1):
// 1. Parallel direct-SIGKILL handover re-read of review.pid after Group A ESRCH -> kills newly written head pgid_B to ESRCH.
// 2. Kernel-anchored descendant custody & reap across detached clean-env ({ env: {} }) spawns on exit & cancel; preserve temp dataDir on unconfirmed cleanup.
// 3. Strict Group B signal attribution: EOF-only shim close before release (no blind -pgid SIGKILL on leader_start failure) & no unreadable-env Darwin bypass.
// 4. Unified monotonic deadline across review reclaim, stopAndConfirmGroupB, and watchdog.mjs (immune to Date.now() jumps, zero overrun past 0 remaining) + durable fsync on standalone signal audit.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createFsExecutionRuntime,
  createProcessControl,
  stopAndConfirmGroupB,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
} from "../../../src/execution/index.js";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createDefaultSystemOps } from "../../../src/execution/adapters/process/process-control.js";
import {
  computeIdsSha256,
  createReviewExecutors,
  createTapParser,
  type RunReviewPayload,
} from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const pidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function chmodWritableRecursive(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      fs.chmodSync(dir, 0o700);
      for (const name of fs.readdirSync(dir)) {
        chmodWritableRecursive(path.join(dir, name));
      }
    } else if (st.isFile()) {
      fs.chmodSync(dir, 0o600);
    }
  } catch {
    // ignore cleanup races
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of pidsToKill.splice(0)) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    chmodWritableRecursive(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R12-01",
  GIT_AUTHOR_EMAIL: "r12-01@local",
  GIT_COMMITTER_NAME: "R12-01",
  GIT_COMMITTER_EMAIL: "r12-01@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function buildCleanEnvSurvivorFixture(mode: "head_clean_env_exit" | "base_clean_env_cancel") {
  const root = makeTempDir(`cimedic-r12-01-${mode}-`);
  const repoRoot = path.join(root, "repo");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  const dataDir = path.join(root, "data");
  const srcRepo = path.join(root, "src-repo");
  const survivorPidFile = path.join(root, "clean-env-survivor.pid");

  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, "tests"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "diff --git a/a b/a\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");

  // Spawn a detached descendant in a NEW process group with WIPED env ({}) — ZERO CIMEDIC_OUTBOX_ID!
  const testScript = [
    'import { spawn } from "node:child_process";',
    'import fs from "node:fs";',
    'import { fixed } from "../src/val.mjs";',
    "const ok = fixed === true;",
    mode === "head_clean_env_exit"
      ? [
          "if (ok) {",
          '  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: {} });',
          `  fs.writeFileSync(${JSON.stringify(`${survivorPidFile}.tmp`)}, String(child.pid), "utf8");`,
          `  fs.renameSync(${JSON.stringify(`${survivorPidFile}.tmp`)}, ${JSON.stringify(survivorPidFile)});`,
          "  child.unref();",
          "}",
        ].join("\n")
      : [
          "if (!ok) {",
          '  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: {} });',
          `  fs.writeFileSync(${JSON.stringify(`${survivorPidFile}.tmp`)}, String(child.pid), "utf8");`,
          `  fs.renameSync(${JSON.stringify(`${survivorPidFile}.tmp`)}, ${JSON.stringify(survivorPidFile)});`,
          "  child.unref();",
          "  setInterval(() => {}, 1000);",
          "}",
        ].join("\n"),
    'console.log("TAP version 13");',
    'console.log("# Subtest: tests/run.test.mjs");',
    'console.log(ok ? "    ok 1 - adds" : "    not ok 1 - adds");',
    'console.log("    1..1");',
    'console.log(ok ? "ok 1 - tests/run.test.mjs" : "not ok 1 - tests/run.test.mjs");',
    'console.log("1..1");',
    'console.log("# tests 1");',
    'console.log("# suites 0");',
    'console.log(ok ? "# pass 1" : "# pass 0");',
    'console.log(ok ? "# fail 0" : "# fail 1");',
    'console.log("# cancelled 0");',
    'console.log("# skipped 0");',
    'console.log("# todo 0");',
    mode === "head_clean_env_exit" ? "process.exit(ok ? 0 : 1);" : "if (ok) process.exit(0);",
    "",
  ].join("\n");

  fs.writeFileSync(path.join(srcRepo, "src", "val.mjs"), "export const fixed = false;\n", "utf8");
  fs.writeFileSync(path.join(srcRepo, "tests", "run.test.mjs"), testScript, "utf8");
  runGit(srcRepo, ["init", "--quiet"]);
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "base"]);
  const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const baseTree = computeDirectoryTreeHashSync(srcRepo);

  fs.writeFileSync(path.join(srcRepo, "src", "val.mjs"), "export const fixed = true;\n", "utf8");
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "head"]);
  const headCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const headTree = computeDirectoryTreeHashSync(srcRepo);

  const goalId = mode === "head_clean_env_exit" ? "g_01JABCDEFGHJKMNPQRSTVWXY61" : "g_01JABCDEFGHJKMNPQRSTVWXY62";
  const taskId = mode === "head_clean_env_exit" ? "t_01JABCDEFGHJKMNPQRSTVWXY61" : "t_01JABCDEFGHJKMNPQRSTVWXY62";
  const outboxId = mode === "head_clean_env_exit" ? "o_01JABCDEFGHJKMNPQRSTVWXY61" : "o_01JABCDEFGHJKMNPQRSTVWXY62";

  const bareRepo = path.join(dataDir, "repos", `${goalId}.git`);
  fs.mkdirSync(path.dirname(bareRepo), { recursive: true });
  runGit(root, ["clone", "--bare", "--quiet", srcRepo, bareRepo]);

  const tapParser = createTapParser();
  const baseIdsSha = computeIdsSha256(
    tapParser.parse(
      "TAP version 13\n# Subtest: tests/run.test.mjs\n    not ok 1 - adds\n    1..1\nnot ok 1 - tests/run.test.mjs\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n",
      1,
    ).tests,
  );
  const headIdsSha = computeIdsSha256(
    tapParser.parse(
      "TAP version 13\n# Subtest: tests/run.test.mjs\n    ok 1 - adds\n    1..1\nok 1 - tests/run.test.mjs\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n",
      0,
    ).tests,
  );

  const argv = [process.execPath, "tests/run.test.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestBytes = Buffer.from(
    JSON.stringify({
      name: "shop",
      allowed_scope: ["src/**"],
      test_globs: ["tests/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [{ id: "s1", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
    }),
    "utf8",
  );
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);
  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  fs.writeFileSync(
    trustedLockPath,
    JSON.stringify({
      entries: [
        {
          name: "shop",
          manifest_sha256: manifestSha256,
          scenarios: [
            {
              id: "s1",
              base_commit: baseCommit,
              base_tree: baseTree,
              trusted_trees: [headTree],
              expected: {
                [baseTree]: { ids_sha256: baseIdsSha, all_ok: false },
                [headTree]: { ids_sha256: headIdsSha, all_ok: true },
              },
            },
          ],
        },
      ],
    }),
    "utf8",
  );

  const goal: GoalSnapshot = {
    goal_id: goalId,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "s1",
      base_commit: baseCommit,
      allowed_scope: ["src/**"],
      manifest_sha256: manifestSha256,
    },
    acceptance: { command_id: "test", argv_sha256: argvSha256 },
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4194304 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };

  return { root, repoRoot, fixturesRoot, trustedLockPath, dataDir, goalId, taskId, outboxId, baseCommit, headCommit, survivorPidFile, goal };
}

describe("R12-01: Handover review.pid re-read, kernel-anchored descendant custody/reap, strict signal attribution, and monotonic stop budgets", () => {
  it("re-reads review.pid after Group A exits on parallel direct-SIGKILL handover and terminates the newly written head pgid_B to kernel ESRCH within <1000ms (A2 #1)", async () => {
    const outboxId = "o_r12_01_handover";
    const ops = createDefaultSystemOps();
    const pc = createProcessControl();

    // 1. Spawn a real Group A process with `--outbox <outboxId>`
    const procA = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--outbox", outboxId], {
      detached: true,
      stdio: "ignore",
    });
    const pgidA = procA.pid!;
    pidsToKill.push(pgidA);

    // 2. Spawn a real NEW head Group B process with CIMEDIC_OUTBOX_ID (written to review.pid during handover!)
    const procHeadB = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CIMEDIC_OUTBOX_ID: outboxId },
    });
    const pgidHeadB = procHeadB.pid!;
    pidsToKill.push(pgidHeadB);

    await new Promise((r) => setTimeout(r, 100));
    const startA = (await ops.readProcStartTime?.(pgidA)) ?? "";
    const startHeadB = (await ops.readProcStartTime?.(pgidHeadB)) ?? "";
    expect(startA.length).toBeGreaterThan(0);
    expect(startHeadB.length).toBeGreaterThan(0);

    // Initial pidRecord points to stale EXITED base pgid_B (distinct from pgidHeadB);
    // rereadPidRecord returns the NEW head review.pid written right before Group A was killed!
    const staleBasePgid = 999991;
    const signaledPgids: number[] = [];
    const t0 = performance.now();
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId,
      launcherRecord: {
        launcher_pid: pgidA,
        launcher_start: startA,
        pgid_A: pgidA,
        outbox_id: outboxId,
      },
      pidRecord: {
        pgid_B: staleBasePgid,
        leader_pid: staleBasePgid,
        leader_start: startHeadB,
        outbox_id: outboxId,
      },
      rereadPidRecord: () => ({
        status: "ok",
        record: {
          pgid_B: pgidHeadB,
          leader_pid: pgidHeadB,
          leader_start: startHeadB,
          outbox_id: outboxId,
        },
      }),
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMs: Date.now() + 900,
      onSignalSent: (_sig, pgid) => {
        signaledPgids.push(pgid);
      },
    });
    const elapsedMs = performance.now() - t0;

    expect(res.confirmedGone).toBe(true);
    expect(isGroupAlive(pgidA)).toBe(false);
    expect(isGroupAlive(pgidHeadB)).toBe(false);
    expect(signaledPgids).toContain(pgidHeadB);
    expect(elapsedMs).toBeLessThan(1000);
  }, 15_000);

  it("tracks and terminates detached clean-env ({ env: {} }) descendants to kernel ESRCH on both normal exit and cancel, and preserves temp dataDir when cleanup is unconfirmed (A1 C1, A2 #2)", async () => {
    // Subcase A: Stage 2b (head) spawns a detached { env: {} } grandchild (ZERO CIMEDIC_OUTBOX_ID) and exits 0.
    // Kernel custody MUST terminate the clean-env descendant to kernel ESRCH before run_review finishes!
    {
      const fx = buildCleanEnvSurvivorFixture("head_clean_env_exit");
      const { run_review } = createReviewExecutors({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      });
      const cmd: ClaimedCommand<RunReviewPayload> = {
        outbox_id: fx.outboxId,
        goal_id: fx.goalId,
        task_id: fx.taskId,
        kind: "run_review",
        payload: {
          task_id: fx.taskId,
          base: { kind: "fixture", commit: fx.baseCommit },
          head: fx.headCommit,
          mode: "step",
          plan_version: 1,
          target_task_ids: ["t_01JABCDEFGHJKMNPQRSTVWXY96"],
        },
        attempts: 1,
        claim_token: "tok_r12_head_clean",
        claimed_at: new Date().toISOString(),
        enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY61",
        goal_kill_requested: false,
        goal_terminal: false,
      };
      const ctx: ExecContext = {
        holder: "disp-r12-head",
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
        async getGoalSnapshot() { return fx.goal; },
        async getTaskContext(tid) {
          return { task_id: tid, role: "worker", scope_globs: ["src/**"], has_worker_started: true, has_worker_exited: true, start_command: null };
        },
        artifacts: {
          async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
          async getArtifact() { return new Uint8Array(0); },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        scope: { register() {} },
      };

      const res = await run_review.execute(cmd, ctx);
      expect(fs.existsSync(fx.survivorPidFile)).toBe(true);
      const survPid = Number(fs.readFileSync(fx.survivorPidFile, "utf8").trim());
      pidsToKill.push(survPid);

      // Escaped clean-env ({ env: {} }) descendant MUST be DEAD (kernel ESRCH) — NEVER left running!
      expect(isPidAlive(survPid)).toBe(false);
      expect(res.kind).toBe("complete");
      if (res.kind === "complete") {
        expect(res.drafts[0]?.type).toBe("review.passed");
      }
    }

    // Subcase B: Stage 2a (base) spawns a detached { env: {} } grandchild and is immediately cancelled.
    // Clean-env descendant MUST be killed to kernel ESRCH within <1000ms!
    {
      const fx = buildCleanEnvSurvivorFixture("base_clean_env_cancel");
      const { run_review } = createReviewExecutors({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
        wakePollMs: 40,
      });
      let killRequested = false;
      let wakeCb: (() => void) | null = null;
      let killAt = 0;

      const cmd: ClaimedCommand<RunReviewPayload> = {
        outbox_id: fx.outboxId,
        goal_id: fx.goalId,
        task_id: fx.taskId,
        kind: "run_review",
        payload: {
          task_id: fx.taskId,
          base: { kind: "fixture", commit: fx.baseCommit },
          head: fx.headCommit,
          mode: "step",
          plan_version: 1,
          target_task_ids: ["t_01JABCDEFGHJKMNPQRSTVWXY97"],
        },
        attempts: 1,
        claim_token: "tok_r12_cancel_clean",
        claimed_at: new Date().toISOString(),
        enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY62",
        goal_kill_requested: false,
        goal_terminal: false,
      };
      const ctx: ExecContext = {
        holder: "disp-r12-cancel",
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() {
          return { live: true, kill_requested: killRequested, goal_terminal: false, stop_requested: killRequested };
        },
        async beginSpawn() { return { ok: true }; },
        async appendProgress() {},
        onWake(cb) {
          wakeCb = cb;
          return () => { wakeCb = null; };
        },
        async pause(pt) {
          if (pt === "review.after_started") {
            const dl = Date.now() + 4000;
            while (!fs.existsSync(fx.survivorPidFile) && Date.now() < dl) {
              await new Promise((r) => setTimeout(r, 15));
            }
            killAt = performance.now();
            killRequested = true;
            wakeCb?.();
          }
        },
        async nowMs() { return Date.now(); },
        async getGoalSnapshot() { return fx.goal; },
        async getTaskContext(tid) {
          return { task_id: tid, role: "worker", scope_globs: ["src/**"], has_worker_started: true, has_worker_exited: true, start_command: null };
        },
        artifacts: {
          async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
          async getArtifact() { return new Uint8Array(0); },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        scope: { register() {} },
      };

      const res = await run_review.execute(cmd, ctx);
      const elapsed = performance.now() - killAt;
      expect(fs.existsSync(fx.survivorPidFile)).toBe(true);
      const survPid = Number(fs.readFileSync(fx.survivorPidFile, "utf8").trim());
      pidsToKill.push(survPid);

      expect(isPidAlive(survPid)).toBe(false);
      expect(elapsed).toBeLessThan(1000);
      expect(res.kind).toBe("complete");
      if (res.kind === "complete") {
        expect(res.drafts[0]?.type).toBe("review.rejected");
        expect(res.drafts[0]?.payload["outcome"]).toBe("cancelled");
      }
    }

    // Subcase C: trusted-command-held.ts MUST preserve temp effectiveDataDir / recovery records when cleanup is unconfirmed!
    const trustedSrc = fs.readFileSync(path.resolve("src/execution/adapters/trusted-command-held.ts"), "utf8");
    expect(trustedSrc).toMatch(/ownsTempDataDir\s*&&\s*cleanupConfirmed/);
  }, 25_000);

  it("enforces strict Group B signal attribution: closes shim FD 3 on EOF before release (zero blind -pgid SIGKILL on leader_start failure) and never treats an unreadable-env leader as verified on Darwin (A1 C2)", async () => {
    const launcherSrc = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");

    // 1. DARWIN_VERIFY_PGID_PY MUST NOT mark env_state == "inaccessible" as verified based solely on ppid!
    expect(launcherSrc).not.toContain('env_state == "inaccessible" and is_direct_unreaped_leader');

    // 2. When leaderStart fails before release, launcher.js MUST close FD 3 for EOF exit and NEVER blind-kill -pgidB!
    const subsecIdx = launcherSrc.indexOf("subsecond_identity_unavailable");
    expect(subsecIdx).toBeGreaterThan(-1);
    const handleReleaseIdx = launcherSrc.indexOf("async function handleRelease()");
    const releaseSection = launcherSrc.slice(handleReleaseIdx);
    const subsecReleaseIdx = releaseSection.indexOf('refusedReason = "subsecond_identity_unavailable"');
    expect(subsecReleaseIdx).toBeGreaterThan(-1);
    const subsecBlock = releaseSection.slice(Math.max(0, subsecReleaseIdx - 500), subsecReleaseIdx + 200);
    expect(subsecBlock).not.toContain("process.kill(-pgidB");
    expect(subsecBlock).not.toContain("process.kill(childProc.pid");

    // 3. Runtime verification: on Darwin, failing call 2 of stateful pythonBinary still exits shim cleanly via FD 3 EOF
    //    with zero worker.pid / notified / go and zero lingering shim process!
    if (process.platform === "darwin") {
      const root = makeTempDir("cimedic-r12-01-eof-");
      const dataDir = path.join(root, "data");
      const metaDir = path.join(dataDir, "workspaces", "t_eof", ".cimedic", "o_eof");
      const treeDir = path.join(dataDir, "workspaces", "t_eof", "tree");
      const tempDir = path.join(dataDir, "workspaces", "t_eof", "tmp");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      const counterFile = path.join(root, "py-cnt");
      const statefulPy = path.join(root, "stateful-py");
      fs.writeFileSync(
        statefulPy,
        `#!/bin/sh\nn=0\nif [ -f ${JSON.stringify(counterFile)} ]; then n=$(cat ${JSON.stringify(counterFile)}); fi\nn=$((n + 1))\necho "$n" > ${JSON.stringify(counterFile)}\nif [ "$n" -eq 1 ]; then exec /usr/bin/python3 "$@"; fi\nexit 1\n`,
        { mode: 0o700 },
      );

      const session = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_r12_01_eof",
        taskId: "t_eof",
        outboxId: "o_eof",
        role: "worker",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        pythonBinary: statefulPy,
        useSeatbelt: false,
      });
      await expect(session.release()).rejects.toThrow(/subsecond_identity_unavailable/);
      const exited = await session.wait();
      expect(exited.groupEmptyConfirmed).toBe(true);
      expect(fs.existsSync(path.join(metaDir, "worker.pid"))).toBe(false);
    }
  }, 15_000);

  it("uses a single monotonic clock across review reclaim, stopAndConfirmGroupB, and watchdog.mjs with zero overrun past 0 remaining budget and fsync: true on standalone signal logs (A1 C3, A1/A2 Imp #1)", async () => {
    // 1. Wall-clock backward jump (-60_000ms) MUST NOT stretch stopAndConfirmGroupB's monotonic deadline,
    //    AND when remaining budget hits 0, Step 3 MUST NOT overrun by 50ms and log flush MUST NOT overrun by 120ms!
    let fakeMono = 10_000;
    const origDateNow = Date.now;
    let wallShift = 0;
    vi.spyOn(Date, "now").mockImplementation(() => origDateNow() + wallShift);

    let step3CalledAfterZero = false;
    let flushStarted = false;
    const pc = {
      async scanGroup(pgid: number) {
        // Jump wall clock backward by 60 seconds AND advance monotonic clock past the 150ms deadline!
        wallShift = -60_000;
        fakeMono += 200;
        return [{
          pid: pgid,
          pgid,
          startTime: "1764322200.123456",
          cpuSeconds: 0,
          rssMib: 1,
          command: "node worker.js",
          hasEnvMarker: true,
          envReadable: true,
        }];
      },
      async scanByOutbox() {
        step3CalledAfterZero = true;
        return [];
      },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return false; },
      async signalGroup() {},
    };

    const t0 = performance.now();
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r12_01_mono",
      pidRecord: { pgid_B: 55555, leader_pid: 55555, leader_start: "1764322200.123456", outbox_id: "o_r12_01_mono" },
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMonoMs: 10_150,
      nowMonoMs: () => fakeMono,
      onSignalSent: async () => {
        flushStarted = true;
        await new Promise((r) => setTimeout(r, 300));
      },
    } as Parameters<typeof stopAndConfirmGroupB>[0]);
    const realElapsed = performance.now() - t0;

    expect(res.confirmedGone).toBe(false);
    expect(step3CalledAfterZero).toBe(false);
    // Must NOT wait 120ms in flushSignalLogsBounded when monotonic remaining budget is already 0!
    expect(realElapsed).toBeLessThan(80);
    expect(flushStarted).toBe(false);

    // 2. Verify watchdog.mjs uses monotonic target clock (hostMonotonicMs) rather than wall-clock Date.now() when provided,
    //    AND run-review-executor.ts computes sharedReclaimDeadline from monotonic clock (not Date.now())!
    const watchdogSrc = fs.readFileSync(path.resolve("src/execution/watchdog.mjs"), "utf8");
    expect(watchdogSrc).toContain("targetMonoMs");
    const reviewExecSrc = fs.readFileSync(path.resolve("src/review/application/run-review-executor.ts"), "utf8");
    expect(reviewExecSrc).toContain("deadlineMonoMs");

    // 3. Verify fs-runtime.ts recordSignalLifecycle passes { fsync: true } and actually invokes fsync/datasync!
    const root = makeTempDir("cimedic-r12-01-fsync-");
    const runtime = createFsExecutionRuntime(root);
    const fsyncSpy = vi.spyOn(fs, "fsyncSync");
    const fspSyncSpy = vi.spyOn(fs.promises, "open");
    await runtime.recordSignalLifecycle?.({
      role: "review",
      goalId: "g_r12_01_fsync",
      taskId: "t_r12_01_fsync",
      outboxId: "o_r12_01_fsync",
      pgid: 12345,
      signal: "SIGKILL",
    });
    const fsRuntimeSrc = fs.readFileSync(path.resolve("src/execution/adapters/runtime/fs-runtime.ts"), "utf8");
    expect(fsRuntimeSrc).toMatch(/appendLifecycleEventAsync\([^)]*fsync:\s*true/);
    expect(fsyncSpy.mock.calls.length + fspSyncSpy.mock.calls.length).toBeGreaterThan(0);
  }, 15_000);
});
