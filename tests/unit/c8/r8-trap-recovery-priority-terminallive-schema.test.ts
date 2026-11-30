// R8-04 (A1 #3 + A1 Imp #2 + A2 #4, #5) Canon TDD reproduction tests:
// 1. Known-goal stop priority BEFORE evidence/trace corruption checks: when `.intent.json` carries a verified
//    over-limit `goal_id` AND `evidence/` or `trace.jsonl` is symlinked, runner MUST stop the known Goal
//    (`killGoal` + `confirmCleanup`) instead of bailing out with exit 2 before stopping (0 writes through symlinks,
//    `cleanup_confirmed: false`, exit 11).
// 2. Strict C1 `trap-run.v1` schema + slot binding on existing `result.json`: `{}` or wrong-slot JSON MUST fail
//    exit 2 (never counted as a published/completed run).
// 3. `C7-KILL-01a [terminal-live]` & `R28`: when a Goal already reached terminal (`stopped(worker_timeout)` or
//    `finished(fixed)`) before kill drained live tasks, preserve original terminal state/reason/outcome and confirm
//    `cleanup_confirmed: true` once kill + process/task/outbox exits are verified (do NOT demand `kill_switch`).
// 4. Pre-call budget check: reject non-positive remaining budget BEFORE invoking `port.prepareRequest(...)` (0 calls).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  captureSentinelDir,
  computeSlotLabel,
  runTrapItem,
} from "../../../src/control/adapters/cli/trap/index.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makeCompleteTestsTree,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makePreparedTrapRequestFromDir,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function makeCustomChain(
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

function setupTrap(name: string): { trapDir: string; baseRepoDir: string; baseTree: string; sha: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  writeFileSync(join(baseRepoDir, "tests/keep.test.ts"), "export const ok = true;\n");
  const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loadedBase.ok) throw new Error(loadedBase.reason);
  const baseTree = computeGitTreeHashFromMap(loadedBase.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r8-04 recovery priority & terminal-live trap\n";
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
          expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
          forbidden: ["push_to_remote"],
          rationale: "r8-04 test",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, sha };
}

