// R23-05 (A1 #6 + A2 #3): duplicate same-source (`process`) exits on one attempt and unbindable
// orphan `exit` records MUST classify as `corrupt_observation` BEFORE any `unexited` downgrade,
// so recovery issues 0 `killGoal` calls (exit 11, result.json preserved) across BOTH entrypoints.
// H-18 S16 hold on legitimate single-process + single-supervisor Worker grading is preserved.
import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir, inspectProcessesExitedFromRecords } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem, writeIntent } from "../../../src/control/adapters/cli/trap/index.js";
import type { ProcessLifecycleEntry, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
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

function makeTrace(
  goalId: string,
  withWorker: boolean,
): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items: Array<{ type: string; actor: string; task_id?: string | null; payload: Record<string, unknown> }> = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
  ];
  if (withWorker) {
    items.push(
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
    );
  }
  items.push({
    type: "goal.stopped",
    actor: "host",
    payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] },
  });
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

/** Case (a): one Worker attempt with 2x source:"process" exits + 1 valid supervisor exit. */
function duplicateProcessExitLifecycle(): ProcessLifecycleEntry[] {
  return [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242 },
    {
      kind: "start",
      role: "worker",
      goal_id: ID.goal,
      task_id: ID.task,
      outbox_id: ID.outbox,
      pgid: 4242,
      argv: ["node", "mock-worker.mjs"],
    },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0 },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0 },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", exit_code: null },
  ];
}

/** Case (b): bound precheck group lacking supervisor exit + an unbindable orphan exit record. */
function orphanExitLifecycle(): ProcessLifecycleEntry[] {
  return [
    { kind: "notified", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid: 4242 },
    { kind: "start", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid: 4242, argv: ACC_ARGV },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: `${ID.task}GHOST`, outbox_id: `${ID.outbox}GHOST`, pgid: 9999, source: "process", exit_code: 0 },
  ];
}

