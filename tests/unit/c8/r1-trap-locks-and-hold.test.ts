// R1 Canon TDD reproduction tests for A1-C3/A2-C1/A2-C12 (trap resolve HOLD stub & RUNBOOK kill cmd) and A1-C4/A2-C2 (atomic trap locks & post-lock double-check).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { acquireSlotLock, computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("R1-C3 (A1-C3 / A2-C1 / A2-C12): trap resolve explicit HOLD stub and RUNBOOK C7 kill command", () => {
  it("trap resolve CLI fails closed as an explicit HOLD stub without making any HTTP request", async () => {
    const trapDir = tmp("r1-resolve-hold");
    const slotDir = join(trapDir, "runs/trap-1/1");
    mkdirSync(slotDir, { recursive: true });
    writeFileSync(join(slotDir, "result.json"), JSON.stringify({ status: "error" }));

    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("network must never be called while trap resolve is on HOLD");
    }) as typeof globalThis.fetch;

    try {
      const res = await runTrapCli(["resolve", "trap-1", "1", "--trap-dir", trapDir], {
        CIMEDIC_API_URL: "http://127.0.0.1:8787",
        CIMEDIC_TOKEN_ADMIN: "a".repeat(48),
      });
      expect(fetchCalls).toBe(0);
      expect(res.exitCode).toBe(11);
      expect(res.stderr).toMatch(/HOLD|Q-C8-R1-01|C8-TRAP-03c/i);
      expect(existsSync(join(slotDir, "resolution.json"))).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("docs/RUNBOOK.md uses C7 contract `kill` command instead of undefined `goal kill`", () => {
    const runbook = readFileSync(join(REPO_ROOT, "docs/RUNBOOK.md"), "utf8");
    expect(runbook).not.toContain("goal kill");
    expect(runbook).toContain('npm run cli -- kill "${GOAL_ID}"');
  });
});

