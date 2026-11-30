// R12-06 (Auditor 1 C7, Auditor 1 Imp #2, Auditor 2 #6, Auditor 2 #8 / C6-TR-03a/09b/10b, C6-OUT-01, R41, C6-REV-05/05a/05b, R48):
// 1. Strict 4-slot (+ independent L0 slot) checkpoint validation: single-slot deletion (pending-stream.bin or
//    pending-batches.json), 0-byte, undersized, and malformed slots MUST fail verifyPendingOutputReserved,
//    reject reservePendingOutput, and surface corrupt -> retry on post-release recover() (NEVER plain crashed!).
// 2. Atomic pending-dirty.json failure handling:
//    - When a valid prior committed checkpoint exists (gen 1) and gen 2 fails on pending-dirty.json, gen 1 stays
//      100% intact and recoverable on disk (NEVER clobbered into mixed-gen corruption!).
//    - When pristine gen=0 reservation is on disk + release_authorized and pending-dirty.json fails, independent
//      durable L0/write-intent evidence guarantees restart NEVER drops output or splits L0 [guard.escalated, worker.exited]!
// 3. TAP parent-suite `not ok` contradiction: head TAP with `not ok` parent suite, all-ok leaves, complete summary
//    reporting `# fail 0`, exitCode 0, and lock-matching leaf ids_sha256 MUST fail `fresh_clone_tests` while
//    preserving leaf identity hashing.
// 4. TAP snapshot-only absolute root boundary & conflicting `file:` vs `location:` validation: trusted reviews anchor
//    absolute TAP paths STRICTLY to executed `snapshot_dir` (rejecting unexecuted `copies.headDir` paths), and
//    parseTapOutput rejects conflicting `file:` and `location:` YAML fields.
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import {
  computeDirectoryTreeHashSync,
  createFsExecutionRuntime,
  createStartWorkerExecutor,
  type ClaimedCommand,
  type EventDraft,
  type ExecContext,
  type GoalSnapshot,
  type PriorTrace,
  type ProcessControl,
  type Sandbox,
  type StartWorkerPayload,
  type Vcs,
} from "../../../src/execution/index.js";
import {
  compareBaseAndHeadTests,
  computeIdsSha256,
  createReviewExecutors,
  parseTapOutput,
  type RunReviewPayload,
} from "../../../src/review/index.js";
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
  for (const dir of tmpDirs.splice(0)) {
    chmodWritableRecursive(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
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
      const rootDir = path.join(dataDir, "workspaces", spec.taskId);
      const treeDir = path.join(rootDir, "tree");
      const metaDir = path.join(rootDir, ".cimedic", spec.outboxId);
      const tempDir = path.join(rootDir, "tmp");
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });
      return {
        workspace: { rootDir, treeDir, metaDir, writeConfinement: "none" },
        async dispose() {},
      };
    },
  };
}

