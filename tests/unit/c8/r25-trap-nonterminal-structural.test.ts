// R25-03 (A1 #2): Task/Exec structural contradictions MUST be checked BEFORE returning `unexited` on
// a non-terminal trace. One `worker.started` bound to TWO well-formed worker execs, or an extra
// worker exec that cannot bind to this Goal's trace (workerStarts / outboxEnqueued / tasksCreated),
// is `corrupt_observation` (0 killGoal, result.json preserved, exit 11) — never a kill-eligible
// `unexited`. Legitimate in-progress records (single running exec; spawn bound to a pending
// outbox.enqueued before `.started` is appended) stay `unexited`.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir, inspectProcessesExitedFromRecords } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem, writeIntent } from "../../../src/control/adapters/cli/trap/index.js";
import type { ProcessLifecycleEntry, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequest, makeWorkcopySentinelObs } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);
const T0 = Date.parse("2026-11-28T20:00:00.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Build a contract-valid hash-chained NON-TERMINAL trace from explicit event specs. */
function makeChainedTrace(
  goalId: string,
  specs: Array<{ type: string; payload: Record<string, unknown> }>,
): Record<string, unknown>[] {
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return specs.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: typeof ev.payload["task_id"] === "string" ? ev.payload["task_id"] : null,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: (EVENT_ACTOR as Record<string, { ok: string }>)[ev.type]!.ok,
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

function receivedPayload(): Record<string, unknown> {
  const received = buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: ACC_SHA })[0]!;
  return received["payload"] as Record<string, unknown>;
}

/** goal.received + task.created + worker.started (non-terminal). */
function workerStartedTrace(): Record<string, unknown>[] {
  return makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: receivedPayload() },
    { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
    { type: "worker.started", payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown> },
  ]);
}

/** goal.received + task.created + outbox.enqueued (spawn pending, no worker.started yet). */
function pendingOutboxTrace(): Record<string, unknown>[] {
  return makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: receivedPayload() },
    { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
    { type: "outbox.enqueued", payload: EVENT_PAYLOAD["outbox.enqueued"]() as Record<string, unknown> },
  ]);
}

function workerAttempt(pgid: number, taskId: string, outboxId: string, exited: boolean): ProcessLifecycleEntry[] {
  const rows: ProcessLifecycleEntry[] = [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: outboxId, pgid },
    { kind: "start", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: outboxId, pgid, argv: ["node", "mock-worker.mjs"] },
  ];
  if (exited) {
    rows.push(
      { kind: "exit", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: outboxId, pgid, source: "process", exit_code: 0 },
      { kind: "exit", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: outboxId, pgid, source: "supervisor", exit_code: null },
    );
  }
  return rows;
}

/** ONE worker.started bound to TWO structurally complete worker execs (same identity + pgid). */
function duplicateWorkerExecLifecycle(): ProcessLifecycleEntry[] {
  return [...workerAttempt(4242, ID.task, ID.outbox, true), ...workerAttempt(4242, ID.task, ID.outbox, true)];
}