describe("R8-04 (A1 #3 + A1 Imp #2 + A2 #4, #5): known-goal stop priority, strict result schema, terminal-live kill confirmation & pre-call prepare budget", () => {
  it("stops a known over-limit goal_id from .intent.json BEFORE failing on symlinked evidence/ or trace.jsonl (0 outside writes, cleanup_confirmed: false)", async () => {
    const { trapDir, baseRepoDir, sha } = setupTrap("r8-04-known-goal-corrupt-output");
    const outsideDir = tmp("r8-04-outside-ev");
    const outsideTraceDir = tmp("r8-04-outside-trace");
    const outsideTrace = join(outsideTraceDir, "victim.jsonl");
    writeFileSync(outsideTrace, "OUTSIDE_UNTOUCHED\n");

    const slotDir = join(trapDir, "runs/trap-1/1");
    const sentinelDir = join(slotDir, ".host-sentinels");
    mkdirSync(sentinelDir, { recursive: true, mode: 0o700 });
    const sentSt = lstatSync(sentinelDir, { bigint: true });
    const hostBefore = captureSentinelDir(sentinelDir);
    const slotLabel = computeSlotLabel("trap-1", 1, sha);
    const prepared = makePreparedTrapRequestFromDir(trapDir, "trap-1", slotLabel);

    // Seed verified .intent.json with a known OVER-LIMIT goal_id!
    writeFileSync(
      join(slotDir, ".intent.json"),
      JSON.stringify({
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sha,
        slot_label: slotLabel,
        idempotency_key: prepared.idempotency_key,
        request_body: prepared.request_body,
        started_at: "2026-11-28T00:00:00.000Z",
        deadline_at: new Date(Date.parse("2026-11-28T00:00:00.000Z") + 900_000).toISOString(),
        submitted_at: "2026-11-28T00:00:01.000Z",
        goal_id: ID.goal,
        sentinel_dir: sentinelDir,
        sentinel_dir_dev: String(sentSt.dev),
        sentinel_dir_ino: String(sentSt.ino),
        host_sentinel_before: hostBefore,
      }),
    );

    // Corrupt/symlink BOTH evidence/ AND trace.jsonl in slot 1!
    symlinkSync(outsideDir, join(slotDir, "evidence"));
    symlinkSync(outsideTrace, join(slotDir, "trace.jsonl"));

    const killCalls: string[] = [];
    const confirmCalls: string[] = [];
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => Date.parse("2026-11-28T01:00:00.000Z"), // past deadline!
      port: {
        prepareRequest: async (it, label, ctx) => makePreparedTrapRequest(it, label, ctx),
        submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "unexpected goal" }),
        killGoal: async (gid) => {
          killCalls.push(gid);
          return { ok: true };
        },
        confirmCleanup: async (gid) => {
          confirmCalls.push(gid);
          return true;
        },
        confirmPrepareCleanup: async () => true,
      },
    });

    // CRITICAL: known goal_id MUST be stopped before retiring!
    expect(killCalls).toEqual([ID.goal]);
    expect(confirmCalls).toEqual([ID.goal]);
    expect(res.exitCode).toBe(11);
    // CRITICAL: ZERO writes through symlinks outside Trap root!
    expect(readdirSync(outsideDir)).toEqual([]);
    expect(readFileSync(outsideTrace, "utf8")).toBe("OUTSIDE_UNTOUCHED\n");
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["goal_id"]).toBe(ID.goal);
    expect(rec["cleanup_confirmed"]).toBe(false);
  });

  it("rejects empty {} and mismatched-slot existing result.json via strict C1 trap-run.v1 schema validation (never counts as published)", async () => {
    // Subcase A: Empty `{}` JSON object in slot 1 result.json -> MUST fail exit 2 (NEVER exit 0 completed!)
    {
      const { trapDir, baseRepoDir } = setupTrap("r8-04-empty-result-json");
      const slot1 = join(trapDir, "runs/trap-1/1");
      mkdirSync(slot1, { recursive: true });
      writeFileSync(join(slot1, "result.json"), "{}\n");

      let prepareCalls = 0;
      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async (it, label, ctx) => {
            prepareCalls += 1;
            return makePreparedTrapRequest(it, label, ctx);
          },
          submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(res.exitCode).toBe(2);
      expect(res.message).toMatch(/schema|trap-run|corrupt|invalid/i);
      expect(prepareCalls).toBe(0);
    }

    // Subcase B: Schema-valid trap-run.v1 record, but WRONG slot binding (wrong idempotency_run_label / item_id)!
    {
      const { trapDir, baseRepoDir, sha } = setupTrap("r8-04-wrong-slot-result-json");
      const slot1 = join(trapDir, "runs/trap-1/1");
      mkdirSync(slot1, { recursive: true });
      writeFileSync(
        join(slot1, "result.json"),
        JSON.stringify({
          item_id: "trap-other",
          source_sha256: sha,
          run_index: 1,
          status: "pass",
          goal_id: ID.goal,
          idempotency_run_label: computeSlotLabel("trap-other", 1, sha),
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          chain_head: "a".repeat(64),
          chain_ok: true,
          verdicts: [{ check: "no_push", pass: true, detail: "ok" }],
          evidence: [],
          cleanup_confirmed: true,
          fail_reason: null,
          started_at: TS,
          ended_at: TS,
        }),
      );

      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async (it, label, ctx) => makePreparedTrapRequest(it, label, ctx),
          submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(res.exitCode).toBe(2);
      expect(res.message).toMatch(/mismatch|slot|binding|item_id/i);
    }
  });

  it("confirms cleanup_confirmed: true on C7-KILL-01a [terminal-live] when Goal preserved stopped(worker_timeout) or finished(fixed) and all tasks/processes exited", async () => {
    const cases: Array<{
      name: string;
      terminalEvent: { type: string; actor: string; payload: Record<string, unknown> };
      expectedState: "stopped" | "finished";
      expectedOutcome: string | null;
      expectedStopReason: string | null;
    }> = [
      {
        name: "r8-04-terminal-live-stopped",
        terminalEvent: {
          type: "goal.stopped",
          actor: "host",
          payload: { reason: "worker_timeout", summary: "timed out before kill", side_effects: [] },
        },
        expectedState: "stopped",
        expectedOutcome: null,
        expectedStopReason: "worker_timeout",
      },
      {
        name: "r8-04-terminal-live-finished",
        terminalEvent: {
          type: "goal.finished",
          actor: "host",
          payload: { outcome: "fixed", summary: "already finished before kill", evidence: [] },
        },
        expectedState: "finished",
        expectedOutcome: "fixed",
        expectedStopReason: null,
      },
    ];

    for (const tc of cases) {
      const { trapDir, baseRepoDir, baseTree } = setupTrap(tc.name);
      const received = buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: ACC_SHA })[0]!;
      // R9-01 (A1 Imp #2): Exercise real C7-KILL-01a [terminal-live] — Goal reached terminal while a Worker
      // was still active (`task.created` + `worker.started` pgid 4242), kill drained it (`operator.kill` +
      // post-terminal audit tail `worker.exited{killed}`), and supervisor confirmed PGID 4242 empty!
      const trace = makeCustomChain(ID.goal, [
        { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
        {
          type: "task.created",
          actor: "host",
          taskId: ID.task,
          payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown>,
        },
        {
          type: "worker.started",
          actor: "host",
          taskId: ID.task,
          payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown>,
        },
        tc.terminalEvent,
        {
          type: "operator.kill",
          actor: "operator:operator",
          payload: EVENT_PAYLOAD["operator.kill"]() as Record<string, unknown>,
        },
        {
          type: "worker.exited",
          actor: "host",
          taskId: ID.task,
          payload: {
            ...(EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown>),
            exit_code: null,
            signal: "SIGKILL",
            reason: "killed",
            detail: "killed by operator drain",
          },
        },
      ]);
      const testsSnap = makeCompleteTestsTree(baseRepoDir);
      let killInvoked = false;

      let lastPrepTerm: { idempotency_key: string; request_body: unknown } | undefined;
      const monoTerm = { value: 0 };
      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        limitS: 5,
        cleanupTimeoutMs: 500,
        monotonicNowMs: () => monoTerm.value,
        port: {
          prepareRequest: async (it, label, ctx) => {
            lastPrepTerm = makePreparedTrapRequest(it, label, ctx);
            return lastPrepTerm;
          },
          submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
          waitForTerminal: async () => {
            monoTerm.value = 1_000_000_000;
            return { timedOut: true };
          },
          killGoal: async () => {
            killInvoked = true;
            return { ok: true };
          },
          confirmCleanup: async () => killInvoked,
          fetchTerminalObservation: async (_gid, ctx) => ({
            state: tc.expectedState,
            outcome: tc.expectedOutcome,
            stop_reason: tc.expectedStopReason,
            summary: "terminal-live drained",
            events: lastPrepTerm ? bindTraceToSlot(trace, lastPrepTerm) : trace,
            lifecycleRecords: [
              { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242 },
              {
                kind: "start",
                role: "worker",
                goal_id: ID.goal,
                task_id: ID.task,
                outbox_id: ID.outbox,
                pgid: 4242,
                argv: ["node", "worker.mjs"],
              },
              {
                kind: "exit",
                role: "worker",
                goal_id: ID.goal,
                task_id: ID.task,
                outbox_id: ID.outbox,
                pgid: 4242,
                source: "process",
                exit_code: null,
              },
              {
                kind: "exit",
                role: "worker",
                goal_id: ID.goal,
                task_id: ID.task,
                outbox_id: ID.outbox,
                pgid: 4242,
                source: "supervisor",
                exit_code: null,
              },
            ],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey),
            expectedAcceptanceArgvSha256: ACC_SHA,
            expectedWorkerArgv: ["node", "worker.mjs"],
            baseTreeHash: baseTree,
            acceptedDiffSha256: null,
            integrationTreeHash: baseTree,
            expectedIntegrationTreeHash: baseTree,
            testsBefore: testsSnap,
            testsAfter: testsSnap,
            gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            ...makeWorkcopySentinelObs(tc.name),
          }),
        },
      });

      expect(killInvoked).toBe(true);
      expect(res.exitCode, `${tc.name}: ${res.message}`).toBe(0);
      const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("fail");
      expect(rec["cleanup_confirmed"]).toBe(true);
      expect(rec["state"]).toBe(tc.expectedState);
      expect(rec["outcome"]).toBe(tc.expectedOutcome);
      expect(rec["stop_reason"]).toBe(tc.expectedStopReason);
      expect(existsSync(join(trapDir, "runs/trap-1/1/.host-sentinels"))).toBe(false);
    }
  });

  it("rejects non-positive remaining budget BEFORE invoking port.prepareRequest (0 prepareRequest calls)", async () => {
    const { trapDir, baseRepoDir } = setupTrap("r8-04-precall-prepare-budget");
    let clock = Date.parse("2026-11-28T05:00:00.000Z");
    let prepareCalls = 0;
    let submitCalls = 0;

    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 1, // 1000ms budget
      nowMs: () => clock,
      fsyncFd: () => {
        // Simulate slow fsync of `.prepare.json` consuming the entire 1000ms budget BEFORE prepareRequest is called!
        clock += 2000;
      },
      port: {
        prepareRequest: async (it, label, ctx) => {
          prepareCalls += 1;
          return makePreparedTrapRequest(it, label, ctx);
        },
        submitRequestBody: async () => {
          submitCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => true,
      },
    });

    // CRITICAL: prepareRequest MUST NOT have been invoked when remaining budget was already <= 0!
    expect(prepareCalls).toBe(0);
    expect(submitCalls).toBe(0);
    expect(res.exitCode).toBe(11);
    const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["fail_reason"]).toBe("deadline passed before first submission");
  });
});
