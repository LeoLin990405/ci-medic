// R25-02 (A1 #5 + A2 #2): a hard abort while the pre-release trust re-check is stalled
// after launcher ready must settle as timeout, emit zero `go`, and leave Group A dead.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDirectoryTreeHashSync,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
} from "../../../src/execution/index.js";
import {
  createDefaultReviewTrustVerifier,
  createReviewExecutors,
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

function collectLauncherPids(root: string): number[] {
  const out: number[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const child = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(child);
      else if (ent.name === "launcher.json") {
        try {
          const parsed = JSON.parse(fs.readFileSync(child, "utf8")) as { launcher_pid?: unknown };
          if (typeof parsed.launcher_pid === "number" && parsed.launcher_pid > 1) out.push(parsed.launcher_pid);
        } catch {
          // ignore a partial write
        }
      }
    }
  };
  walk(root);
  return out;
}

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return pred();
}

afterEach(() => {
  for (const pid of pidsToKill.splice(0)) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "R25-02",
  GIT_AUTHOR_EMAIL: "r25-02@local",
  GIT_COMMITTER_NAME: "R25-02",
  GIT_COMMITTER_EMAIL: "r25-02@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return (res.stdout ?? "").trim();
}

describe("R25-02: pre-release abort after ready", () => {
  it("returns timeout and reaps Group A when ctx.signal aborts a stalled pre-release re-check", async () => {
    const root = makeTempDir("cimedic-r25-02-signal-");
    const repoRoot = path.join(root, "repo");
    const fixturesRoot = path.join(repoRoot, "fixtures");
    const fixtureDir = path.join(fixturesRoot, "shop");
    const dataDir = path.join(root, "data");
    const srcRepo = path.join(root, "src-repo");
    const sentinel = path.join(root, "exec.sentinel");
    fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
    fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
    fs.mkdirSync(path.join(srcRepo, "tests"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "diff --git a/a b/a\n", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
    fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(srcRepo, "tests", "cart.test.mjs"),
      [
        'import fs from "node:fs";',
        `fs.writeFileSync(${JSON.stringify(sentinel)}, "ran\\n");`,
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
      "utf8",
    );
    runGit(srcRepo, ["init", "--quiet"]);
    runGit(srcRepo, ["add", "-A"]);
    runGit(srcRepo, ["commit", "-m", "base"]);
    const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
    const baseTree = computeDirectoryTreeHashSync(srcRepo);
    fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export const v = 2;\n", "utf8");
    runGit(srcRepo, ["add", "-A"]);
    runGit(srcRepo, ["commit", "-m", "head"]);
    const headCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
    const headTree = computeDirectoryTreeHashSync(srcRepo);
    const goalId = "g_01JABCDEFGHJKMNPQRSTVWXY25";
    const bareRepoDir = path.join(dataDir, "repos", `${goalId}.git`);
    fs.mkdirSync(path.dirname(bareRepoDir), { recursive: true });
    runGit(root, ["clone", "--bare", "--quiet", srcRepo, bareRepoDir]);
    const argv = [process.execPath, "tests/cart.test.mjs"];
    const argvSha256 = payloadSha256(argv);
    const manifestObj = {
      name: "shop",
      allowed_scope: ["src/**"],
      test_globs: ["tests/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [{ id: "s1", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
    const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
    fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);
    const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
    fs.writeFileSync(
      trustedLockPath,
      JSON.stringify({
        entries: [{
          name: "shop",
          manifest_sha256: manifestSha256,
          scenarios: [{ id: "s1", base_commit: baseCommit, base_tree: baseTree, trusted_trees: [headTree] }],
        }],
      }, null, 2),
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
      limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4_194_300 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };
    const realVerify = createDefaultReviewTrustVerifier({ repoRoot, fixturesRoot, trustedLockPath });
    let recheckEntered = false;
    const ac = new AbortController();
    const listeners = new Set<() => void>();
    ac.signal.addEventListener("abort", () => {
      for (const fn of listeners) fn();
    });
    const { run_review } = createReviewExecutors({
      dataDir,
      repoRoot,
      fixturesRoot,
      trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      hasActiveGoalProcess: async () => false,
      hardDeadlineMs: 120_000,
      verifyReviewTrust: async (g, base, head, cwd, kind) => {
        if (cwd) {
          recheckEntered = true;
          // Do not settle when the signal aborts. The runner must stop waiting on its own.
          await new Promise<void>(() => {});
        }
        return realVerify(g, base, head, cwd, kind);
      },
    });
    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: "o_r25_02_signal",
      goal_id: goalId,
      task_id: "t_r25_02_signal",
      kind: "run_review",
      payload: {
        base: { kind: "fixture", commit: baseCommit },
        head: headCommit,
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_r25_02_worker"],
      },
      attempts: 1,
      claim_token: "tok",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY25",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx: ExecContext = {
      holder: "disp-r25-02",
      host_id: "host-a",
      signal: {
        get aborted() { return ac.signal.aborted; },
        addEventListener(_type, fn) { listeners.add(fn); },
        removeEventListener(_type, fn) { listeners.delete(fn); },
      },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext(taskId: string) {
        return {
          task_id: taskId,
          role: "worker" as const,
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: true,
          has_review_started: false,
          has_review_result: false,
          start_command: null,
        };
      },
      artifacts: {
        async putArtifact() { return { sha256: "a".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const pending = run_review.execute(cmd, ctx);
    const entered = await waitUntil(() => recheckEntered, 25_000);
    expect(entered, "pre-release re-check never started").toBe(true);
    for (const pid of collectLauncherPids(dataDir)) pidsToKill.push(pid);
    expect(pidsToKill.length, "launcher was not ready before the stalled re-check").toBeGreaterThan(0);
    ac.abort();
    const raced = await Promise.race([
      pending.then((r) => ({ settled: true as const, r })),
      new Promise<{ settled: false }>((resolve) => setTimeout(() => resolve({ settled: false }), 8_000)),
    ]);
    expect(raced.settled, "execute did not settle after the pre-release abort").toBe(true);
    if (!raced.settled) return;
    expect(raced.r.kind).toBe("complete");
    const draft = raced.r.kind === "complete" ? raced.r.drafts?.[0] : undefined;
    expect(draft?.type).toBe("review.rejected");
    expect(draft?.payload["outcome"]).toBe("timeout");
    const checks = draft?.payload["checks"] as Array<{ id: string; detail: string }> | undefined;
    expect(checks?.find((c) => c.id === "fresh_clone_tests")?.detail).toBe("executor hard deadline");
    expect(fs.existsSync(sentinel)).toBe(false);
    const gone = await waitUntil(() => pidsToKill.every((pid) => !isPidAlive(pid)), 3_000);
    expect(gone, `launcher still alive: ${pidsToKill.filter(isPidAlive).join(",")}`).toBe(true);
  }, 60_000);
});