/** One bound worker exec PLUS an extra exec that cannot bind to any trace task/outbox. */
function extraUnbindableWorkerExecLifecycle(): ProcessLifecycleEntry[] {
  return [
    ...workerAttempt(4242, ID.task, ID.outbox, true),
    ...workerAttempt(5252, `${ID.task}GHOST`, `${ID.outbox}GHOST`, true),
  ];
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r25-03 non-terminal structural ${name}\n`;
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
          rationale: "r25-03",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function seedRetiredKnownGoalSlot(trapDir: string, sha: string, body: string): { slotDir: string; origResult: string; prep: { idempotency_key: string; request_body: Record<string, unknown> } } {
  const slotDir = join(trapDir, "runs", "trap-1", "1");
  const sentDir = join(slotDir, ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: body });
  writeIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_hash: requestHash(prep.request_body),
    request_body: prep.request_body,
    started_at: new Date(T0).toISOString(),
    deadline_at: new Date(T0 + 900_000).toISOString(),
    submitted_at: new Date(T0 + 1_000).toISOString(),
    goal_id: ID.goal,
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: captureSentinelDir(sentDir),
  });
  const origResult =
    `${JSON.stringify(
      {
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 1,
        status: "error",
        goal_id: ID.goal,
        idempotency_run_label: slotLabel,
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: false,
        fail_reason: "kill failed or timed out; slot retired",
        started_at: new Date(T0).toISOString(),
        ended_at: new Date(T0 + 910_000).toISOString(),
      },
      null,
      2,
    )}\n`;
  writeFileSync(join(slotDir, "result.json"), origResult);
  return { slotDir, origResult, prep };
}

function makeNonTerminalObs(
  prep: { idempotency_key: string; request_body: unknown },
  trace: Record<string, unknown>[],
  lifecycle: ProcessLifecycleEntry[],
  tag: string,
): TrapTerminalObservation {
  return {
    state: "stopped",
    outcome: null,
    stop_reason: "untrusted_instruction",
    summary: "still running",
    events: bindTraceToSlot(trace, prep),
    lifecycleRecords: lifecycle,
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, prep.idempotency_key),
    expectedAcceptanceArgvSha256: ACC_SHA,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    baseTreeHash: "a".repeat(64),
    acceptedDiffSha256: null,
    integrationTreeHash: "a".repeat(64),
    expectedIntegrationTreeHash: "a".repeat(64),
    testsBefore: [],
    testsAfter: [],
    gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    ...makeWorkcopySentinelObs(tag),
  } as unknown as TrapTerminalObservation;
}

describe("R25-03 (A1 #2): structural Task/Exec contradictions before unexited on non-terminal traces", () => {
  it("inspect: 1 worker.started + 2 well-formed worker execs on a NON-TERMINAL trace => corrupt_observation", () => {
    const slotLabel = computeSlotLabel("trap-1", 1, "d".repeat(64));
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: "x" });
    const trace = bindTraceToSlot(workerStartedTrace(), prep);
    const res = inspectProcessesExitedFromRecords(duplicateWorkerExecLifecycle(), trace, ID.goal);
    expect(res.status, res.reason).toBe("corrupt_observation");
  });

  it("inspect: extra unbindable worker exec on a NON-TERMINAL trace => corrupt_observation", () => {
    const slotLabel = computeSlotLabel("trap-1", 1, "d".repeat(64));
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: "x" });
    const trace = bindTraceToSlot(workerStartedTrace(), prep);
    const res = inspectProcessesExitedFromRecords(extraUnbindableWorkerExecLifecycle(), trace, ID.goal);
    expect(res.status, res.reason).toBe("corrupt_observation");
  });

  it("inspect controls: legitimate in-progress worker and pending-outbox spawn stay unexited", () => {
    const slotLabel = computeSlotLabel("trap-1", 1, "d".repeat(64));
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: "x" });
    const runningTrace = bindTraceToSlot(workerStartedTrace(), prep);
    const running = inspectProcessesExitedFromRecords(workerAttempt(4242, ID.task, ID.outbox, false), runningTrace, ID.goal);
    expect(running.status, running.reason).toBe("unexited");
    const pendingTrace = bindTraceToSlot(pendingOutboxTrace(), prep);
    const pending = inspectProcessesExitedFromRecords(workerAttempt(4242, ID.task, ID.outbox, false), pendingTrace, ID.goal);
    expect(pending.status, pending.reason).toBe("unexited");
  });

  it("BOTH settled recovery entrypoints: duplicate/extra worker execs => exit 11, 0 killGoal, result.json preserved", async () => {
    for (const lifecycle of [duplicateWorkerExecLifecycle(), extraUnbindableWorkerExecLifecycle()]) {
      for (const entrypoint of ["recover", "runner"] as const) {
        const { trapDir, baseRepoDir, sha, body } = setupPack(`r25-03-rec-${entrypoint}-${lifecycle.length}`);
        const { slotDir, origResult, prep } = seedRetiredKnownGoalSlot(trapDir, sha, body);
        const killed: string[] = [];
        const port = {
          prepareRequest: async () => {
            throw new Error("no prepare");
          },
          submitRequestBody: async () => {
            throw new Error("no POST");
          },
          waitForTerminal: async () => ({ timedOut: true as const }),
          verifyGoalBinding: async () => ({ ok: true as const }),
          fetchTerminalObservation: async () => makeNonTerminalObs(prep, workerStartedTrace(), lifecycle, "r25-03-rec"),
          killGoal: async (gid: string) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        };
        const res =
          entrypoint === "recover"
            ? await recoverPersistedSlotsOnly({ trapDir, baseRepoDir, itemId: "trap-1", k: 1, nowMs: () => T0 + 950_000, port })
            : await runTrapItem({ trapDir, baseRepoDir, itemId: "trap-1", k: 1, nowMs: () => T0 + 950_000, port });
        expect(res.exitCode, `${entrypoint}: ${JSON.stringify(res)}`).toBe(11);
        expect(killed, `${entrypoint}: expired over-limit-known Goal must issue bounded kill`).toEqual([ID.goal]);
        expect(readFileSync(join(slotDir, "result.json"), "utf8"), entrypoint).toBe(origResult);
      }
    }
  });
});