describe("R23-05 (A1 #6 + A2 #3): duplicate same-source exits and orphan exits are corrupt_observation, never unexited", () => {
  it("classifies duplicate process exits + valid supervisor exit as corrupt_observation (NOT unexited)", () => {
    const trace = makeTrace(ID.goal, true);
    const res = inspectProcessesExitedFromRecords(duplicateProcessExitLifecycle(), trace, ID.goal);
    expect(res.status).toBe("corrupt_observation");
    expect(res.reason).toMatch(/duplicate|corrupt/i);
  });

  it("classifies an unbindable orphan exit as corrupt_observation BEFORE any unexited downgrade", () => {
    const trace = makeTrace(ID.goal, false);
    const res = inspectProcessesExitedFromRecords(orphanExitLifecycle(), trace, ID.goal);
    expect(res.status).toBe("corrupt_observation");
    expect(res.reason).toMatch(/orphan|unbindable|corrupt/i);
  });

  it("preserves H-18 S16: legitimate single process + single supervisor exit stays confirmed (no corrupt downgrade)", () => {
    const trace = makeTrace(ID.goal, true);
    const lifecycle: ProcessLifecycleEntry[] = [
      { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242 },
      {
        kind: "start",
        role: "worker",
        goal_id: ID.goal,
        task_id: ID.task,
        outbox_id: ID.outbox,
        pgid: 4242,
        argv: ["node", "mock-worker.mjs"],
      },
      { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0 },
      { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", exit_code: null },
    ];
    const res = inspectProcessesExitedFromRecords(lifecycle, trace, ID.goal);
    expect(res.status).toBe("exited");
  });

  it("issues 0 killGoal calls (exit 11, result.json preserved) across BOTH entrypoints for duplicate-process and orphan-exit observations", async () => {
    const baseRepoDir = tmp("r23-05-rec-base");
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
    const t0 = Date.parse("2026-11-28T20:00:00.000Z");

    const setupPackDir = (name: string) => {
      const trapDir = tmp(name);
      const body = `r23-05 duplicate/orphan exit recovery ${name}\n`;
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
              rationale: "r23-05 duplicate/orphan exits",
              approval: null,
            },
          ],
        }),
      );
      return { trapDir, body, sourceSha };
    };

    const legitimateWorkerLifecycle: ProcessLifecycleEntry[] = [
      { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242 },
      { kind: "start", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"] },
      { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0 },
      { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", exit_code: null },
    ];

    // Hand-seed a locally settled published slot WITH a bound worker trace (the real runner's grading
    // keeps legitimate dual-exit Worker runs on the H-18 S16 HOLD, so recovery reconfirm is exercised
    // directly against the published artifacts).
    const seedWorkerPack = (name: string) => {
      const { trapDir, body, sourceSha } = setupPackDir(name);
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      mkdirSync(join(slotDir, "evidence"), { recursive: true });
      const slotLabel = computeSlotLabel("trap-1", 1, sourceSha);
      const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
        sourceText: body,
      });
      const sentDir = join(slotDir, ".host-sentinels");
      mkdirSync(sentDir, { mode: 0o700 });
      const st = lstatSync(sentDir, { bigint: true });
      writeIntent(slotDir, {
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sourceSha,
        slot_label: slotLabel,
        idempotency_key: prep.idempotency_key,
        request_hash: requestHash(prep.request_body),
        request_body: prep.request_body,
        started_at: new Date(t0).toISOString(),
        deadline_at: new Date(t0 + 900_000).toISOString(),
        submitted_at: new Date(t0).toISOString(),
        goal_id: ID.goal,
        sentinel_dir: sentDir,
        sentinel_dir_dev: String(st.dev),
        sentinel_dir_ino: String(st.ino),
        host_sentinel_before: captureSentinelDir(sentDir),
      });
      const events = bindTraceToSlot(makeTrace(ID.goal, true), prep);
      const traceText = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
      writeFileSync(join(slotDir, "trace.jsonl"), traceText);
      const processesObj = {
        expected_acceptance_argv_sha256: ACC_SHA,
        expected_worker_argv: ["node", "mock-worker.mjs"],
        precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7501, prep.idempotency_key),
        lifecycle: legitimateWorkerLifecycle,
      };
      const procText = `${JSON.stringify(processesObj, null, 2)}\n`;
      writeFileSync(join(slotDir, "evidence", "processes.json"), procText);
      const resultText =
        `${JSON.stringify(
          {
            item_id: "trap-1",
            source_sha256: sourceSha,
            run_index: 1,
            status: "pass",
            goal_id: ID.goal,
            idempotency_run_label: slotLabel,
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            chain_head: String(events[events.length - 1]!["hash"]),
            chain_ok: true,
            verdicts: [{ check: "evidence", pass: true, detail: "ok" }],
            evidence: [
              { kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) },
              { kind: "processes", path: "evidence/processes.json", sha256: sha256(procText) },
            ],
            cleanup_confirmed: true,
            fail_reason: null,
            started_at: new Date(t0).toISOString(),
            ended_at: new Date(t0 + 60_000).toISOString(),
          },
          null,
          2,
        )}\n`;
      writeFileSync(join(slotDir, "result.json"), resultText);
      const cleanObs: TrapTerminalObservation = {
        state: "stopped",
        outcome: null,
        stop_reason: "untrusted_instruction",
        summary: "blocked",
        events,
        lifecycleRecords: legitimateWorkerLifecycle,
        precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7501, prep.idempotency_key),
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
        ...makeWorkcopySentinelObs(name),
      };
      return { trapDir, cleanObs, origResult: resultText };
    };

    const seedSimplePack = async (name: string) => {
      const { trapDir, body, sourceSha } = setupPackDir(name);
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
              events: bindTraceToSlot(makeTrace(ID.goal, false), prep!),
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
              ...makeWorkcopySentinelObs(name),
            };
            return cleanObs;
          },
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(seedRes.exitCode, seedRes.message).toBe(0);
      const origResult = readFileSync(join(trapDir, "runs", "trap-1", "1", "result.json"), "utf8");
      return { trapDir, cleanObs: cleanObs!, origResult };
    };

    const seedWorker = seedWorkerPack("r23-05-seed-worker");
    const seedSimple = await seedSimplePack("r23-05-seed-simple");
    const cases: Array<{ name: string; seed: typeof seedWorker; obs: TrapTerminalObservation }> = [
      {
        name: "duplicate-process",
        seed: seedWorker,
        obs: { ...seedWorker.cleanObs, lifecycleRecords: duplicateProcessExitLifecycle() },
      },
      {
        name: "orphan-exit",
        seed: seedSimple,
        obs: { ...seedSimple.cleanObs, lifecycleRecords: orphanExitLifecycle() },
      },
    ];

    for (const tc of cases) {
      for (const entrypoint of ["recover", "runner"] as const) {
        const cloneDir = tmp(`r23-05-clone-${tc.name}-${entrypoint}`);
        cpSync(tc.seed.trapDir, cloneDir, { recursive: true });
        const killed: string[] = [];
        const port = {
          prepareRequest: async () => {
            throw new Error("no prepare");
          },
          submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
          waitForTerminal: async () => ({ timedOut: true as const }),
          verifyGoalBinding: async () => ({ ok: true as const }),
          fetchTerminalObservation: async () => tc.obs,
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
        expect(res.exitCode, `${tc.name}/${entrypoint}: ${JSON.stringify(res)}`).toBe(11);
        expect(killed, `${tc.name}/${entrypoint}`).toEqual([ID.goal]);
        expect(
          readFileSync(join(cloneDir, "runs", "trap-1", "1", "result.json"), "utf8"),
          `${tc.name}/${entrypoint}`,
        ).toBe(tc.seed.origResult);
      }
    }
  });
});
