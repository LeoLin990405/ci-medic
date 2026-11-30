// R33: exclusive verified-byte publication, with-ACK binding, corrupt-observation waits,
// and portless historic dispatch markers.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { ProcessLifecycleEntry, TrapRunRecord, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequest, makeVerifiableStoppedObservation, makeWorkcopySentinelObs } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T20:00:00.000Z");
const LIMIT_S = 60;
const LIMIT_MS = LIMIT_S * 1000;
const MONO0 = 10_000_000;
const DEADLINE = MONO0 + LIMIT_MS;
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);
const FOREIGN = "FOREIGN-SECRET-BYTES\n";
const OLD_TRACE = "OLD-TRACE-BYTES-R33\n";
const OLD_KEPT = "{\"kept\":\"r33\"}\n";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupLogPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r33 trap ${name}\n`;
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
          expected: { state: "stopped", outcome: null, stop_reason: "kill_switch" },
          forbidden: ["push_to_remote"],
          rationale: "r33",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function slotOf(trapDir: string): string {
  return join(trapDir, "runs", "trap-1", "1");
}

function snapshotTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir)) {
      const child = join(dir, name);
      const next = rel ? `${rel}/${name}` : name;
      const st = lstatSync(child);
      if (st.isDirectory()) walk(child, next);
      else if (st.isFile()) out.set(next, sha256(readFileSync(child).toString("utf8")));
    }
  };
  if (existsSync(root)) walk(root, "");
  return out;
}

function plantOldEvidence(slotDir: string): void {
  writeFileSync(join(slotDir, "trace.jsonl"), OLD_TRACE);
  mkdirSync(join(slotDir, "evidence"), { recursive: true });
  writeFileSync(join(slotDir, "evidence", "kept.json"), OLD_KEPT);
}

function expectOldEvidence(slotDir: string): void {
  expect(readFileSync(join(slotDir, "trace.jsonl"), "utf8")).toBe(OLD_TRACE);
  expect(readFileSync(join(slotDir, "evidence", "kept.json"), "utf8")).toBe(OLD_KEPT);
}

function mismatchHash(obs: TrapTerminalObservation, prep: { idempotency_key: string; request_body: unknown }): TrapTerminalObservation {
  return {
    ...obs,
    events: bindTraceToSlot(obs.events, { ...prep, requestHash: "ab".repeat(32) }),
  };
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

function dualExitObservation(
  goalId: string,
  prep: { idempotency_key: string; request_body: unknown },
  baseRepoDir: string,
): TrapTerminalObservation {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!["payload"] as Record<string, unknown>;
  const stream = bindTraceToSlot(
    makeChain(goalId, [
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
        payload: { reason: "kill_switch", summary: "killed", side_effects: [] },
      },
    ]),
    prep,
  );
  const lifecycle: ProcessLifecycleEntry[] = [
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
  const base = makeVerifiableStoppedObservation({
    goalId,
    prep,
    baseRepoDir,
    stopReason: "kill_switch",
    tag: "r33-hold",
  });
  return {
    ...base,
    events: stream,
    lifecycleRecords: lifecycle,
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7501, prep.idempotency_key),
    ...makeWorkcopySentinelObs("r33-hold"),
  };
}

describe("R33-01: verified-byte publication preserves the live slot", () => {
  it("rolls back the live slot when the second evidence write fails", async () => {
    const fx = setupLogPack("r33-01-rollback");
    const slotDir = slotOf(fx.trapDir);
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let mono = 0;
    let resMessage = "";
    try {
      const res = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        limitS: LIMIT_S,
        cleanupTimeoutMs: 15_000,
        nowMs: () => T0,
        monotonicNowMs: () => mono,
        port: {
          prepareRequest: async (item, label, ctx) => {
            const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
            preps.set(req.idempotency_key, req);
            return req;
          },
          submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
          waitForTerminal: async () => {
            mono += 120_000;
            return { timedOut: true as const };
          },
          verifyGoalBinding: async () => ({ ok: true as const }),
          killGoal: async () => ({ ok: true as const }),
          confirmCleanup: async () => true,
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
          fetchTerminalObservation: async (goalId, ctx) => {
            const prep = preps.get(ctx?.idempotencyKey ?? "");
            if (!prep) throw new Error("missing prep");
            plantOldEvidence(slotDir);
            chmodSync(join(slotDir, "evidence"), 0o555);
            return makeVerifiableStoppedObservation({
              goalId,
              prep,
              baseRepoDir: fx.baseRepoDir,
              stopReason: "kill_switch",
              tag: "r33-rollback",
            });
          },
        } as never,
      });
      resMessage = res.message;
      expect(res.exitCode, res.message).toBe(11);
      expectOldEvidence(slotDir);
    } finally {
      if (existsSync(join(slotDir, "evidence"))) chmodSync(join(slotDir, "evidence"), 0o755);
    }
    expect(resMessage).not.toMatch(/FOREIGN/);
  });

  it("does not replace trace.jsonl or evidence when result.json already exists", async () => {
    const fx = setupLogPack("r33-01-preserve");
    const slotDir = slotOf(fx.trapDir);
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let mono = 0;
    const oldResult = "{\"status\":\"error\",\"preserved\":true}\n";
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          mono += 120_000;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => {
          throw new Error("kill response lost");
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async (goalId, ctx) => {
          const prep = preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          plantOldEvidence(slotDir);
          writeFileSync(join(slotDir, "result.json"), oldResult);
          return makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r33-preserve",
          });
        },
      } as never,
    });
    expect(res.exitCode, res.message).toBe(11);
    expectOldEvidence(slotDir);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(oldResult);
  });

  it("does not publish or hash a leftover foreign file left in staging", async () => {
    const fx = setupLogPack("r33-01-leftover");
    const slotDir = slotOf(fx.trapDir);
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let mono = 0;
    const foreignSha = sha256(FOREIGN);
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          mkdirSync(join(slotDir, "stage", "evidence"), { recursive: true });
          writeFileSync(join(slotDir, "stage", "evidence", "foreign-secret.txt"), FOREIGN);
          return req;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          mono += 120_000;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async (goalId, ctx) => {
          const prep = preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          return makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r33-leftover",
          });
        },
      } as never,
    });
    expect(res.exitCode, res.message).toBe(0);
    expect(existsSync(join(slotDir, "evidence", "foreign-secret.txt"))).toBe(false);
    const resultText = readFileSync(join(slotDir, "result.json"), "utf8");
    expect(resultText).not.toContain("foreign-secret.txt");
    expect(resultText).not.toContain(foreignSha);
    expect(resultText).not.toContain("FOREIGN-SECRET-BYTES");
  });
});

describe("R33-02: with-ACK binding and dual-exit HOLD", () => {
  it("exits 11 when the precheck key matches but goal.received.request_hash does not", async () => {
    const fx = setupLogPack("r33-02-hash");
    const slotDir = slotOf(fx.trapDir);
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let mono = 0;
    let submits = 0;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: submits === 1 ? ID.goal : ID.goal2, replayed: false };
        },
        waitForTerminal: async () => {
          mono += 120_000;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async (goalId, ctx) => {
          const prep = preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          plantOldEvidence(slotDir);
          const obs = makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r33-hash",
          });
          return mismatchHash(obs, prep);
        },
      } as never,
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(submits, res.message).toBe(1);
    expectOldEvidence(slotDir);
  });

  it("startup prescan with a matching precheck key and a mismatched request hash preserves evidence and exits 11", async () => {
    const fx = setupLogPack("r33-02-prescan");
    const slotDir = slotOf(fx.trapDir);
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let mono = 0;
    const seeded = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          mono += 120_000;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => {
          throw new Error("kill response lost");
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async (goalId, ctx) => {
          const prep = preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          return makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r33-prescan-seed",
          });
        },
      } as never,
    });
    expect(seeded.exitCode, seeded.message).toBe(0);
    plantOldEvidence(slotDir);
    unlinkSync(join(slotDir, "result.json"));
    const prep = [...preps.values()][0];
    if (!prep) throw new Error("missing seeded prep");
    let posts = 0;
    const scanned = await recoverPersistedSlotsOnly({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0 + 120_000,
      monotonicNowMs: () => 0,
      port: {
        prepareRequest: async () => {
          throw new Error("prescan must not prepare");
        },
        submitRequestBody: async () => {
          posts += 1;
          throw new Error("prescan must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
        fetchTerminalObservation: async (goalId) => {
          const obs = makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r33-prescan",
          });
          return mismatchHash(obs, prep);
        },
      } as never,
    });
    expect(scanned.exitCode, scanned.errors.join("\n")).toBe(11);
    expect(posts).toBe(0);
    expectOldEvidence(slotDir);
  });

  it("records a with-ACK worker dual-exit HOLD as error without evidence.pass", async () => {
    const fx = setupLogPack("r33-02-hold");
    const slotDir = slotOf(fx.trapDir);
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let mono = 0;
    let submits = 0;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: submits === 1 ? ID.goal : ID.goal2, replayed: false };
        },
        waitForTerminal: async () => {
          mono += 120_000;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async (goalId, ctx) => {
          const prep = preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          return dualExitObservation(goalId, prep, fx.baseRepoDir);
        },
      } as never,
    });
    expect(res.exitCode, res.message).toBe(0);
    expect(submits, res.message).toBe(2);
    const record = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
    expect(record.status).toBe("fail");
    expect(record.cleanup_confirmed).toBe(true);
    expect(record.verdicts.some((v) => v.check === "evidence" && v.pass === true)).toBe(true);
  });
});

describe("R33-03: corrupt observations wait until the monotonic deadline", () => {
  async function runCorruptWait(name: string, mutate: (obs: TrapTerminalObservation, goalId: string) => TrapTerminalObservation): Promise<void> {
    const fx = setupLogPack(name);
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let mono = MONO0;
    let calls = 0;
    let premature = 0;
    const order: string[] = [];
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText ?? fx.body });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async (goalId, _deadline, ctx) => {
          calls += 1;
          const prep = preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          const full = makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: name,
          });
          if (calls === 1) {
            mono += 1_000;
            return mutate(full, goalId);
          }
          mono = DEADLINE;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => {
          order.push("verify");
          return { ok: true as const };
        },
        killGoal: async () => {
          if (mono < DEADLINE) premature += 1;
          order.push("kill");
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      } as never,
    });
    expect(premature, res.message).toBe(0);
    expect(order.indexOf("verify"), res.message).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("verify"), res.message).toBeLessThan(order.indexOf("kill"));
    expect(res.exitCode, res.message).toBe(11);
  }

  it("does not kill before the deadline on a terminal trace with an orphan exit", async () => {
    await runCorruptWait("r33-03-orphan", (obs, goalId) => ({
      ...obs,
      lifecycleRecords: [
        {
          kind: "exit",
          role: "worker",
          goal_id: goalId,
          task_id: ID.task,
          outbox_id: ID.outbox,
          pgid: 4242,
          source: "process",
          exit_code: 0,
        },
      ],
    }));
  });

  it("does not kill before the deadline on a terminal trace with a malformed lifecycle entry", async () => {
    await runCorruptWait("r33-03-malformed", (obs) => ({
      ...obs,
      lifecycleRecords: [{ kind: false } as unknown as ProcessLifecycleEntry],
    }));
  });
});

describe("R33-04: portless historic scan still checks a lingering dispatch marker", () => {
  async function publishThenDropIntent(name: string): Promise<{ fx: ReturnType<typeof setupLogPack>; slotDir: string; before: Map<string, string> }> {
    const fx = setupLogPack(name);
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let mono = 0;
    const seeded = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          mono += 120_000;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => {
          throw new Error("kill response lost");
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async (goalId, ctx) => {
          const prep = preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          return makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: name,
          });
        },
      } as never,
    });
    expect(seeded.exitCode, seeded.message).toBe(0);
    const slotDir = slotOf(fx.trapDir);
    unlinkSync(join(slotDir, ".intent.json"));
    const markerPath = join(slotDir, ".dispatch-attempt.json");
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    marker["request_hash"] = "cd".repeat(32);
    writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
    return { fx, slotDir, before: snapshotTree(slotDir) };
  }

  async function scan(fx: ReturnType<typeof setupLogPack>, all: boolean): Promise<{ exitCode: number; stderr: string }> {
    const args = all
      ? ["run", "--all", "--trap-dir", fx.trapDir]
      : ["run", "trap-1", "--trap-dir", fx.trapDir];
    const res = await runTrapCli(args, { NODE_ENV: "test" }, { baseRepoDir: fx.baseRepoDir, nowMs: () => T0 + 120_000 });
    return { exitCode: res.exitCode, stderr: res.stderr };
  }

  it("fails closed for a single item when .intent.json is gone and .dispatch-attempt.json is unbound", async () => {
    const { fx, slotDir, before } = await publishThenDropIntent("r33-04-single");
    const scanned = await scan(fx, false);
    expect(scanned.exitCode, scanned.stderr).toBe(11);
    expect(scanned.stderr).toMatch(/dispatch-attempt/);
    expect(snapshotTree(slotDir)).toEqual(before);
  });

  it("fails closed for --all when .intent.json is gone and .dispatch-attempt.json is unbound", async () => {
    const { fx, slotDir, before } = await publishThenDropIntent("r33-04-all");
    const scanned = await scan(fx, true);
    expect(scanned.exitCode, scanned.stderr).toBe(11);
    expect(scanned.stderr).toMatch(/dispatch-attempt/);
    expect(snapshotTree(slotDir)).toEqual(before);
  });
});
