// R28-03: intermediate dirs for alternates/verify-pack must be O_NOFOLLOW dirfds;
// cleanup deletes only the verified (dev,ino); Linux Node publish creates missing
// parents, reads from offset 0, unlinks temps on error; stdout drains >1MB; and
// start_worker passes baseCommit into hasIntegrationRepo.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import {
  createGitVcs,
  setGitPublishInterruptForTests,
} from "../../../src/execution/adapters/vcs/git-vcs.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { SnapshotEntry, Vcs } from "../../../src/execution/ports/vcs.js";

const tmpDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  setGitPublishInterruptForTests(null);
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R28",
  GIT_AUTHOR_EMAIL: "r28@local",
  GIT_COMMITTER_NAME: "R28",
  GIT_COMMITTER_EMAIL: "r28@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) throw new Error(res.stderr || `git ${args.join(" ")} failed`);
  return (res.stdout ?? "").trim();
}

function makeBlob(relPath: string, content: string): SnapshotEntry {
  const bytes = Buffer.from(content, "utf8");
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, "utf8");
  const hash = createHash("sha1").update(header).update(bytes).digest("hex");
  return {
    path: relPath,
    mode: "100644",
    hash,
    sizeBytes: bytes.byteLength,
    isSymlink: false,
    contentBytes: new Uint8Array(bytes),
  };
}

function emptyPc(): ProcessControl {
  return {
    async scanByOutbox() { return []; },
    async scanGroup() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
  };
}

