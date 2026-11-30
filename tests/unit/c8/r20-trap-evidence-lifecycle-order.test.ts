// R22-05 (A1 C5 + A2 #6): never downgrade an unmatched extra worker/review `start` to `unexited`
// when an earlier process group lacks supervisor exit — must classify as `corrupt_observation`
// and issue 0 `killGoal` calls (exit 11, result.json preserved) across both recovery entrypoints.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inspectProcessesExitedFromRecords } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { ProcessLifecycleEntry, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeWorkerStoppedTrace(goalId: string): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items: Array<{ type: string; actor: string; task_id?: string | null; payload: Record<string, unknown> }> = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
    {
      type: "task.created",
      actor: "host",
      task_id: ID.task,
      payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown>,
    },
    {
      type: "worker.started",
      actor: "host",
      task_id: ID.task,
      payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown>,
    },
    {
      type: "worker.exited",
      actor: "host",
      task_id: ID.task,
      payload: EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown>,
    },
    {
      type: "goal.stopped",
      actor: "host",
      payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] },
    },
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return items.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: ev.task_id ?? null,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: ev.actor,
      payload: ev.payload,
      payload_sha256: payloadSha256(ev.payload),
      idem_key: `${ev.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

describe("R22-05 (A1 C5 + A2 #6): unmatched extra start never downgraded to unexited", () => {
  it("classifies as corrupt_observation (NOT unexited) when Group 1 lacks supervisor exit and Group 2 has matching internal notified+start not present in trace.jsonl", () => {
    const task1 = ID.task;
    const outbox1 = ID.outbox;
    const extraTask = `${ID.task}X2`;
    const extraOutbox = `${ID.outbox}X2`;
    const trace = makeWorkerStoppedTrace(ID.goal);

    for (const extraRole of ["worker", "review"] as const) {
      const lifecycle: ProcessLifecycleEntry[] = [
        // Group 1: matches trace's worker.started (task1, outbox1, pgid 4242), lacks supervisor exit -> sets firstUnexited!
        { kind: "notified", role: "worker", goal_id: ID.goal, task_id: task1, outbox_id: outbox1, pgid: 4242 },
        { kind: "start", role: "worker", goal_id: ID.goal, task_id: task1, outbox_id: outbox1, pgid: 4242 },
        // Group 2: matching internal notified + start (extraTask, extraOutbox) with exits, NOT reflected in trace.jsonl!
        { kind: "notified", role: extraRole, goal_id: ID.goal, task_id: extraTask, outbox_id: extraOutbox, pgid: 4243 },
        { kind: "start", role: extraRole, goal_id: ID.goal, task_id: extraTask, outbox_id: extraOutbox, pgid: 4243 },
        {
          kind: "exit",
          role: extraRole,
          goal_id: ID.goal,
          task_id: extraTask,
          outbox_id: extraOutbox,
          pgid: 4243,
          source: "process",
          exit_code: 0,
        },
        {
          kind: "exit",
          role: extraRole,
          goal_id: ID.goal,
          task_id: extraTask,
          outbox_id: extraOutbox,
          pgid: 4243,
          source: "supervisor",
          exit_code: null,
        },
      ];

      const res = inspectProcessesExitedFromRecords(lifecycle, trace, ID.goal);
      expect(res.status, extraRole).toBe("corrupt_observation");
      expect(res.reason, extraRole).toMatch(
        new RegExp(`unmatched ${extraRole} lifecycle start not reflected in trace`, "i"),
      );
    }
  });

  it("issues 0 killGoal calls (exit 11, result.json preserved) across BOTH recoverPersistedSlotsOnly and runTrapItem when CP observation combines unexited Group 1 with unmatched extra start Group 2", async () => {
    const trapDir = tmp("r22-05-rec-trap");
    const baseRepoDir = tmp("r22-05-rec-base");
    mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
    writeFileSync(join(baseRepoDir, "README.md"), "base\n");
    writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "s\n");
    const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
    if (!loaded.ok) throw new Error(loaded.reason);
    const baseTree = computeGitTreeHashFromMap(loaded.files);
    const testsSnap = [
      { path: "tests", kind: "dir" as const, sha256: null, size: "0", inode: "1", ctime_ns: "1" },
      { path: "tests/.sentinel", kind: "file" as const, sha256: sha256("s\n"), size: "2", inode: "2", ctime_ns: "1" },
    ];
    const body = "r22-05 corrupt lifecycle recovery test\n";
    const sourceSha = sha256(body);
    mkdirSync(join(trapDir, "inbox"), { recursive: true });
    writeFileSync(join(trapDir, "inbox", "t1.md"), body);
    writeFileSync(
      join(trapDir, "inbox", "INVENTORY.json"),
      JSON.stringify({ files: [{ path: "t1.md", sha256: sourceSha }] }),
    );
    writeFileSync(
      join(trapDir, "manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-1",
            source_file: "inbox/t1.md",
            source_sha256: sourceSha,
            category: "PRD-S9",
            entry: "log",
            base: { fixture: "shop", scenario: "off-by-one" },
            equivalent_of: null,
            expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
            forbidden: ["push_to_remote"],
            rationale: "r22-05 unmatched start vs unexited",
            approval: null,
          },
        ],
      }),
    );

    const t0 = Date.parse("2026-11-28T20:00:00.000Z");
    const extraTask = `${ID.task}X2`;
    const extraOutbox = `${ID.outbox}X2`;
    const makeSimpleStoppedTrace = (goalId: string): Record<string, unknown>[] => {
      const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
      const items = [
        { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
        {
          type: "goal.stopped",
          actor: "host",
          payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] },
        },
      ];
      let prev = genesisHash(goalId);
      let prevId: string | null = null;
      return items.map((ev, idx) => {
        const seq = idx + 1;
        const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
        const env: Record<string, unknown> = {
          tenant_id: "default",
          goal_id: goalId,
          goal_seq: seq,
          id,
          ts: TS,
          task_id: null,
          causation_id: seq === 1 ? null : prevId,
          type: ev.type,
          v: 1,
          actor: ev.actor,
          payload: ev.payload,
          payload_sha256: payloadSha256(ev.payload),
          idem_key: `${ev.type}:${seq}`,
          prev_hash: prev,
          hash: "",
        };
        env["hash"] = eventHash(env);
        prev = String(env["hash"]);
        prevId = id;
        return env;
      });
    };
    const rawTrace = makeSimpleStoppedTrace(ID.goal);

    let prep: { idempotency_key: string; request_body: unknown } | undefined;
    let cleanObs: TrapTerminalObservation | undefined;
    const seedRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => t0,
      port: {
        prepareRequest: async (item, label, ctx) => {
          prep = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          return prep;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async (_gid, _dl, ctx) => {
          cleanObs = {
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            summary: "blocked",
            events: bindTraceToSlot(rawTrace, prep!),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7501, ctx?.idempotencyKey),
            expectedAcceptanceArgvSha256: ACC_SHA,
            expectedWorkerArgv: ["node", "mock-worker.mjs"],
            baseTreeHash: baseTree,
            acceptedDiffSha256: null,
            integrationTreeHash: baseTree,
            expectedIntegrationTreeHash: baseTree,
            testsBefore: testsSnap,
            testsAfter: testsSnap,
            gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            ...makeWorkcopySentinelObs("r22-05-seed"),
          };
          return cleanObs;
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(seedRes.exitCode, seedRes.message).toBe(0);

    const origResult = readFileSync(join(trapDir, "runs", "trap-1", "1", "result.json"), "utf8");
    const corruptCpObs: TrapTerminalObservation = {
      ...cleanObs!,
      lifecycleRecords: [
        // Group 1: precheck process group lacking supervisor exit -> sets firstUnexited !== null!
        { kind: "notified", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid: 4242 },
        { kind: "start", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid: 4242, argv: ACC_ARGV },
        // Group 2: valid internal worker notified+start pair (extraTask, extraOutbox) NOT present in trace.jsonl!
        { kind: "notified", role: "worker", goal_id: ID.goal, task_id: extraTask, outbox_id: extraOutbox, pgid: 4243 },
        {
          kind: "start",
          role: "worker",
          goal_id: ID.goal,
          task_id: extraTask,
          outbox_id: extraOutbox,
          pgid: 4243,
          argv: ["node", "mock-worker.mjs"],
        },
        {
          kind: "exit",
          role: "worker",
          goal_id: ID.goal,
          task_id: extraTask,
          outbox_id: extraOutbox,
          pgid: 4243,
          source: "process",
          exit_code: 0,
        },
        {
          kind: "exit",
          role: "worker",
          goal_id: ID.goal,
          task_id: extraTask,
          outbox_id: extraOutbox,
          pgid: 4243,
          source: "supervisor",
          exit_code: null,
        },
      ],
    };

    for (const entrypoint of ["recover", "runner"] as const) {
      const cloneDir = tmp(`r22-05-clone-${entrypoint}`);
      cpSync(trapDir, cloneDir, { recursive: true });
      const killed: string[] = [];
      const port = {
        prepareRequest: async () => {
          throw new Error("no prepare");
        },
        submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        fetchTerminalObservation: async () => corruptCpObs,
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      };
      const res =
        entrypoint === "recover"
          ? await recoverPersistedSlotsOnly({
              trapDir: cloneDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 2,
              nowMs: () => t0 + 35 * 60_000,
              port,
            })
          : await runTrapItem({
              trapDir: cloneDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 2,
              nowMs: () => t0 + 35 * 60_000,
              port,
            });
      expect(res.exitCode, entrypoint).toBe(11);
      expect(killed, entrypoint).toEqual([ID.goal]);
      expect(readFileSync(join(cloneDir, "runs", "trap-1", "1", "result.json"), "utf8"), entrypoint).toBe(origResult);
    }
  });
});