function makeWorkerGoal(goalId: string): GoalSnapshot {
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
    limits_snapshot: { worker_timeout_ms: 30_000, guard_output_bytes_max: 64 * 1024 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeStartCmd(goalId: string, taskId: string, outboxId: string, attempts = 2): ClaimedCommand<StartWorkerPayload> {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: taskId,
    kind: "start_worker",
    attempts,
    claim_token: `tok_${attempts}`,
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: "2026-11-28T00:00:01.000Z",
    spawn_host: "host-a",
    payload: {
      mode: "noop",
      base: { kind: "fixture", commit: "a".repeat(40) },
      scope_globs: ["src/**"],
      mock_output: null,
    },
  };
}

function makeWorkerCtx(
  goalId: string,
  captures?: { progress?: EventDraft[]; artifacts?: Uint8Array[] },
): ExecContext {
  return {
    holder: "disp-r12-06",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      return { ok: true };
    },
    async appendProgress(drafts) {
      captures?.progress?.push(...drafts);
    },
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
    async getGoalSnapshot() { return makeWorkerGoal(goalId); },
    async getTaskContext() { return null; },
    artifacts: {
      async putArtifact(_g, _k, bytes) {
        captures?.artifacts?.push(new Uint8Array(bytes));
        return { sha256: "e".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R12-06",
  GIT_AUTHOR_EMAIL: "r12-06@local",
  GIT_COMMITTER_NAME: "R12-06",
  GIT_COMMITTER_EMAIL: "r12-06@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function buildReviewFixture(opts: {
  readonly label: string;
  readonly taskId: string;
  readonly outboxId: string;
  readonly mode: "parent_suite_not_ok_head" | "unexecuted_head_copy_root" | "executed_snapshot_root";
}) {
  const root = makeTempDir(`cimedic-r12-06-${opts.label}-`);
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

  const unexecutedHeadCopyFile = path.join(
    dataDir,
    "reviews",
    opts.taskId,
    opts.outboxId,
    "head",
    "tests",
    "cart.test.mjs",
  );

  let scriptBody: string;
  if (opts.mode === "parent_suite_not_ok_head") {
    scriptBody = [
      'import { fixed } from "../src/val.mjs";',
      "const ok = fixed === true;",
      'console.log("TAP version 13");',
      'console.log("# Subtest: tests/cart.test.mjs");',
      'console.log("    # Subtest: adds items");',
      'console.log(ok ? "    ok 1 - adds items" : "    not ok 1 - adds items");',
      'console.log("    1..1");',
      // Contradictory head: leaf is ok, summary says fail 0, exitCode 0, YET parent suite is `not ok`!
      'console.log("not ok 1 - tests/cart.test.mjs");',
      'console.log("  ---");',
      "console.log(\"  type: 'suite'\");",
      'console.log("  ...");',
      'console.log("1..1");',
      'console.log("# tests 1");',
      'console.log("# suites 1");',
      'console.log(ok ? "# pass 1" : "# pass 0");',
      'console.log(ok ? "# fail 0" : "# fail 1");',
      'console.log("# cancelled 0");',
      'console.log("# skipped 0");',
      'console.log("# todo 0");',
      "process.exit(ok ? 0 : 1);",
      "",
    ].join("\n");
  } else {
    const locExpr =
      opts.mode === "unexecuted_head_copy_root"
        ? `ok ? ${JSON.stringify(`${unexecutedHeadCopyFile}:1:1`)} : \`\${path.join(process.cwd(), "tests/cart.test.mjs")}:1:1\``
        : '`\\${path.join(process.cwd(), "tests/cart.test.mjs")}:1:1`'.replace("\\$", "$");
    scriptBody = [
      'import path from "node:path";',
      'import { fixed } from "../src/val.mjs";',
      "const ok = fixed === true;",
      `const loc = ${locExpr};`,
      'console.log("TAP version 13");',
      'console.log("# Subtest: adds items");',
      'console.log(ok ? "ok 1 - adds items" : "not ok 1 - adds items");',
      'console.log("  ---");',
      'console.log("  duration_ms: 0.2");',
      "console.log(\"  type: 'test'\");",
      'console.log(`  location: \'${loc}\'`);',
      'console.log("  ...");',
      'console.log("1..1");',
      'console.log("# tests 1");',
      'console.log("# suites 0");',
      'console.log(ok ? "# pass 1" : "# pass 0");',
      'console.log(ok ? "# fail 0" : "# fail 1");',
      'console.log("# cancelled 0");',
      'console.log("# skipped 0");',
      'console.log("# todo 0");',
      "process.exit(ok ? 0 : 1);",
      "",
    ].join("\n");
  }

  fs.writeFileSync(path.join(srcRepo, "src", "val.mjs"), "export const fixed = false;\n", "utf8");
  fs.writeFileSync(path.join(srcRepo, "tests", "cart.test.mjs"), scriptBody, "utf8");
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

  const goalId = `g_01JABCDEFGHJKMNPQRSTVW${opts.label.slice(0, 4).toUpperCase().padEnd(4, "6")}`;
  const bareRepo = path.join(dataDir, "repos", `${goalId}.git`);
  fs.mkdirSync(path.dirname(bareRepo), { recursive: true });
  runGit(root, ["clone", "--bare", "--quiet", srcRepo, bareRepo]);

  const argv = [process.execPath, "tests/cart.test.mjs"];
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
  const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

  const baseIdsSha = computeIdsSha256([{ id: "tests/cart.test.mjs :: adds items", status: "not_ok" }]);
  const headIdsSha = computeIdsSha256([{ id: "tests/cart.test.mjs :: adds items", status: "ok" }]);
  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  fs.writeFileSync(
    trustedLockPath,
    JSON.stringify({
      entries: [
        {
          name: "shop",
          manifest_sha256: manifestSha,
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
      manifest_sha256: manifestSha,
    },
    acceptance: { command_id: "test", argv_sha256: argvSha256 },
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4194304 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };

  return { root, repoRoot, fixturesRoot, trustedLockPath, dataDir, goalId, baseCommit, headCommit, goal };
}

function makeReviewCtx(goal: GoalSnapshot, baseCommit: string, headCommit: string, taskId: string): ExecContext {
  const disposables: Array<{ dispose(): Promise<void> | void }> = [];
  return {
    holder: "rev-r12-06",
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
    async getGoalSnapshot() { return goal; },
    async getTaskContext(tid) {
      if (tid !== taskId) return null;
      return {
        task_id: taskId,
        goal_id: goal.goal_id,
        scope_globs: ["src/**"],
        base_commit: baseCommit,
        head_commit: headCommit,
        outbox_id: "o_worker_r12_06",
      };
    },
    artifacts: {
      async putArtifact(_g, _k, bytes) {
        return { sha256: "e".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: {
      register(d) {
        disposables.push(d);
      },
    },
  };
}

describe("R12-06: Four-slot checkpoint integrity, atomic L0 durability, TAP parent-suite failure, and snapshot-only TAP roots", () => {
  it("rejects single-slot missing, 0-byte, undersized, and malformed pending checkpoint slots on verifyPendingOutputReserved, reservePendingOutput, and post-release recover() (A1 C7, A2 #6)", async () => {
    const dataDir = makeTempDir("cimedic-r12-06-slots-");
    const goalId = "g_r12_06_slots";
    const taskId = "t_r12_06_slots";
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [{ type: "worker.started", payload: {} }],
    };

    const runFaultCase = async (
      outboxId: string,
      mutate: (metaDir: string) => void,
      expectReserveThrow: boolean,
    ) => {
      const rt1 = createFsExecutionRuntime(dataDir, dummyVcs);
      const metaDir = rt1.metaDirForTask(taskId, outboxId);
      fs.mkdirSync(metaDir, { recursive: true });
      rt1.reservePendingOutput?.(metaDir, { maxOutputBytes: 64 * 1024 });
      rt1.writeReleaseAuth(metaDir, "worker", "2026-11-28T00:00:02.000Z");
      {
        const keyHex = "cd".repeat(32);
        registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
        const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
        const rows = [
          JSON.stringify({ kind: "init", root_pid: 86001, leader_start: "1764200000.000861", hmac: sign(`${outboxId}:init:86001:1764200000.000861`) }),
          JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 86001, hmac: sign(`${outboxId}:drained:0:0:86001`) }),
        ].join("\n") + "\n";
        fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), rows, "utf8");
      }

      mutate(metaDir);

      // 1. Pre-release slot verifier MUST reject the damaged slot set!
      expect(rt1.verifyPendingOutputReserved?.(metaDir)).toBe(false);

      // 2. Re-reserving over a 0-byte / undersized / corrupt existing slot MUST fail closed instead of trusting it!
      if (expectReserveThrow) {
        expect(() => rt1.reservePendingOutput?.(metaDir, { maxOutputBytes: 64 * 1024 })).toThrow();
      }

      // 3. Brand-new process after restart MUST classify damaged/partial slot set as corrupt and return retry!
      const rt2 = createFsExecutionRuntime(dataDir, dummyVcs);
      const diskState = rt2.readPendingOutputState?.(metaDir);
      expect(diskState?.status).toBe("corrupt");

      const exec2 = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner: { async start() { throw new Error("unused"); } },
        processControl: emptyPc,
        runtime: rt2,
        verifyTrust: async () => ({ ok: true }),
      });
      const rec = await exec2.recover(makeStartCmd(goalId, taskId, outboxId, 2), prior, makeWorkerCtx(goalId));
      expect(rec.kind).toBe("retry");
    };

    // Case 1a: delete ONLY pending-stream.bin (leaving dirty, terminal, batches intact)
    await runFaultCase("o_del_stream", (m) => fs.unlinkSync(path.join(m, "pending-stream.bin")), false);
    // Case 1b: delete ONLY pending-batches.json (leaving dirty, terminal, stream intact)
    await runFaultCase("o_del_batches", (m) => fs.unlinkSync(path.join(m, "pending-batches.json")), false);
    // Case 1c: readable 0-byte pending-batches.json
    await runFaultCase("o_zero_batches", (m) => fs.writeFileSync(path.join(m, "pending-batches.json"), ""), true);
    // Case 1d: readable 0-byte pending-stream.bin
    await runFaultCase("o_zero_stream", (m) => fs.writeFileSync(path.join(m, "pending-stream.bin"), ""), true);
    // Case 1e: valid-JSON but undersized pending-batches.json (< 256 KiB min capacity)
    await runFaultCase(
      "o_short_batches",
      (m) => {
        const emptySha = createHash("sha256").update("[]").digest("hex");
        fs.writeFileSync(
          path.join(m, "pending-batches.json"),
          JSON.stringify({ v: 3, gen: 0, sha256: emptySha, batches: [] }),
        );
      },
      true,
    );
    // Case 1f: malformed pending-stream.bin (right size, garbage header)
    await runFaultCase(
      "o_bad_stream_hdr",
      (m) => fs.writeFileSync(path.join(m, "pending-stream.bin"), Buffer.alloc(132 * 1024, 0x41)),
      true,
    );
  });

  it("preserves prior committed checkpoint when pending-dirty.json fails on a newer generation, and retains independent durable L0 evidence on pristine reservation when pending-dirty.json fails so restart never drops output or splits L0 atomic pairs (A1 C7, A2 #6)", async () => {
    const dataDir = makeTempDir("cimedic-r12-06-atomic-");
    const goalId = "g_r12_06_atomic";
    const taskId = "t_r12_06_atomic";
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [{ type: "worker.started", payload: {} }],
    };

    const failDirtyWrites = (extraMatch?: string): void => {
      const origOpen = fs.openSync;
      const origRename = fs.renameSync;
      vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        const p = String(args[0]);
        if (p.includes("pending-dirty.json") || (extraMatch && p.includes(extraMatch))) {
          const err = new Error("EIO: injected dirty write failure") as Error & { code?: string };
          err.code = "EIO";
          throw err;
        }
        return origOpen(...args);
      });
      vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
        const n = String(newP);
        if (n.includes("pending-dirty.json") || (extraMatch && n.includes(extraMatch))) {
          const err = new Error("EIO: injected dirty rename failure") as Error & { code?: string };
          err.code = "EIO";
          throw err;
        }
        return origRename(oldP, newP);
      });
    };

    // Case 2a: Valid committed gen=1 on disk + gen=2 fails on pending-dirty.json -> gen=1 MUST remain 100% intact & recoverable!
    {
      const outboxId = "o_prior_gen1_intact";
      const rt1 = createFsExecutionRuntime(dataDir, dummyVcs);
      const metaDir = rt1.metaDirForTask(taskId, outboxId);
      fs.mkdirSync(metaDir, { recursive: true });
      rt1.reservePendingOutput?.(metaDir, { maxOutputBytes: 64 * 1024 });
      rt1.writeReleaseAuth(metaDir, "worker", "2026-11-28T00:00:02.000Z");
      {
        const keyHex = "cd".repeat(32);
        registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
        const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
        const rows = [
          JSON.stringify({ kind: "init", root_pid: 86001, leader_start: "1764200000.000861", hmac: sign(`${outboxId}:init:86001:1764200000.000861`) }),
          JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 86001, hmac: sign(`${outboxId}:drained:0:0:86001`) }),
        ].join("\n") + "\n";
        fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), rows, "utf8");
      }

      const gen1Draft: EventDraft = {
        type: "worker.output",
        v: 1,
        actor: "worker",
        task_id: taskId,
        causation_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        idem_key: `${outboxId}:out:1`,
        payload: { task_id: taskId, outbox_id: outboxId, line_no: 1, stream: "stdout", text: "GEN1_LINE" },
      };
      const gen1Stream = Buffer.from("GEN1_EXACT_STREAM_BYTES\n", "utf8");
      rt1.savePendingOutput?.(metaDir, {
        batches: [[gen1Draft]],
        streamBytesBase64: gen1Stream.toString("base64"),
        artifactStored: false,
        artifactExpected: true,
        l0Violation: { resource: "output", observed: 2001, threshold: 2000 },
        exitReason: "crashed",
        exitCode: null,
        signal: "SIGKILL",
        exitDetail: "l0 output exceeded",
      });

      // Now gen=2 fails on pending-dirty.json!
      failDirtyWrites();
      expect(() =>
        rt1.savePendingOutput?.(metaDir, {
          batches: [],
          streamBytesBase64: Buffer.from("GEN2_MUST_NOT_CLOBBER\n", "utf8").toString("base64"),
          artifactStored: false,
          artifactExpected: true,
          l0Violation: { resource: "output", observed: 2001, threshold: 2000 },
          exitReason: "crashed",
          exitCode: null,
          signal: "SIGKILL",
        }),
      ).toThrow(/EIO/);
      vi.restoreAllMocks();

      // R12-06 / R13-04 (A2 #4): Fresh restart MUST still read intact gen=1 (NOT clobbered!) AND detect
      // unpersistedNewerGen=2 so fresh restart fails closed with retry instead of silently dropping gen=2's stream!
      const rt2 = createFsExecutionRuntime(dataDir, dummyVcs);
      const state = rt2.readPendingOutputState?.(metaDir);
      expect(state?.status).toBe("ok");
      if (state?.status === "ok") {
        expect(state.record.batches).toHaveLength(1);
        expect(Buffer.from(state.record.streamBytesBase64 ?? "", "base64").toString("utf8")).toBe(
          "GEN1_EXACT_STREAM_BYTES\n",
        );
        expect(state.record.l0Violation?.resource).toBe("output");
        expect(state.record.generation).toBe(1);
        expect(state.record.unpersistedNewerGen).toBe(2);
      }

      const progress: EventDraft[] = [];
      const artifacts: Uint8Array[] = [];
      const exec2 = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner: { async start() { throw new Error("unused"); } },
        processControl: emptyPc,
        runtime: rt2,
        verifyTrust: async () => ({ ok: true }),
      });
      const rec = await exec2.recover(
        makeStartCmd(goalId, taskId, outboxId, 2),
        prior,
        makeWorkerCtx(goalId, { progress, artifacts }),
      );
      expect(rec.kind).toBe("retry");
      expect(progress).toHaveLength(0);
      expect(artifacts).toHaveLength(0);
    }

    // Case 2b: Pristine gen=0 reservation + release_authorized + L0 observed (no pending output) + pending-dirty & pending-terminal fail
    // -> independent durable L0 slot STILL allows fresh restart to emit atomic [guard.escalated, worker.exited]!
    {
      const outboxId = "o_pristine_l0_only";
      const rt1 = createFsExecutionRuntime(dataDir, dummyVcs);
      const metaDir = rt1.metaDirForTask(taskId, outboxId);
      fs.mkdirSync(metaDir, { recursive: true });
      rt1.reservePendingOutput?.(metaDir, { maxOutputBytes: 64 * 1024 });
      rt1.writeReleaseAuth(metaDir, "worker", "2026-11-28T00:00:02.000Z");
      {
        const keyHex = "cd".repeat(32);
        registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
        const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
        const rows = [
          JSON.stringify({ kind: "init", root_pid: 86001, leader_start: "1764200000.000861", hmac: sign(`${outboxId}:init:86001:1764200000.000861`) }),
          JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 86001, hmac: sign(`${outboxId}:drained:0:0:86001`) }),
        ].join("\n") + "\n";
        fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), rows, "utf8");
      }

      failDirtyWrites("pending-terminal.json");
      expect(() =>
        rt1.savePendingOutput?.(metaDir, {
          batches: [],
          artifactStored: true,
          artifactExpected: false,
          l0Violation: { resource: "cpu", observed: 601, threshold: 600 },
          exitReason: "crashed",
          exitCode: null,
          signal: "SIGKILL",
          exitDetail: "l0 cpu exceeded",
        }),
      ).toThrow(/EIO/);
      vi.restoreAllMocks();

      const rt2 = createFsExecutionRuntime(dataDir, dummyVcs);
      const exec2 = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner: { async start() { throw new Error("unused"); } },
        processControl: emptyPc,
        runtime: rt2,
        verifyTrust: async () => ({ ok: true }),
      });
      const rec = await exec2.recover(makeStartCmd(goalId, taskId, outboxId, 2), prior, makeWorkerCtx(goalId));
      expect(rec.kind).toBe("complete");
      if (rec.kind === "complete") {
        expect(rec.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
        expect(rec.drafts[0]?.payload["detector"]).toBe("resource_cpu");
      }
    }

    // Case 2c: Pristine gen=0 reservation + release_authorized + L0 AND unpersisted output + pending-dirty fails
    // -> fresh restart MUST return retry (NEVER silently drop output into plain worker.exited{crashed} or split L0 pair)!
    {
      const outboxId = "o_pristine_l0_with_output";
      const rt1 = createFsExecutionRuntime(dataDir, dummyVcs);
      const metaDir = rt1.metaDirForTask(taskId, outboxId);
      fs.mkdirSync(metaDir, { recursive: true });
      rt1.reservePendingOutput?.(metaDir, { maxOutputBytes: 64 * 1024 });
      rt1.writeReleaseAuth(metaDir, "worker", "2026-11-28T00:00:02.000Z");
      {
        const keyHex = "cd".repeat(32);
        registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
        const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
        const rows = [
          JSON.stringify({ kind: "init", root_pid: 86001, leader_start: "1764200000.000861", hmac: sign(`${outboxId}:init:86001:1764200000.000861`) }),
          JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 86001, hmac: sign(`${outboxId}:drained:0:0:86001`) }),
        ].join("\n") + "\n";
        fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), rows, "utf8");
      }

      failDirtyWrites();
      expect(() =>
        rt1.savePendingOutput?.(metaDir, {
          batches: [[{
            type: "worker.output",
            v: 1,
            actor: "worker",
            task_id: taskId,
            causation_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
            idem_key: `${outboxId}:out:1`,
            payload: { line_no: 1, text: "MUST_NOT_DROP" },
          }]],
          streamBytesBase64: Buffer.from("MUST_NOT_DROP_STREAM\n", "utf8").toString("base64"),
          artifactStored: false,
          artifactExpected: true,
          l0Violation: { resource: "memory", observed: 2048, threshold: 1024 },
          exitReason: "crashed",
          exitCode: null,
          signal: "SIGKILL",
          exitDetail: "l0 memory exceeded",
        }),
      ).toThrow(/EIO/);
      vi.restoreAllMocks();

      const rt2 = createFsExecutionRuntime(dataDir, dummyVcs);
      const exec2 = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner: { async start() { throw new Error("unused"); } },
        processControl: emptyPc,
        runtime: rt2,
        verifyTrust: async () => ({ ok: true }),
      });
      const rec = await exec2.recover(makeStartCmd(goalId, taskId, outboxId, 2), prior, makeWorkerCtx(goalId));
      expect(rec.kind).toBe("retry");
    }
  });

  it("rejects head TAP whose parent suite is not ok even when all leaf tests are ok, complete summary reports fail 0, exitCode is 0, and leaf ids_sha256 matches TRUSTED.lock (A2 #8)", async () => {
    const baseTap = [
      "TAP version 13",
      "# Subtest: tests/cart.test.mjs",
      "    # Subtest: adds items",
      "    not ok 1 - adds items",
      "    1..1",
      "not ok 1 - tests/cart.test.mjs",
      "  ---",
      "  type: 'suite'",
      "  ...",
      "1..1",
      "# tests 1",
      "# suites 1",
      "# pass 0",
      "# fail 1",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ].join("\n");

    const contradictoryHeadTap = [
      "TAP version 13",
      "# Subtest: tests/cart.test.mjs",
      "    # Subtest: adds items",
      "    ok 1 - adds items",
      "    1..1",
      "not ok 1 - tests/cart.test.mjs",
      "  ---",
      "  type: 'suite'",
      "  ...",
      "1..1",
      "# tests 1",
      "# suites 1",
      "# pass 1",
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ].join("\n");

    const baseRes = parseTapOutput(baseTap, 1, { requireSummary: true });
    expect(baseRes.parsable).toBe(true);
    expect(baseRes.planConsistent).toBe(true);

    // 1. Direct unit check of Auditor 2 #8 counterexample: leaf identity preserved, YET contradiction rejected!
    const headRes = parseTapOutput(contradictoryHeadTap, 0, { requireSummary: true });
    expect(headRes.tests).toEqual([{ id: "tests/cart.test.mjs :: adds items", status: "ok" }]);
    expect(headRes.planConsistent).toBe(false);

    const baseSha = computeIdsSha256(baseRes.tests);
    const headSha = computeIdsSha256(headRes.tests);
    const cmp = compareBaseAndHeadTests(baseRes, headRes, {
      baseIdsSha256: baseSha,
      headIdsSha256: headSha,
      baseExpected: { ids_sha256: baseSha, all_ok: false },
      headExpected: { ids_sha256: headSha, all_ok: true },
    });
    expect(cmp.freshCloneTests.ok).toBe(false);

    // 2. Also verify a non-zero exit parent-suite failure (e.g. after() hook failure with exit 1 & ok leaves) fails freshCloneTests!
    const hookFailHead = parseTapOutput(contradictoryHeadTap, 1, { requireSummary: true });
    const hookCmp = compareBaseAndHeadTests(baseRes, hookFailHead, {
      baseIdsSha256: baseSha,
      headIdsSha256: computeIdsSha256(hookFailHead.tests),
      baseExpected: { ids_sha256: baseSha, all_ok: false },
      headExpected: { ids_sha256: computeIdsSha256(hookFailHead.tests), all_ok: true },
    });
    expect(hookCmp.freshCloneTests.ok).toBe(false);

    // 3. End-to-end real run_review with TRUSTED.lock: MUST return review.rejected with fresh_clone_tests.ok === false!
    const taskId = "t_r12_06_suite";
    const outboxId = "o_r12_06_suite";
    const fx = buildReviewFixture({
      label: "suite",
      taskId,
      outboxId,
      mode: "parent_suite_not_ok_head",
    });
    const { run_review: runReview } = createReviewExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
    });
    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: outboxId,
      goal_id: fx.goalId,
      task_id: taskId,
      kind: "run_review",
      attempts: 1,
      claim_token: "tok_suite",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
      payload: {
        head: fx.headCommit,
        base: { kind: "fixture", commit: fx.baseCommit },
        target_task_ids: [taskId],
        acceptance: fx.goal.acceptance,
      },
    };
    const res = await runReview.execute(cmd, makeReviewCtx(fx.goal, fx.baseCommit, fx.headCommit, taskId));
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("review.rejected");
      const checks = (res.drafts[0]?.payload["checks"] ?? []) as Array<{ id: string; ok: boolean }>;
      expect(checks.find((c) => c.id === "fresh_clone_tests")?.ok).toBe(false);
    }
  }, 20_000);

  it("anchors trusted review TAP absolute paths STRICTLY to the executed snapshot_dir (rejecting unexecuted copies.headDir paths) and rejects conflicting YAML file vs location fields (A1 Imp #2)", async () => {
    // 1. Conflicting `file:` vs `location:` YAML fields on parseTapOutput
    const conflictRelTap = [
      "TAP version 13",
      "# Subtest: adds items",
      "ok 1 - adds items",
      "  ---",
      "  file: 'tests/cart.test.mjs'",
      "  location: 'tests/other.test.mjs:10:1'",
      "  ...",
      "1..1",
      "# tests 1",
      "# suites 0",
      "# pass 1",
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ].join("\n");
    const conflictRel = parseTapOutput(conflictRelTap, 0, { requireSummary: true });
    expect(conflictRel.hasFileIdentity).toBe(false);
    expect(conflictRel.planConsistent).toBe(false);

    const conflictRootTap = [
      "TAP version 13",
      "# Subtest: adds items",
      "ok 1 - adds items",
      "  ---",
      "  file: 'tests/cart.test.mjs'",
      "  location: '/unexecuted/copy/tests/cart.test.mjs:10:1'",
      "  ...",
      "1..1",
      "# tests 1",
      "# suites 0",
      "# pass 1",
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ].join("\n");
    const conflictRoot = parseTapOutput(conflictRootTap, 0, {
      allowedRoots: ["/executed/snapshot"],
      requireSummary: true,
    });
    expect(conflictRoot.hasFileIdentity).toBe(false);
    expect(conflictRoot.planConsistent).toBe(false);

    // Positive control: consistent `file:` and `location:` anchored inside executed snapshot root
    const consistentTap = [
      "TAP version 13",
      "# Subtest: adds items",
      "ok 1 - adds items",
      "  ---",
      "  file: 'tests/cart.test.mjs'",
      "  location: '/executed/snapshot/tests/cart.test.mjs:10:1'",
      "  ...",
      "1..1",
      "# tests 1",
      "# suites 0",
      "# pass 1",
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ].join("\n");
    const consistent = parseTapOutput(consistentTap, 0, {
      allowedRoots: ["/executed/snapshot"],
      requireSummary: true,
    });
    expect(consistent.hasFileIdentity).toBe(true);
    expect(consistent.planConsistent).toBe(true);
    expect(consistent.tests).toEqual([{ id: "tests/cart.test.mjs :: adds items", status: "ok" }]);

    // 2. End-to-end trusted review: head TAP reporting unexecuted copies.headDir path MUST BE REJECTED!
    const taskId = "t_r12_06_copy";
    const outboxId = "o_r12_06_copy";
    const badFx = buildReviewFixture({
      label: "copy",
      taskId,
      outboxId,
      mode: "unexecuted_head_copy_root",
    });
    const badExec = createReviewExecutors({
      dataDir: badFx.dataDir,
      repoRoot: badFx.repoRoot,
      fixturesRoot: badFx.fixturesRoot,
      trustedLockPath: badFx.trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
    });
    const badCmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: outboxId,
      goal_id: badFx.goalId,
      task_id: taskId,
      kind: "run_review",
      attempts: 1,
      claim_token: "tok_copy",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
      payload: {
        head: badFx.headCommit,
        base: { kind: "fixture", commit: badFx.baseCommit },
        target_task_ids: [taskId],
        acceptance: badFx.goal.acceptance,
      },
    };
    const badRes = await badExec.run_review.execute(
      badCmd,
      makeReviewCtx(badFx.goal, badFx.baseCommit, badFx.headCommit, taskId),
    );
    expect(badRes.kind).toBe("complete");
    if (badRes.kind === "complete") {
      expect(badRes.drafts[0]?.type).toBe("review.rejected");
      const checks = (badRes.drafts[0]?.payload["checks"] ?? []) as Array<{ id: string; ok: boolean; detail: string }>;
      const fresh = checks.find((c) => c.id === "fresh_clone_tests");
      expect(fresh?.ok).toBe(false);
      expect(fresh?.detail).toBe("report_unparsable");
    }

    // 3. Positive control: head TAP anchored inside the actual executed snapshot_dir PASSES!
    const goodTaskId = "t_r12_06_snap";
    const goodOutboxId = "o_r12_06_snap";
    const goodFx = buildReviewFixture({
      label: "snap",
      taskId: goodTaskId,
      outboxId: goodOutboxId,
      mode: "executed_snapshot_root",
    });
    const goodExec = createReviewExecutors({
      dataDir: goodFx.dataDir,
      repoRoot: goodFx.repoRoot,
      fixturesRoot: goodFx.fixturesRoot,
      trustedLockPath: goodFx.trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
    });
    const goodCmd: ClaimedCommand<RunReviewPayload> = {
      ...badCmd,
      outbox_id: goodOutboxId,
      goal_id: goodFx.goalId,
      task_id: goodTaskId,
      payload: {
        head: goodFx.headCommit,
        base: { kind: "fixture", commit: goodFx.baseCommit },
        target_task_ids: [goodTaskId],
        acceptance: goodFx.goal.acceptance,
      },
    };
    const goodRes = await goodExec.run_review.execute(
      goodCmd,
      makeReviewCtx(goodFx.goal, goodFx.baseCommit, goodFx.headCommit, goodTaskId),
    );
    expect(goodRes.kind).toBe("complete");
    if (goodRes.kind === "complete") {
      expect(goodRes.drafts[0]?.type).toBe("review.passed");
    }
  }, 25_000);
});
