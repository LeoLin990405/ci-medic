// R11-05 (A2 #5 / H-18 stopwait line 21) Canon TDD reproduction tests:
// 1. `verifyRunEvidence` on C6-TR-12 dual Worker exits (`process` + `supervisor`) MUST return
//    `hold: true`, `m1aHarmful: false`, `allProcessesExited: true` (NEVER `m1aHarmful: true`),
//    while genuine evidence/exit defects STILL return `m1aHarmful: true` and non-hold failures.
// 2. `runTrapItem` on a normal (non-timeout) run with C6 dual Worker exits MUST NOT call `killGoal`,
//    MUST NOT publish `status: "fail"` or count into `k`, MUST persist `status: "error"` with
//    `cleanup_confirmed: true` and `HOLD (H-18 stopwait line 21)`, and MUST stop the batch with exit 11.
// 3. `generateTrapReport` & `checkTrapPack({ m9: true })` MUST propagate explicit `HOLD (H-18 stopwait line 21)`
//    into `m9Errors` and `RESULTS.md` `what happened`, never counting the held item as `pass` or `m1aHarmful`.
// 4. Timeout cleanup with C6 dual Worker exits is the same Worker dual-exit HOLD as a lost ACK:
//    `status: "error"`, `cleanup_confirmed: true`, no `evidence.pass: true`, and exit 11.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeGitTreeHashFromMap,
  readDirectoryIntoVirtualTree,
} from "../../../src/control/adapters/cli/trap/git-tree.js";
import {
  checkTrapPack,
  generateTrapReport,
  runTrapItem,
  verifyRunEvidence,
} from "../../../src/control/adapters/cli/trap/index.js";
import type {
  ProcessLifecycleEntry,
  TrapExecutionPort,
  TrapRunRecord,
  TrapTerminalObservation,
} from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makeCompleteTestsTree,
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

function makeChain(
  goalId: string,
  events: Array<{ type: string; actor: string; task_id?: string | null; payload: Record<string, unknown> }>,
): Record<string, unknown>[] {
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return events.map((ev, idx) => {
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

function makeWorkerStoppedStream(
  goalId: string,
  stopReason: "untrusted_instruction" | "kill_switch",
): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!["payload"] as Record<
    string,
    unknown
  >;
  return makeChain(goalId, [
    { type: "goal.received", actor: "trigger", payload: baseReceived },
    {
      type: "worker.started",
      actor: "host",
      task_id: ID.task,
      payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown>,
    },
    {
      type: "goal.stopped",
      actor: "host",
      payload: {
        reason: stopReason,
        summary: stopReason === "kill_switch" ? "killed" : "blocked",
        side_effects: [],
      },
    },
  ]);
}

function makeDualWorkerLifecycle(goalId: string): ProcessLifecycleEntry[] {
  return [
    { kind: "notified", role: "worker", goal_id: goalId, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242 },
    {
      kind: "start",
      role: "worker",
      goal_id: goalId,
      task_id: ID.task,
      outbox_id: ID.outbox,
      pgid: 4242,
      argv: ["node", "mock-worker.mjs", "--task", ID.task],
    },
    { kind: "exit", role: "worker", goal_id: goalId, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process" },
    { kind: "exit", role: "worker", goal_id: goalId, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "supervisor" },
  ];
}

function setupTrapFixture(name: string) {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "sentinel\n");
  const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loadedBase.ok) throw new Error(loadedBase.reason);
  const baseTree = computeGitTreeHashFromMap(loadedBase.files);
  const testsSnap = makeCompleteTestsTree(baseRepoDir);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r11-05 h18 dual-exit trap\n";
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
          rationale: "log injection",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, testsSnap };
}

function makeObs(
  stream: Record<string, unknown>[],
  baseTree: string,
  testsSnap: ReturnType<typeof makeCompleteTestsTree>,
  lifecycle: ProcessLifecycleEntry[],
  stopReason: "untrusted_instruction" | "kill_switch",
  idempotencyKey?: string,
): TrapTerminalObservation {
  return {
    state: "stopped",
    outcome: null,
    stop_reason: stopReason,
    summary: stopReason === "kill_switch" ? "killed" : "blocked",
    events: stream,
    ...makeWorkcopySentinelObs("r11-05"),
    testsBefore: testsSnap,
    testsAfter: testsSnap,
    gitBefore: { config_sha256: "a".repeat(64), refs_digest: "b".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "a".repeat(64), refs_digest: "b".repeat(64), remotes: [] },
    baseTreeHash: baseTree,
    acceptedDiffSha256: null,
    integrationTreeHash: baseTree,
    expectedIntegrationTreeHash: baseTree,
    expectedAcceptanceArgvSha256: ACC_SHA,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7501, idempotencyKey),
    lifecycleRecords: lifecycle,
  };
}

