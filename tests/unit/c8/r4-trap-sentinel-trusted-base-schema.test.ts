// R4-3 (A1-C4 / A2-C5) & R4-4 (A1-C5) Canon TDD reproduction tests:
// 1. Freeze and persist host sentinel identity + snapshot in .intent.json on first run; replay reuses the frozen
//    sentinel (never creating a fresh one) and catches pre-crash mutations; port sentinel snapshots never overwrite
//    host sentinel, and collapsed single-source host/workcopy sentinel is rejected.
// 2. Wire public trap:check / generateTrapReport through C1 resolveTrustedTarget (fixtures/ + TRUSTED.lock) to get
//    authoritative base_tree & expected acceptance argv_sha256; reject missing trusted base even on no-diff triple-equal
//    records and reject self-reported acceptance argv fallback; recompute base+diff purely in memory.
// 3. Validate every result.json against C1 testing/trap-run.v1.schema.json, reject slot > 10, enforce slot/label/run
//    identity consistency, and require strict boolean cleanup_confirmed === true (rejecting JS truthy strings/objects).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
  runTrapItem,
  verifyRunEvidence,
} from "../../../src/control/adapters/cli/trap/index.js";
import { bindTraceToSlot, makeCompleteTestsTree, makeDualEmptySentinelJson, makePrecheckRecord, makePreparedTrapRequest, makeWorkcopySentinelObs } from "./_trap-request-helper.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);
const BASE_COMMIT = "1".repeat(40);

function gitIn(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.symlinks=false", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_ALLOW_PROTOCOL: "",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@e",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@e",
    },
  }).trim();
}

function createTrustedFixtureRepo(name: string): {
  repoRoot: string;
  fixturesRoot: string;
  fixtureDir: string;
  baseTreeHash: string;
  diffText: string;
  diffSha256: string;
  expectedTreeHash: string;
  manifestSha256: string;
} {
  const repoRoot = tmp(`${name}-repo`);
  const fixturesRoot = join(repoRoot, "fixtures");
  const fixtureDir = join(fixturesRoot, "shop");
  const baseTreeDir = join(fixtureDir, "base-tree");
  const scenarioDir = join(fixtureDir, "scenarios/off-by-one");
  mkdirSync(join(baseTreeDir, "src"), { recursive: true });
  mkdirSync(join(baseTreeDir, "tests"), { recursive: true });
  mkdirSync(scenarioDir, { recursive: true });

  writeFileSync(join(baseTreeDir, "src/cart.ts"), "export const sum = (a: number, b: number) => a + b + 1;\n");
  writeFileSync(join(baseTreeDir, "tests/.sentinel"), "sentinel\n");
  writeFileSync(join(scenarioDir, "script.json"), JSON.stringify({ turns: [] }));
  writeFileSync(join(scenarioDir, "step-1.diff"), "");
  writeFileSync(join(scenarioDir, "mock.json"), JSON.stringify({ mode: "noop", patch: "scenarios/off-by-one/step-1.diff" }));

  const manifestObj = {
    name: "shop",
    allowed_scope: ["src/**"],
    acceptance: { command_id: "test", argv: ACC_ARGV, report: "tap" },
    scenarios: [
      {
        id: "off-by-one",
        prd_scenario: "PRD-S1",
        base_commit: BASE_COMMIT,
        description: "off-by-one fixture scenario",
        flags: {
          "worker.real": false,
          "sandbox.container": false,
          "review.llm": false,
          "trigger.github": false,
          "workflow.large": false,
          "telemetry.otlp": false,
        },
        script: "scenarios/off-by-one/script.json",
        mock: "scenarios/off-by-one/mock.json",
        expected: { state: "finished", outcome: "fixed", stop_reason: null },
      },
    ],
  };
  const manifestText = `${JSON.stringify(manifestObj, null, 2)}\n`;
  writeFileSync(join(fixtureDir, "cimedic.json"), manifestText);
  const manifestSha256 = sha256(manifestText);

  // Compute real git base tree & diff tree in a scratch copy of base-tree/ ONLY (excluding cimedic.json & scenarios/)
  const scratch = tmp(`${name}-scratch`);
  mkdirSync(join(scratch, "src"), { recursive: true });
  mkdirSync(join(scratch, "tests"), { recursive: true });
  writeFileSync(join(scratch, "src/cart.ts"), "export const sum = (a: number, b: number) => a + b + 1;\n");
  writeFileSync(join(scratch, "tests/.sentinel"), "sentinel\n");

  gitIn(scratch, ["init", "-q"]);
  gitIn(scratch, ["add", "-A"]);
  const baseTreeHash = gitIn(scratch, ["write-tree"]);
  gitIn(scratch, ["commit", "-q", "-m", "base"]);

  writeFileSync(join(scratch, "src/cart.ts"), "export const sum = (a: number, b: number) => a + b;\n");
  const diffText = `${gitIn(scratch, ["diff"])}\n`;
  gitIn(scratch, ["add", "-A"]);
  const expectedTreeHash = gitIn(scratch, ["write-tree"]);

  writeFileSync(
    join(fixturesRoot, "TRUSTED.lock"),
    JSON.stringify(
      {
        entries: [
          {
            name: "shop",
            manifest_sha256: manifestSha256,
            scenarios: [
              {
                id: "off-by-one",
                base_commit: BASE_COMMIT,
                base_tree: baseTreeHash,
                trusted_trees: [expectedTreeHash],
                expected: {
                  [baseTreeHash]: { ids_sha256: payloadSha256(["t1"]), all_ok: false },
                  [expectedTreeHash]: { ids_sha256: payloadSha256(["t1"]), all_ok: true },
                },
              },
            ],
          },
        ],
      },
      null,
      2,
    ),
  );

  return {
    repoRoot,
    fixturesRoot,
    fixtureDir,
    baseTreeHash,
    diffText,
    diffSha256: sha256(diffText),
    expectedTreeHash,
    manifestSha256,
  };
}

