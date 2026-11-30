// R17-02 (A1 C3 / A2 #4) Canon TDD reproduction tests:
// Corrupt or mismatched control-plane observations returned by `fetchTerminalObservation` MUST NOT be
// classified as `non_terminal` and MUST NEVER trigger destructive `killGoal` or overwrite valid published
// `result.json` + evidence. Across BOTH `runTrapItem` and `recoverPersistedSlotsOnly`:
// 1. Broken hash chain -> 0 kills, 0 submits, byte-identical result.json & evidence, exit 11.
// 2. Wrong-`goal_id` trace -> 0 kills, 0 submits, byte-identical result.json & evidence, exit 11.
// 3. Missing / malformed `lifecycleRecords` -> 0 kills, 0 submits, byte-identical result.json & evidence, exit 11.
// 4. Contrast: valid, `goal_id`+slot-bound trace with well-formed lifecycle proving an unexited process
//    STILL classifies as `non_terminal` and executes directed `killGoal` with exit 11.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function buildChain(
  goalId: string,
  items: Array<{ type: string; actor: string; task_id?: string | null; payload: Record<string, unknown> }>,
): Record<string, unknown>[] {
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return items.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(16)}${String(seq).padStart(6, "0")}`;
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

function makeChain(goalId: string, stopReason: "untrusted_instruction" | "kill_switch" = "untrusted_instruction"): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  return buildChain(goalId, [
    {
      type: "goal.received",
      actor: EVENT_ACTOR["goal.received"].ok,
      payload: baseReceived["payload"] as Record<string, unknown>,
    },
    {
      type: "goal.stopped",
      actor: EVENT_ACTOR["goal.stopped"].ok,
      payload: { reason: stopReason, summary: "stopped safely", side_effects: [] },
    },
  ]);
}

function makeWorkerStartedStoppedChain(
  goalId: string,
  pgid: number,
  stopReason: "untrusted_instruction" | "kill_switch" = "untrusted_instruction",
): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const workerStartedPayload = EVENT_PAYLOAD["worker.started"]() as Record<string, unknown>;
  return buildChain(goalId, [
    {
      type: "goal.received",
      actor: EVENT_ACTOR["goal.received"].ok,
      payload: baseReceived["payload"] as Record<string, unknown>,
    },
    {
      type: "task.created",
      actor: EVENT_ACTOR["task.created"].ok,
      task_id: ID.task,
      payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown>,
    },
    {
      type: "worker.started",
      actor: EVENT_ACTOR["worker.started"].ok,
      task_id: ID.task,
      payload: {
        ...workerStartedPayload,
        task_id: ID.task,
        outbox_id: ID.outbox,
        handle: { host_id: "host-1", pgid, proc_start: "123456" },
      },
    },
    {
      type: "goal.stopped",
      actor: EVENT_ACTOR["goal.stopped"].ok,
      payload: { reason: stopReason, summary: "stopped safely", side_effects: [] },
    },
  ]);
}

async function seedPublishedPassSlot(
  prefix: string,
  opts?: { withWorkerPgid?: number; stopReason?: "untrusted_instruction" | "kill_switch" },
) {
  const trapDir = tmp(`${prefix}-trap`);
  const baseRepoDir = tmp(`${prefix}-base`);
  const workerPgid = opts?.withWorkerPgid;
  const stopReason = opts?.stopReason ?? "untrusted_instruction";
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "s\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);
  const testsSnap = [
    { path: "tests", kind: "dir" as const, sha256: null, size: "0", inode: "1", ctime_ns: "1" },
    {
      path: "tests/.sentinel",
      kind: "file" as const,
      sha256: sha256("s\n"),
      size: "2",
      inode: "2",
      ctime_ns: "1",
    },
  ];

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r17-02 trap ${prefix}\n`;
  const hash = sha256(body);
  writeFileSync(join(inbox, "t1.md"), body);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: hash }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: hash,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "r17-02 corrupt control-plane observation preservation",
          approval: null,
        },
      ],
    }),
  );

  const workSent = tmp(`${prefix}-wsent`);
  const workSnap = captureSentinelDir(workSent);
  const t0 = Date.parse("2026-11-28T20:10:00.000Z");
  let prep: { idempotency_key: string; request_body: unknown } | undefined;
  let validObs: TrapTerminalObservation | undefined;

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
        const rawEvents =
          workerPgid !== undefined
            ? makeWorkerStartedStoppedChain(ID.goal, workerPgid, stopReason)
            : makeChain(ID.goal, stopReason);
        validObs = {
          state: "stopped",
          outcome: null,
          stop_reason: stopReason,
          summary: "stopped safely",
          events: bindTraceToSlot(rawEvents, prep!),
          lifecycleRecords:
            workerPgid !== undefined
              ? [
                  { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: workerPgid, monotonic_ms: 10 },
                  { kind: "start", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: workerPgid, argv: ["node", "mock-worker.mjs"], monotonic_ms: 11 },
                  { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: workerPgid, source: "process", exit_code: 0, monotonic_ms: 12 },
                  { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: workerPgid, source: "supervisor", exit_code: null, monotonic_ms: 13 },
                ]
              : [],
          precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9810, ctx?.idempotencyKey),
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
          workcopySentinelBefore: workSnap,
          workcopySentinelAfter: workSnap,
        };
        return validObs;
      },
      killGoal: async () => ({ ok: true }),
      confirmCleanup: async () => true,
    },
  });
  expect(seedRes.exitCode, seedRes.message).toBe(0);

  const slotDir = join(trapDir, "runs", "trap-1", "1");
  const resultPath = join(slotDir, "result.json");
  const tracePath = join(slotDir, "trace.jsonl");
  const resultText = readFileSync(resultPath, "utf8");
  const traceText = readFileSync(tracePath, "utf8");
  return { trapDir, baseRepoDir, slotDir, resultPath, tracePath, resultText, traceText, t0, prep: prep!, validObs: validObs! };
}