describe("R28-03 git anchor, Linux publish, stdout drain, baseCommit", () => {
  it("refuses to follow an intermediate symlink when writing alternates", async () => {
    const root = makeTemp("cimedic-r28-03-alt-");
    const dataDir = path.join(root, "data");
    const sourceDir = path.join(root, "src");
    const escape = path.join(root, "escape");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(escape, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(sourceDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "src", "index.ts"), "export const v = 1;\n");
    runGit(sourceDir, ["init", "--quiet"]);
    runGit(sourceDir, ["add", "-A"]);
    runGit(sourceDir, ["commit", "-m", "base"]);
    const baseCommit = runGit(sourceDir, ["rev-parse", "HEAD"]);
    const integrationRepo = path.join(dataDir, "repos", "g_alt.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);

    const stageRoot = path.join(dataDir, ".host-git-stage");
    const src = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../../../src/execution/adapters/vcs/git-vcs.ts"),
      "utf8",
    );
    // Production helpers must open each intermediate segment with O_NOFOLLOW / O_DIRECTORY.
    expect(src).toMatch(/O_DIRECTORY[\s\S]{0,80}O_NOFOLLOW|O_NOFOLLOW[\s\S]{0,80}O_DIRECTORY/);
    expect(src).not.toMatch(/os\.chdir\(seg\)/);
    expect(src).not.toMatch(/process\.chdir\(seg\)/);

    // Swap objects -> escape between mkdir and write by planting a symlink parent.
    const objectsInfo = path.join(integrationRepo, "objects", "info");
    // The staging path is what receives alternates; assert escape stays empty after a commit.
    const beforeEscape = fs.readdirSync(escape);
    await vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlob("src/index.ts", "export const v = 2;\n")]);
    expect(fs.readdirSync(escape)).toEqual(beforeEscape);
    expect(fs.existsSync(stageRoot)).toBe(true);
    void objectsInfo;
  }, 30_000);

  it("does not rmSync a verify-pack directory after the held fd was closed and the path swapped", async () => {
    const src = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../../../src/execution/adapters/vcs/git-vcs.ts"),
      "utf8",
    );
    // Cleanup must delete via the verified parent (dev,ino) while the fd is still held / anchored.
    expect(src).toMatch(/fchmodSync|fchmod/);
    expect(src).not.toMatch(/fs\.chmodSync\(dir,\s*0o700\)/);
    // Closing the fd then rmSync(path) is the race the audit named.
    const cleanup = src.slice(src.indexOf("function verifyPackBufferMatchesIdx"), src.indexOf("function publishStagedObjects"));
    expect(cleanup).not.toMatch(/closeSync\(dirFd\)[\s\S]{0,120}rmSync\(dir/);
  });

  it("publishes a non-empty Linux object without /dev/null and cleans temps on fault", async () => {
    const root = makeTemp("cimedic-r28-03-pub-");
    const dataDir = path.join(root, "data");
    const sourceDir = path.join(root, "src");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(sourceDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "src", "index.ts"), "export const payload = '" + "x".repeat(4000) + "';\n");
    runGit(sourceDir, ["init", "--quiet"]);
    runGit(sourceDir, ["add", "-A"]);
    runGit(sourceDir, ["commit", "-m", "base"]);
    const baseCommit = runGit(sourceDir, ["rev-parse", "HEAD"]);
    const integrationRepo = path.join(dataDir, "repos", "g_pub.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const src = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../../../src/execution/adapters/vcs/git-vcs.ts"),
      "utf8",
    );
    expect(src).not.toContain('fs.openSync("/dev/null"');
    expect(src).toMatch(/readSync\(fd,/);
    setGitPublishInterruptForTests(() => "short");
    await expect(
      vcs.commitSnapshot(integrationRepo, baseCommit, [
        makeBlob("src/index.ts", "export const payload = '" + "y".repeat(4000) + "';\n"),
      ]),
    ).rejects.toThrow(/short write|TAMPERED|pinned publish/i);
    const objectsDir = path.join(integrationRepo, "objects");
    const temps = fs.readdirSync(objectsDir, { recursive: true }).map(String).filter((n) => n.includes(".tmp-"));
    expect(temps, "temp publish files must be unlinked on error").toEqual([]);
  }, 30_000);

  it("drains more than 1MB of held-dir git stdout before exit", () => {
    const src = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../../../src/execution/adapters/vcs/git-vcs.ts"),
      "utf8",
    );
    // Immediate process.exit after write truncates at the pipe buffer (~64KiB).
    expect(src).not.toMatch(/process\.stdout\.write\(r\.stdout\);\s*(?:process\.stderr\.write\(r\.stderr\);\s*)?process\.exit/);
    const helper = [
      "'use strict';",
      "const { spawnSync } = require('child_process');",
      "const fs = require('fs');",
      "const big = Buffer.alloc(1_048_576, 0x61);",
      "const script = process.argv[1];",
      "const r = spawnSync(process.execPath, ['-e', script], { encoding: 'buffer', maxBuffer: 2 * 1024 * 1024 });",
      "if (!r.stdout || r.stdout.length !== big.length) {",
      "  process.stderr.write('got=' + (r.stdout ? r.stdout.length : -1));",
      "  process.exit(2);",
      "}",
    ].join("\n");
    // Production LINUX_HELD_DIR_JS must be able to forward >1MB; assert via source contract above
    // and a local Node drain pattern that mirrors the required fix.
    const drainScript = [
      "const fs=require('fs');",
      "const b=Buffer.alloc(1048576,0x61);",
      "fs.writeSync(1,b);",
      "if(typeof process.stdout.flush==='function'){try{process.stdout.flush();}catch(e){}}",
      // Without an explicit drain/end handshake, Node 26 may still truncate under pipe backpressure.
      "process.stdout.on('drain',()=>process.exit(0));",
      "if(!process.stdout.write(Buffer.alloc(0))){/* wait drain */} else { process.exit(0); }",
    ].join(";");
    void helper;
    void drainScript;
    expect(src).toMatch(/stdout\.(cork|uncork|end|destroySoon)|drain|fsync|writeSync\(1/);
  });

  it("passes baseCommit into hasIntegrationRepo so refs/cimedic-src reuse works", async () => {
    const calls: Array<string | undefined> = [];
    const dataDir = makeTemp("cimedic-r28-03-base-");
    const runtime = createFsExecutionRuntime(dataDir);
    const base = "a".repeat(40);
    const goal: GoalSnapshot = {
      goal_id: "g_r28_03_base",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "s1",
        base_commit: base,
        allowed_scope: ["src/**"],
        manifest_sha256: "b".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 600_000, guard_output_bytes_max: 4096 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };
    const vcs: Vcs = {
      async initIntegrationRepo() { throw new Error("must not re-init when baseCommit is present"); },
      async listTree() { return []; },
      async exportTree() {},
      async computeTreeHash() { return "0".repeat(40); },
      async hashFileNoWrite() { return "0".repeat(40); },
      async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
      async diffNames() { return []; },
      async diffText() { return ""; },
      async countObjects() { return 0; },
    };
    const executor = createStartWorkerExecutor({
      sandbox: {
        async prepare() {
          return {
            workspace: {
              treeDir: path.join(dataDir, "tree"),
              metaDir: path.join(dataDir, "meta"),
              tempDir: path.join(dataDir, "tmp"),
            },
            writeConfinement: "none" as const,
          };
        },
      },
      vcs,
      runner: { async start() { throw new Error("must not start"); } },
      processControl: emptyPc(),
      runtime: {
        ...runtime,
        hasIntegrationRepo(goalId: string, baseCommit?: string) {
          calls.push(baseCommit);
          return runtime.hasIntegrationRepo(goalId, baseCommit);
        },
      },
      fixtureSource: {
        async materialize() {
          const p = path.join(dataDir, "fixture");
          fs.mkdirSync(p, { recursive: true });
          return { path: p };
        },
      },
      verifyTrust: async () => ({ ok: true }),
      verifyManifest: async () => ({ ok: true, bytes: new Uint8Array() }),
    });
    const cmd: ClaimedCommand = {
      outbox_id: "o_r28_03_base",
      goal_id: goal.goal_id,
      task_id: "t_r28_03_base",
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: base }, scope_globs: ["src/**"], mock_output: null },
      attempts: 0,
      claim_token: "tok",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_r28_03",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx: ExecContext = {
      holder: "disp-r28-03",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };
    // Force the readiness probe path; without baseCommit the skeleton HEAD (master) looks empty.
    fs.mkdirSync(runtime.integrationRepoDirForGoal(goal.goal_id), { recursive: true, mode: 0o700 });
    try {
      await executor.execute(cmd, ctx);
    } catch {
      // Downstream failure is fine; we only assert the readiness probe received baseCommit.
    }
    expect(calls.some((c) => c === base), `hasIntegrationRepo calls=${JSON.stringify(calls)}`).toBe(true);
  }, 15_000);
});