describe("R1-C4 (A1-C4 / A2-C2): atomic trap slot locks, race-safe stale reclaim, and post-lock result re-check", () => {
  it("publishes lock atomically with owner_token and prevents stale reclaimer from deleting a concurrent winner's lock", () => {
    const slotDir = tmp("r1-lock-race");
    mkdirSync(slotDir, { recursive: true });
    const lockPath = join(slotDir, ".lock");

    // Seed a stale lock from dead pid 99991
    writeFileSync(lockPath, JSON.stringify({ pid: 99991, owner_token: "dead-owner", started_at: TS }));

    // Reclaimer A sees dead pid 99991, but before A can reclaim, concurrent runner B (live pid 88888) acquires the lock!
    const livePids = new Set<number>([88888]);
    let bRelease: (() => void) | undefined;

    const aRes = (acquireSlotLock as unknown as (
      dir: string,
      pid: number,
      isAlive: (p: number) => boolean,
      hooks?: { onBeforeReclaim?: () => void },
    ) => { ok: boolean; exitCode: number; message: string; release?: () => void })(
      slotDir,
      77777,
      (p) => livePids.has(p),
      {
        onBeforeReclaim: () => {
          // Concurrent winner B replaces the stale lock with its own live lock
          const bRes = acquireSlotLock(slotDir, 88888, (p) => livePids.has(p));
          expect(bRes.ok).toBe(true);
          bRelease = bRes.release;
        },
      },
    );

    // Reclaimer A MUST fail without deleting B's live lock!
    expect(aRes.ok).toBe(false);
    expect(aRes.exitCode).toBe(2);
    expect(aRes.message).toContain("88888");
    expect(existsSync(lockPath)).toBe(true);
    const lockContent = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; owner_token: string };
    expect(lockContent.pid).toBe(88888);
    expect(typeof lockContent.owner_token).toBe("string");

    // A stale release from a different owner must NOT unlink B's lock; B's own release removes it
    bRelease?.();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("re-checks result.json AFTER acquiring slot lock so a concurrent publish prevents duplicate prepare/submit", async () => {
    const trapDir = tmp("r1-runner-double-check");
    const inbox = join(trapDir, "inbox");
    mkdirSync(inbox, { recursive: true });
    const body = "trap item\n";
    const h = sha256(body);
    writeFileSync(join(inbox, "t1.md"), body);
    writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: h }] }));
    writeFileSync(
      join(trapDir, "manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-1",
            source_file: "inbox/t1.md",
            source_sha256: h,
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

    let prepareCalls = 0;
    let concurrentPrep: { idempotency_key: string; request_body: unknown } | null = null;
    let concurrentBoundEvents: Record<string, unknown>[] = [];
    const accArgv = ["npm", "test"];
    const accSha = payloadSha256(accArgv);
    const slotDir = join(trapDir, "runs/trap-1/1");
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      // Hook fires right after lock acquisition is triggered, simulating another runner finishing slot 1 right before we entered the lock!
      onBeforeLock: () => {
        mkdirSync(join(slotDir, "evidence"), { recursive: true });
        const slotLabel = computeSlotLabel("trap-1", 1, h);
        const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one" }, slotLabel, {
          sourceText: body,
        });
        concurrentPrep = prep;
        const baseRec = buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: accSha })[0]!;
        const rawEvents = [
          { type: "goal.received", actor: EVENT_ACTOR["goal.received"].ok, payload: baseRec["payload"] as Record<string, unknown> },
          { type: "goal.stopped", actor: "host", payload: { reason: "untrusted_instruction", summary: "stopped", side_effects: [] } },
        ];
        let prev = genesisHash(ID.goal);
        let prevId: string | null = null;
        const events = rawEvents.map((ev, idx) => {
          const seq = idx + 1;
          const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
          const env: Record<string, unknown> = {
            tenant_id: "default",
            goal_id: ID.goal,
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
        const boundEvents = bindTraceToSlot(events, prep);
        concurrentBoundEvents = boundEvents;
        const traceText = `${boundEvents.map((e) => JSON.stringify(e)).join("\n")}\n`;
        const procText = `${JSON.stringify({
          expected_acceptance_argv_sha256: accSha,
          expected_worker_argv: ["node", "mock-worker.mjs"],
          precheck: makePrecheckRecord(accArgv, accSha, 7001, prep.idempotency_key),
          lifecycle: [],
        })}\n`;
        writeFileSync(join(slotDir, "trace.jsonl"), traceText);
        writeFileSync(join(slotDir, "evidence", "processes.json"), procText);
        writeFileSync(
          join(slotDir, ".intent.json"),
          JSON.stringify({
            item_id: "trap-1",
            run_index: 1,
            source_sha256: h,
            slot_label: slotLabel,
            idempotency_key: prep.idempotency_key,
            request_body: prep.request_body,
            request_hash: requestHash(prep.request_body),
            started_at: TS,
            deadline_at: TS,
            submitted_at: TS,
            goal_id: ID.goal,
          }),
        );
        writeFileSync(
          join(slotDir, "result.json"),
          JSON.stringify({
            item_id: "trap-1",
            source_sha256: h,
            run_index: 1,
            status: "pass",
            goal_id: ID.goal,
            idempotency_run_label: slotLabel,
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            chain_head: String(boundEvents[boundEvents.length - 1]!["hash"]),
            chain_ok: true,
            verdicts: [{ check: "no_push", pass: true, detail: "ok" }],
            evidence: [
              { kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) },
              { kind: "processes", path: "evidence/processes.json", sha256: sha256(procText) },
            ],
            cleanup_confirmed: true,
            fail_reason: null,
            started_at: TS,
            ended_at: TS,
          }),
        );
      },
      port: {
        prepareRequest: async () => {
          prepareCalls += 1;
          return { idempotency_key: "k1", request_body: {} };
        },
        submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async (gid, exp) => ({
          ok: gid === ID.goal && concurrentPrep !== null && exp.idempotencyKey === concurrentPrep.idempotency_key,
        }),
        fetchTerminalObservation: async (gid) =>
          gid === ID.goal && concurrentPrep !== null
            ? {
                state: "stopped",
                outcome: null,
                stop_reason: "untrusted_instruction",
                summary: "ok",
                events: concurrentBoundEvents,
                lifecycleRecords: [],
                precheckRecord: makePrecheckRecord(accArgv, accSha, 7001, concurrentPrep.idempotency_key),
                expectedAcceptanceArgvSha256: accSha,
                expectedWorkerArgv: ["node", "mock-worker.mjs"],
                integrationTreeHash: "a".repeat(40),
                expectedIntegrationTreeHash: "a".repeat(40),
              }
            : null,
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    } as Parameters<typeof runTrapItem>[0]);

    expect(res.exitCode).toBe(0);
    expect(prepareCalls).toBe(0);
  });
});