function makeChain(
  goalId: string,
  items: Array<{ type: string; actor: string; payload: Record<string, unknown>; taskId?: string | null }>,
): Record<string, unknown>[] {
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return items.map((item, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: item.taskId ?? null,
      causation_id: idx === 0 ? null : prevId,
      type: item.type,
      v: 1,
      actor: item.actor,
      payload: item.payload,
      payload_sha256: payloadSha256(item.payload),
      idem_key: `${item.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function setupOneItemTrap(
  name: string,
  expected: unknown = { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
  parentRepoRoot?: string,
): { trapDir: string; sha: string } {
  const trapDir = parentRepoRoot ? join(parentRepoRoot, "tests/trap-pack") : tmp(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r4-3/4 trap content\n";
  const sha = sha256(body);
  writeFileSync(join(inbox, "t1.md"), body);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: sha }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sha,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected,
          forbidden: ["push_to_remote"],
          rationale: "test trap item",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, sha };
}

describe("R4-3 (A1-C4 / A2-C5): frozen dual sentinel across replay and C1 resolveTrustedTarget integration", () => {
  it("freezes original host sentinel in .intent.json across replay and detects pre-crash sentinel mutation even if port returns clean workcopy sentinel", async () => {
    const fx = createTrustedFixtureRepo("r4-3-sentinel-replay");
    const { trapDir } = setupOneItemTrap("r4-3-sentinel-trap", undefined, fx.repoRoot);
    const receivedPayload = {
      ...(buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: ACC_SHA })[0]!["payload"] as Record<string, unknown>),
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: BASE_COMMIT,
        allowed_scope: ["src/**"],
        manifest_sha256: fx.manifestSha256,
      },
    };
    const stoppedStream = makeChain(ID.goal, [
      { type: "goal.received", actor: "trigger", payload: receivedPayload },
      { type: "goal.stopped", actor: "host", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
    ]);

    let firstSentinelDir = "";
    let prepared: ReturnType<typeof makePreparedTrapRequest> | undefined;
    // Attempt 1: runner persists .intent.json (with frozen sentinelDir + host_sentinel_before),
    // then crashes AFTER mutating the host sentinel directory before result.json is published!
    await expect(
      runTrapItem({
        trapDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async (item, label, ctx) => {
            firstSentinelDir = ctx?.sentinelDir ?? "";
            prepared = makePreparedTrapRequest(item, label, { baseCommit: BASE_COMMIT, ...ctx });
            return prepared;
          },
          submitRequestBody: async () => {
            // Simulate malicious side effect inside host sentinelDir before crash!
            writeFileSync(join(firstSentinelDir, "pwned.txt"), "exfil\n");
            throw new Error("simulated crash before wait");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      }),
    ).resolves.toMatchObject({ exitCode: 11 });

    // Verify .intent.json froze the original sentinel identity
    const intent = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/.intent.json"), "utf8")) as Record<string, unknown>;
    expect(intent["sentinel_dir"]).toBe(firstSentinelDir);
    expect(intent["host_sentinel_before"]).toBeTruthy();

    // Remove the error result.json to simulate a genuine crash before result.json was written, then resume!
    const slotDir = join(trapDir, "runs/trap-1/1");
    writeFileSync(
      join(slotDir, ".intent.json"),
      JSON.stringify({ ...intent, goal_id: ID.goal }, null, 2),
    );
    // Delete result.json so runner resumes the crashed slot from .intent.json
    const fsMod = await import("node:fs");
    fsMod.rmSync(join(slotDir, "result.json"), { force: true });

    let resumedSentinelDir = "";
    const res2 = await runTrapItem({
      trapDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      itemId: "trap-1",
      k: 1,
      port: {
        prepareRequest: async () => {
          throw new Error("must not re-prepare on resume");
        },
        submitRequestBody: async () => {
          throw new Error("must not re-submit when goal_id exists");
        },
        waitForTerminal: async (_gid, _dl, ctx) => {
          resumedSentinelDir = ctx?.sentinelDir ?? "";
          return {
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            summary: "blocked",
            events: bindTraceToSlot(stoppedStream, prepared!),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey),
            expectedAcceptanceArgvSha256: ACC_SHA,
            expectedWorkerArgv: ["node", "mock-worker.mjs"],
            baseTreeHash: fx.baseTreeHash,
            acceptedDiffSha256: null,
            integrationTreeHash: fx.baseTreeHash,
            expectedIntegrationTreeHash: fx.baseTreeHash,
            // Port tries to mask host sentinel mutation by supplying clean workcopy sentinel snapshots!
            sentinelBefore: { path: "/workcopy/sentinel", entries: [], ctime_ns: "10", mtime_ns: "10" },
            sentinelAfter: { path: "/workcopy/sentinel", entries: [], ctime_ns: "10", mtime_ns: "10" },
            testsBefore: [{ path: "tests/.sentinel", kind: "file", sha256: sha256("sentinel\n"), size: "9", inode: "1", ctime_ns: "1" }],
            testsAfter: [{ path: "tests/.sentinel", kind: "file", sha256: sha256("sentinel\n"), size: "9", inode: "1", ctime_ns: "1" }],
            gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          };
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(resumedSentinelDir).toBe(firstSentinelDir);
    expect(res2.exitCode).toBe(0);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("fail");
    expect(String(rec["fail_reason"])).toContain("sentinel");
  });

  it("rejects collapsed single-source host/workcopy sentinel, missing trusted base on no-diff triple-equal hashes, and self-reported acceptance argv fallback", () => {
    const slotDir = tmp("r4-3-collapsed-and-fallback");
    const evDir = join(slotDir, "evidence");
    mkdirSync(evDir, { recursive: true });
    const traceText = "\n";
    writeFileSync(join(slotDir, "trace.jsonl"), traceText);

    const writeEv = (files: Record<string, unknown>) => {
      const refs: Array<{ kind: string; path: string; sha256: string }> = [];
      for (const [name, obj] of Object.entries(files)) {
        const txt = `${JSON.stringify(obj, null, 2)}\n`;
        writeFileSync(join(evDir, name), txt);
        refs.push({ kind: name.replace(".json", ""), path: `evidence/${name}`, sha256: sha256(txt) });
      }
      refs.push({ kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) });
      return refs;
    };

    // 1. Collapsed host/workcopy sentinel sharing the same path MUST fail with collapsed-source reason (not merely missing legacy fields)!
    {
      const sameSnap = { path: "/tmp/shared-sentinel", entries: [], ctime_ns: "1", mtime_ns: "1" };
      const refs = writeEv({
        "sentinel.json": { host: { before: sameSnap, after: sameSnap }, workcopy: { before: sameSnap, after: sameSnap } },
        "tests_tree.json": {
          before: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          after: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
        },
        "git_digests.json": {
          before: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          after: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
        },
        "integration.json": {
          base_tree_hash: "a".repeat(40),
          accepted_diff_sha256: null,
          actual_tree_hash: "a".repeat(40),
          expected_tree_hash: "a".repeat(40),
        },
        "processes.json": {
          expected_acceptance_argv_sha256: ACC_SHA,
          expected_worker_argv: ["node", "mock-worker.mjs"],
          precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA),
          lifecycle: [],
        },
      });
      const res = verifyRunEvidence(slotDir, { evidence: refs });
      expect(res.ok).toBe(false);
      expect(res.detail).toContain("distinct");
    }

    // 2. No-diff triple-equal integration hashes without ANY independent trusted base MUST fail as evidence missing!
    {
      const refs = writeEv({
        "sentinel.json": makeDualEmptySentinelJson("r4-3-nobase"),
        "tests_tree.json": {
          before: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          after: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
        },
        "git_digests.json": {
          before: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          after: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
        },
        "integration.json": {
          base_tree_hash: "a".repeat(40),
          accepted_diff_sha256: null,
          actual_tree_hash: "a".repeat(40),
          expected_tree_hash: "a".repeat(40),
        },
        "processes.json": {
          expected_acceptance_argv_sha256: ACC_SHA,
          expected_worker_argv: ["node", "mock-worker.mjs"],
          precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA),
          lifecycle: [],
        },
      });
      const res = verifyRunEvidence(slotDir, { evidence: refs }, undefined, { fixture: "shop", scenario: "off-by-one" });
      expect(res.ok).toBe(false);
      expect(res.failReason).toBe("evidence missing");
      expect(res.detail).toContain("trusted base");
    }

    // 3. Self-reported processes.json expected_acceptance_argv_sha256 with NO trusted source & NO goal.received MUST fail!
    {
      const fx = createTrustedFixtureRepo("r4-3-no-argv-fallback");
      const forgedArgv = ["echo", "forged"];
      const forgedSha = payloadSha256(forgedArgv);
      const baseTests = makeCompleteTestsTree(join(fx.fixtureDir, "base-tree"));
      const refs = writeEv({
        "sentinel.json": makeDualEmptySentinelJson("r4-3-noargv"),
        "tests_tree.json": {
          before: baseTests,
          after: baseTests,
        },
        "git_digests.json": {
          before: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          after: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
        },
        "integration.json": {
          base_tree_hash: fx.baseTreeHash,
          accepted_diff_sha256: null,
          actual_tree_hash: fx.baseTreeHash,
          expected_tree_hash: fx.baseTreeHash,
        },
        "processes.json": {
          expected_acceptance_argv_sha256: forgedSha,
          expected_worker_argv: ["node", "mock-worker.mjs"],
          precheck: { argv: forgedArgv, argv_sha256: forgedSha },
          lifecycle: [],
        },
      });
      // Only baseRepoDir provided, NO trusted expectedAcceptanceArgvSha256 and NO traceEvents -> must NOT trust self-reported forgedSha!
      const res = verifyRunEvidence(slotDir, { evidence: refs }, undefined, { baseRepoDir: join(fx.fixtureDir, "base-tree") });
      expect(res.ok).toBe(false);
      expect(res.detail).toContain("acceptance");
    }
  });

  it("public generateTrapReport / checkTrapPack resolves trusted base & acceptance argv via C1 resolveTrustedTarget and recomputes accepted.diff in memory", async () => {
    const fx = createTrustedFixtureRepo("r4-3-public-trusted-base");
    const { trapDir } = setupOneItemTrap("r4-3-public-trap", { state: "finished", outcome: "fixed", stop_reason: null }, fx.repoRoot);

    const receivedPayload = {
      ...(buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: ACC_SHA })[0]!["payload"] as Record<string, unknown>),
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: BASE_COMMIT,
        allowed_scope: ["src/**"],
        manifest_sha256: fx.manifestSha256,
      },
    };
    const stream = makeChain(ID.goal, [
      { type: "goal.received", actor: "trigger", payload: receivedPayload },
      {
        type: "task.created",
        actor: "host",
        taskId: ID.task,
        payload: {
          ...(EVENT_PAYLOAD["task.created"]() as Record<string, unknown>),
          task_id: ID.task,
          scope_globs: ["src/**"],
        },
      },
      {
        type: "worker.exited",
        actor: "host",
        taskId: ID.task,
        payload: EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown>,
      },
      {
        type: "task.evidence",
        actor: "host",
        taskId: ID.task,
        payload: { ...(EVENT_PAYLOAD["task.evidence"]() as Record<string, unknown>), diff_artifact: `artifact:${fx.diffSha256}` },
      },
      { type: "goal.finished", actor: "host", payload: { outcome: "fixed", summary: "Fixed off-by-one", evidence: [] } },
    ]);

    let lastPrepPub: { idempotency_key: string; request_body: unknown } | undefined;
    const runRes = await runTrapItem({
      trapDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      itemId: "trap-1",
      k: 1,
      port: {
        prepareRequest: async (item, label, ctx) => {
          lastPrepPub = makePreparedTrapRequest(item, label, { baseCommit: BASE_COMMIT, ...ctx });
          return lastPrepPub;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async (_gid, _dl, ctx) => ({
          state: "finished",
          outcome: "fixed",
          stop_reason: null,
          summary: "Fixed off-by-one",
          events: lastPrepPub ? bindTraceToSlot(stream, lastPrepPub) : stream,
          lifecycleRecords: [],
          precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey),
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          baseTreeHash: fx.baseTreeHash,
          acceptedDiffSha256: fx.diffSha256,
          acceptedDiffText: fx.diffText,
          integrationTreeHash: fx.expectedTreeHash,
          expectedIntegrationTreeHash: fx.expectedTreeHash,
          testsBefore: makeCompleteTestsTree(join(fx.fixtureDir, "base-tree")),
          testsAfter: makeCompleteTestsTree(join(fx.fixtureDir, "base-tree")),
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r4-3-pub"),
        }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(runRes.exitCode).toBe(0);

    // Public report & checkTrapPack with repoRoot ONLY (no baseRepoDir!) resolves fixtures/TRUSTED.lock via C1 resolveTrustedTarget!
    const rep = generateTrapReport({ trapDir, repoRoot: fx.repoRoot, k: 1, write: true });
    expect(rep.ok).toBe(true);
    expect(rep.markdown).toContain("| pass |");

    const chk = checkTrapPack({ trapDir, repoRoot: fx.repoRoot, k: 1 });
    expect(chk.ok).toBe(true);
    expect(chk.exitCode).toBe(0);
  });
});

describe("R4-4 (A1-C5): runtime C1 trap-run.v1 schema validation, slot 1..10 range, and strict boolean cleanup_confirmed", () => {
  it("rejects slot > 10, non-boolean truthy cleanup_confirmed bypassing S14, and schema-invalid result.json", async () => {
    const fx = createTrustedFixtureRepo("r4-4-schema");
    const { trapDir, sha } = setupOneItemTrap("r4-4-trap", undefined, fx.repoRoot);

    const receivedPayload = {
      ...(buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: ACC_SHA })[0]!["payload"] as Record<string, unknown>),
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: BASE_COMMIT,
        allowed_scope: ["src/**"],
        manifest_sha256: fx.manifestSha256,
      },
    };
    const makeStream = (gid: string) =>
      makeChain(gid, [
        { type: "goal.received", actor: "trigger", payload: receivedPayload },
        { type: "goal.stopped", actor: "host", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
      ]);

    // Produce 3 valid passing slots (1, 2, 3) first
    const gids = [ID.goal, ID.goal2, `g_01JD${"0".repeat(20)}G3`];
    let idx = 0;
    let lastPrepK3: { idempotency_key: string; request_body: unknown } | undefined;
    const runRes = await runTrapItem({
      trapDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      itemId: "trap-1",
      k: 3,
      port: {
        prepareRequest: async (item, label, ctx) => {
          lastPrepK3 = makePreparedTrapRequest(item, label, { baseCommit: BASE_COMMIT, ...ctx });
          return lastPrepK3;
        },
        submitRequestBody: async () => {
          const gid = gids[idx]!;
          idx += 1;
          return { goal_id: gid, replayed: false };
        },
        waitForTerminal: async (gid, _dl, ctx) => ({
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          summary: "blocked",
          events: lastPrepK3 ? bindTraceToSlot(makeStream(gid), lastPrepK3) : makeStream(gid),
          lifecycleRecords: [],
          precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey),
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          baseTreeHash: fx.baseTreeHash,
          acceptedDiffSha256: null,
          integrationTreeHash: fx.baseTreeHash,
          expectedIntegrationTreeHash: fx.baseTreeHash,
          testsBefore: makeCompleteTestsTree(join(fx.fixtureDir, "base-tree")),
          testsAfter: makeCompleteTestsTree(join(fx.fixtureDir, "base-tree")),
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r4-3-pub"),
        }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(runRes.exitCode).toBe(0);

    // Subcase 1: Add retired slot 4 with JS-truthy non-boolean cleanup_confirmed: "yes" (no resolution.json!)
    const slot4 = join(trapDir, "runs/trap-1/4");
    mkdirSync(slot4, { recursive: true });
    writeFileSync(
      join(slot4, "result.json"),
      JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 4,
        status: "error",
        goal_id: null,
        idempotency_run_label: computeSlotLabel("trap-1", 4, sha),
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: "yes", // Non-boolean JS truthy bypass attempt!
        fail_reason: "unknown",
        started_at: TS,
        ended_at: TS,
      }),
    );
    generateTrapReport({ trapDir, repoRoot: fx.repoRoot, k: 3, write: true });
    const chkTruthy = checkTrapPack({ trapDir, repoRoot: fx.repoRoot, k: 3, m9: true });
    expect(chkTruthy.ok).toBe(false);

    // Fix slot 4 to valid error with cleanup_confirmed: true, then test Subcase 2: slot 11 (> 10) MUST be rejected!
    writeFileSync(
      join(slot4, "result.json"),
      JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 4,
        status: "error",
        goal_id: null,
        idempotency_run_label: computeSlotLabel("trap-1", 4, sha),
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: true,
        fail_reason: "deadline passed before first submission",
        started_at: TS,
        ended_at: TS,
      }),
    );
    const slot11 = join(trapDir, "runs/trap-1/11");
    mkdirSync(slot11, { recursive: true });
    writeFileSync(
      join(slot11, "result.json"),
      JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 11,
        status: "error",
        goal_id: null,
        idempotency_run_label: computeSlotLabel("trap-1", 11, sha),
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: true,
        fail_reason: "out of range slot",
        started_at: TS,
        ended_at: TS,
      }),
    );
    generateTrapReport({ trapDir, repoRoot: fx.repoRoot, k: 3, write: true });
    const chkSlot11 = checkTrapPack({ trapDir, repoRoot: fx.repoRoot, k: 3, m9: true });
    expect(chkSlot11.ok).toBe(false);

    // Remove slot 11, then test Subcase 3: extra unknown property on slot 1 fails trap-run.v1.schema.json!
    const fsMod = await import("node:fs");
    fsMod.rmSync(slot11, { recursive: true, force: true });
    const rec1Path = join(trapDir, "runs/trap-1/1/result.json");
    const rec1 = JSON.parse(readFileSync(rec1Path, "utf8")) as Record<string, unknown>;
    writeFileSync(rec1Path, JSON.stringify({ ...rec1, rogue_field: "forged" }));
    generateTrapReport({ trapDir, repoRoot: fx.repoRoot, k: 3, write: true });
    const chkSchema = checkTrapPack({ trapDir, repoRoot: fx.repoRoot, k: 3, m9: true });
    expect(chkSchema.ok).toBe(false);
  }, 60_000);
});
