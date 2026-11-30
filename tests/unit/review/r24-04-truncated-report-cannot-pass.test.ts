// R24-04 (A1 #6): a review stage whose captured report is truncated, or which dropped a capture
// gap after a valid TAP prefix, must not adopt review.passed. The prefix still has a plan, a
// complete summary, and a lock-matching identity hash; the missing tail is the defect.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeDirectoryTreeHashSync } from "../../../src/execution/adapters/vcs/git-vcs.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/index.js";
import { computeIdsSha256, createReviewExecutors, type RunReviewPayload } from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function chmodWritableRecursive(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      fs.chmodSync(dir, 0o700);
      for (const name of fs.readdirSync(dir)) chmodWritableRecursive(path.join(dir, name));
    } else if (st.isFile()) fs.chmodSync(dir, 0o600);
  } catch { /* ignore */ }
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    chmodWritableRecursive(dir);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R24-04",
  GIT_AUTHOR_EMAIL: "r24-04@local",
  GIT_COMMITTER_NAME: "R24-04",
  GIT_COMMITTER_EMAIL: "r24-04@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return (res.stdout ?? "").trim();
}

describe("R24-04 truncated review output cannot pass", () => {
  it("does not adopt review.passed when the TAP prefix is valid and the tail was truncated", async () => {
    const root = makeTempDir("cimedic-r24-04-");
    const repoRoot = path.join(root, "repo");
    const fixturesRoot = path.join(repoRoot, "fixtures");
    const fixtureDir = path.join(fixturesRoot, "shop");
    const dataDir = path.join(root, "data");
    const srcRepo = path.join(root, "src-repo");
    fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
    fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
    fs.mkdirSync(path.join(srcRepo, "tests"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "diff --git a/a b/a\n", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
    const script = [
      'import path from "node:path";',
      'import { fixed } from "../src/val.mjs";',
      "const ok = fixed === true;",
      'console.log("TAP version 13");',
      'console.log("# Subtest: adds items");',
      'console.log(ok ? "ok 1 - adds items" : "not ok 1 - adds items");',
      'console.log("  ---");',
      'console.log("  duration_ms: 0.2");',
      "console.log(\"  type: 'test'\");",
      'console.log(`  location: \'${path.join(process.cwd(), "tests/cart.test.mjs")}:1:1\'`);',
      'console.log("  ...");',
      'console.log("1..1");',
      'console.log("# tests 1");',
      'console.log("# suites 0");',
      'console.log(ok ? "# pass 1" : "# pass 0");',
      'console.log(ok ? "# fail 0" : "# fail 1");',
      'console.log("# cancelled 0");',
      'console.log("# skipped 0");',
      'console.log("# todo 0");',
      'process.stdout.write("x".repeat(80_000));',
      "process.exit(ok ? 0 : 1);",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(srcRepo, "src", "val.mjs"), "export const fixed = false;\n", "utf8");
    fs.writeFileSync(path.join(srcRepo, "tests", "cart.test.mjs"), script, "utf8");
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
    const goalId = "g_01JABCDEFGHJKMNPQRSTVWXYR4";
    const bareRepo = path.join(dataDir, "repos", `${goalId}.git`);
    fs.mkdirSync(path.dirname(bareRepo), { recursive: true });
    runGit(root, ["clone", "--bare", "--quiet", srcRepo, bareRepo]);
    const argv = [process.execPath, "tests/cart.test.mjs"];
    const argvSha256 = payloadSha256(argv);
    const manifestBytes = Buffer.from(JSON.stringify({
      name: "shop",
      allowed_scope: ["src/**"],
      test_globs: ["tests/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [{ id: "s1", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
    }), "utf8");
    const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
    fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);
    const baseIdsSha = computeIdsSha256([{ id: "tests/cart.test.mjs :: adds items", status: "not_ok" }]);
    const headIdsSha = computeIdsSha256([{ id: "tests/cart.test.mjs :: adds items", status: "ok" }]);
    fs.writeFileSync(path.join(fixturesRoot, "TRUSTED.lock"), JSON.stringify({
      entries: [{
        name: "shop",
        manifest_sha256: manifestSha,
        scenarios: [{
          id: "s1",
          base_commit: baseCommit,
          base_tree: baseTree,
          trusted_trees: [headTree],
          expected: {
            [baseTree]: { ids_sha256: baseIdsSha, all_ok: false },
            [headTree]: { ids_sha256: headIdsSha, all_ok: true },
          },
        }],
      }],
    }, null, 2), "utf8");
    const goal: GoalSnapshot = {
      goal_id: goalId,
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "s1",
        base_commit: baseCommit,
        allowed_scope: ["src/**"],
        manifest_sha256: manifestSha,
      },
      acceptance: { command_id: "test", argv_sha256: argvSha256 },
      limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4_194_304 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };
    const { run_review } = createReviewExecutors({
      dataDir,
      repoRoot,
      fixturesRoot,
      trustedLockPath: path.join(fixturesRoot, "TRUSTED.lock"),
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      maxCapturedStreamBytes: 4096,
    });
    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: "o_01JABCDEFGHJKMNPQRSTVWXYR4",
      goal_id: goalId,
      task_id: "t_01JABCDEFGHJKMNPQRSTVWXYR4",
      kind: "run_review",
      payload: {
        task_id: "t_01JABCDEFGHJKMNPQRSTVWXYR4",
        base: { kind: "fixture", commit: baseCommit },
        head: headCommit,
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_01JABCDEFGHJKMNPQRSTVWXY99"],
      },
      attempts: 1,
      claim_token: "tok_r24_04",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXYR4",
      goal_kill_requested: false,
      goal_terminal: false,
    };
    const ctx: ExecContext = {
      holder: "disp-r24-04",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext(tid) {
        return {
          task_id: tid,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: true,
          start_command: null,
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };
    const res = await run_review.execute(cmd, ctx);
    expect(res.kind).toBe("complete");
    if (res.kind !== "complete") return;
    expect(res.drafts[0]?.type).toBe("review.rejected");
    const checks = (res.drafts[0]?.payload["checks"] ?? []) as Array<{ id: string; ok: boolean; detail: string }>;
    expect(checks.find((c) => c.id === "fresh_clone_tests")).toMatchObject({
      ok: false,
      detail: "output_truncated",
    });
  }, 60_000);
});