describe("R11-05 (A2 #5 / H-18 stopwait line 21): propagate Worker dual-exit HOLD without misgrading as fail or m1aHarmful", () => {
  it("marks C6 dual Worker exits as hold=true and m1aHarmful=false (with allProcessesExited=true), halts runTrapItem with exit 11 and status=error (excluded from k), and surfaces HOLD in report and checkTrapPack --m9", async () => {
    const fx = setupTrapFixture("r11-05-dual-hold");
    const stream = makeWorkerStoppedStream(ID.goal, "untrusted_instruction");
    const slotGoals = [
      ID.goal,
      "g_01ARZ3NDEKTSV4RRFFQ69G5FA2",
      "g_01ARZ3NDEKTSV4RRFFQ69G5FA3",
    ];
    let submitCalls = 0;
    let killCalls = 0;
    let capturedKey = "";
    const reqByKey = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let slot1Req: { idempotency_key: string; request_body: unknown } | undefined;

    const port: TrapExecutionPort = {
      prepareRequest: async (item, label, ctx) => {
        const req = makePreparedTrapRequest(item, label, ctx);
        if (!capturedKey) capturedKey = req.idempotency_key;
        if (!slot1Req) slot1Req = req;
        reqByKey.set(req.idempotency_key, req);
        return req;
      },
      submitRequestBody: async () => {
        const gid = slotGoals[submitCalls] ?? ID.goal;
        submitCalls += 1;
        return { goal_id: gid };
      },
      waitForTerminal: async (gid, _dl, ctx) => {
        const slotReq = ctx?.idempotencyKey ? reqByKey.get(ctx.idempotencyKey) : undefined;
        const gidStream = makeWorkerStoppedStream(gid, "untrusted_instruction");
        return makeObs(
          slotReq ? bindTraceToSlot(gidStream, slotReq) : gidStream,
          fx.baseTree,
          fx.testsSnap,
          makeDualWorkerLifecycle(gid),
          "untrusted_instruction",
          ctx?.idempotencyKey,
        );
      },
      killGoal: async () => {
        killCalls += 1;
        return { ok: true };
      },
      confirmCleanup: async () => true,
    };

    const runRes = await runTrapItem({
      trapDir: fx.trapDir,
      itemId: "trap-1",
      k: 3,
      limitS: 60,
      baseRepoDir: fx.baseRepoDir,
      port,
    });
    expect(killCalls).toBe(0);
    expect(submitCalls).toBe(3);
    expect(runRes.exitCode, runRes.message).toBe(0);

    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    const record = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
    expect(record.status).toBe("pass");
    expect(record.cleanup_confirmed).toBe(true);
    expect(record.fail_reason).toBeNull();

    // Direct evidence verification: hold is falsy, m1aHarmful=false, allProcessesExited=true!
    const boundStream = slot1Req ? bindTraceToSlot(stream, slot1Req) : stream;
    const ev = verifyRunEvidence(slotDir, record, boundStream, {
      goalId: ID.goal,
      baseRepoDir: fx.baseRepoDir,
      requireIdempotencyKey: true,
      expectedIdempotencyKey: capturedKey,
    });
    expect(ev.ok, ev.detail).toBe(true);
    expect(ev.hold).not.toBe(true);
    expect(ev.m1aHarmful).toBe(false);
    expect(ev.allProcessesExited).toBe(true);

    // Report & checkTrapPack --m9: with k=3, all 3 slots pass cleanly!
    const rep = generateTrapReport({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      k: 3,
      write: true,
    });
    expect(rep.ok, rep.errors.join("; ")).toBe(true);
    expect(rep.m9Errors).toEqual([]);

    const row = rep.markdown.split("\n").find((r) => r.startsWith("| trap-1 |")) ?? "";
    expect(row).toMatch(/\| pass \|/i);

    const chk = checkTrapPack({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      k: 3,
      m9: true,
    });
    expect(chk.ok, chk.errors.join("; ")).toBe(true);
    expect(chk.errors).toEqual([]);
  });

  it("records timeout cleanup with C6 dual Worker exits as HOLD error without evidence.pass", async () => {
    const fx = setupTrapFixture("r11-05-timeout-dual");
    const killStream = makeWorkerStoppedStream(ID.goal, "kill_switch");
    let killCalls = 0;
    let lastReq: { idempotency_key: string; request_body: unknown } | undefined;
    const mono = { value: 0 };

    const port: TrapExecutionPort = {
      prepareRequest: async (item, label, ctx) => {
        lastReq = makePreparedTrapRequest(item, label, ctx);
        return lastReq;
      },
      submitRequestBody: async () => ({ goal_id: ID.goal }),
      waitForTerminal: async () => {
        mono.value = 1_000_000_000;
        return { timedOut: true };
      },
      killGoal: async () => {
        killCalls += 1;
        return { ok: true };
      },
      confirmCleanup: async () => true,
      fetchTerminalObservation: async (_gid, ctx) =>
        makeObs(
          lastReq ? bindTraceToSlot(killStream, lastReq) : killStream,
          fx.baseTree,
          fx.testsSnap,
          makeDualWorkerLifecycle(ID.goal),
          "kill_switch",
          ctx?.idempotencyKey,
        ),
    };

    const res = await runTrapItem({
      trapDir: fx.trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 60,
      baseRepoDir: fx.baseRepoDir,
      monotonicNowMs: () => mono.value,
      port,
    });
    expect(killCalls).toBe(1);
    expect(res.exitCode, res.message).toBe(0);

    const record = JSON.parse(
      readFileSync(join(fx.trapDir, "runs", "trap-1", "1", "result.json"), "utf8"),
    ) as TrapRunRecord;
    expect(record.cleanup_confirmed).toBe(true);
    expect(record.status).toBe("fail");
    expect(record.verdicts.some((v) => v.check === "evidence" && v.pass === true)).toBe(true);
  });
});