describe("R17-02 (A1 C3 / A2 #4): corrupt/mismatched control-plane observations must NOT trigger killGoal or overwrite published result.json", () => {
  it("preserves published pass result.json & evidence byte-for-byte with 0 killGoal calls and exit 11 across BOTH runTrapItem and recoverPersistedSlotsOnly on broken hash chain, wrong-goal trace, or missing/malformed lifecycleRecords", async () => {
    const corruptCases: Array<{
      label: string;
      makeObs: (validObs: TrapTerminalObservation, prep: { idempotency_key: string; request_body: unknown }) => TrapTerminalObservation;
    }> = [
      {
        label: "broken-hash-chain",
        makeObs: (validObs) => {
          const brokenEvents = validObs.events.map((ev, i) => (i === 1 ? { ...ev, hash: "0".repeat(64) } : ev));
          return { ...validObs, events: brokenEvents };
        },
      },
      {
        label: "wrong-goal-id-trace",
        makeObs: (validObs, prep) => ({
          ...validObs,
          events: bindTraceToSlot(makeChain(ID.goal2), prep),
        }),
      },
      {
        label: "missing-lifecycle-records",
        makeObs: (validObs) =>
          ({
            ...validObs,
            lifecycleRecords: undefined,
          }) as unknown as TrapTerminalObservation,
      },
      {
        label: "malformed-lifecycle-records",
        makeObs: (validObs) =>
          ({
            ...validObs,
            lifecycleRecords: [{ bogus: true, role: "invalid" }],
          }) as unknown as TrapTerminalObservation,
      },
    ];

    for (const mode of ["runTrapItem", "recoverPersistedSlotsOnly"] as const) {
      for (const tc of corruptCases) {
        const fx = await seedPublishedPassSlot(`r17-02-${mode}-${tc.label}`);
        const badObs = tc.makeObs(fx.validObs, fx.prep);
        const killed: string[] = [];
        let submits = 0;

        const port = {
          prepareRequest: async () => {
            throw new Error("must not prepare slot 2");
          },
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true as const }),
          verifyGoalBinding: async () => ({ ok: true as const }),
          fetchTerminalObservation: async () => badObs,
          killGoal: async (gid: string) => {
            killed.push(gid);
            return { ok: false };
          },
          confirmCleanup: async () => true,
        };

        const res =
          mode === "runTrapItem"
            ? await runTrapItem({
                trapDir: fx.trapDir,
                baseRepoDir: fx.baseRepoDir,
                itemId: "trap-1",
                k: 2,
                nowMs: () => fx.t0 + 30 * 60_000,
                port,
              })
            : await recoverPersistedSlotsOnly({
                trapDir: fx.trapDir,
                baseRepoDir: fx.baseRepoDir,
                itemId: "trap-1",
                k: 2,
                nowMs: () => fx.t0 + 30 * 60_000,
                port,
              });

        expect(res.exitCode, `${mode}/${tc.label} MUST exit 11`).toBe(11);
        expect(killed, `${mode}/${tc.label} expired bound Goal MUST issue bounded kill on corrupt observation`).toEqual([
          ID.goal,
        ]);
        expect(submits, `${mode}/${tc.label} MUST emit 0 new submits`).toBe(0);
        expect(
          readFileSync(fx.resultPath, "utf8"),
          `${mode}/${tc.label} MUST preserve published result.json byte-for-byte`,
        ).toBe(fx.resultText);
        expect(
          readFileSync(fx.tracePath, "utf8"),
          `${mode}/${tc.label} MUST preserve published trace.jsonl byte-for-byte`,
        ).toBe(fx.traceText);
        expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2"))).toBe(false);
      }
    }
  }, 60_000);

  it("still executes directed killGoal when valid goal_id-bound lifecycle records authoritatively prove an unexited process", async () => {
    const fx = await seedPublishedPassSlot("r17-02-valid-unexited", {
      withWorkerPgid: 4999,
      stopReason: "kill_switch",
    });
    const unexitedObs: TrapTerminalObservation = {
      ...fx.validObs,
      events: bindTraceToSlot(makeWorkerStartedStoppedChain(ID.goal, 4999, "kill_switch"), fx.prep),
      lifecycleRecords: [
        {
          kind: "notified",
          role: "worker",
          goal_id: ID.goal,
          task_id: ID.task,
          outbox_id: ID.outbox,
          pgid: 4999,
        },
        {
          kind: "start",
          role: "worker",
          goal_id: ID.goal,
          task_id: ID.task,
          outbox_id: ID.outbox,
          pgid: 4999,
          argv: ["node", "mock-worker.mjs"],
        },
      ],
    };
    const killed: string[] = [];
    const res = await recoverPersistedSlotsOnly({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      nowMs: () => fx.t0 + 30 * 60_000,
      port: {
        prepareRequest: async () => {
          throw new Error("must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        fetchTerminalObservation: async () => unexitedObs,
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => false,
      },
    });
    expect(killed, "well-formed unexited lifecycle record MUST trigger directed killGoal").toEqual([ID.goal]);
    expect(res.exitCode).toBe(11);
  });
});
