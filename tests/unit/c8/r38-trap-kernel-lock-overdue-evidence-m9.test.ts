// R38 + R39 + R40: the slot kernel mutex must bind the verified inode (Darwin anchored flockRef
// plus an open-fd inode proof, Linux /proc/self/fd; never /dev/fd/N on Darwin under Seatbelt).
// A binding_mismatch keeps the single monotonic wait, then a fresh overdue slot publishes
// fail/timeout or a retired error. Evidence identity is pinned per file through result fsync,
// and M9 reports every missing ref and listed file after RESULTS.md regeneration.
import { createHash } from "node:crypto";
import { existsSync, fsyncSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkTrapPack, generateTrapReport, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import * as slotsMod from "../../../src/control/adapters/cli/trap/slots.js";
import type { RunTrapOptions } from "../../../src/control/adapters/cli/trap/runner.js";
import type { TrapEvidenceRef, TrapRunRecord } from "../../../src/control/adapters/cli/trap/types.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePreparedTrapRequest, makeVerifiableStoppedObservation } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-29T22:00:00.000Z");
const LIMIT_S = 60;
const LIMIT_MS = LIMIT_S * 1000;
const MONO0 = 10_000_000;
const WAIT_DEADLINE_MONO = MONO0 + LIMIT_MS;
const GOAL3 = `g_01JD${"0".repeat(20)}G3`;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function goalForSubmit(n: number): string {
  if (n === 1) return ID.goal;
  if (n === 2) return ID.goal2;
  return GOAL3;
}

function setupLogPack(name: string): { trapDir: string; baseRepoDir: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r38 trap ${name}\n`;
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
          rationale: "r38",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir };
}

function slotDirOf(trapDir: string, n = 1): string {
  return join(trapDir, "runs", "trap-1", String(n));
}

type Prep = { idempotency_key: string; request_body: unknown };

async function seedTerminal(name: string, k = 1): Promise<{ trapDir: string; baseRepoDir: string; resultBytes: Buffer; prep: Prep }> {
  const fx = setupLogPack(name);
  const preps = new Map<string, Prep>();
  let submits = 0;
  const seeded = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k,
    limitS: LIMIT_S,
    nowMs: () => T0,
    port: {
      prepareRequest: async (item, label, ctx) => {
        const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
        preps.set(req.idempotency_key, req);
        return req;
      },
      submitRequestBody: async () => {
        submits += 1;
        return { goal_id: goalForSubmit(submits), replayed: false };
      },
      waitForTerminal: async () => {
        const prep = [...preps.values()].at(-1);
        if (!prep) throw new Error("missing prep");
        return makeVerifiableStoppedObservation({
          goalId: goalForSubmit(submits),
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: `${name}-${String(submits)}`,
        });
      },
      verifyGoalBinding: async () => ({ ok: true as const }),
      killGoal: async () => ({ ok: true as const }),
      confirmCleanup: async () => true,
    },
  });
  expect(seeded.exitCode, seeded.message).toBe(0);
  expect(submits).toBe(k);
  const prep = [...preps.values()][0];
  if (!prep) throw new Error("missing seeded prep");
  return { ...fx, resultBytes: readFileSync(join(slotDirOf(fx.trapDir), "result.json")), prep };
}

function swapEvidenceDuringResultFsync(slotDir: string): { swapped: () => boolean } {
  let did = false;
  return {
    swapped: () => did,
    // attached below via the closure stored on the function object
    ...({
      fsyncFd(fd: number) {
        fsyncSync(fd);
        if (did || !existsSync(slotDir)) return;
        if (!readdirSync(slotDir).some((name) => name.startsWith(".tmp-result-"))) return;
        const evidence = join(slotDir, "evidence");
        if (!existsSync(evidence)) return;
        did = true;
        renameSync(evidence, `${evidence}.saved`);
        mkdirSync(evidence);
        writeFileSync(join(evidence, "canary"), "FOREIGN");
      },
    } as { fsyncFd(fd: number): void }),
  };
}

describe("R38-01: slot kernel lock path is a real cross-process mutex on darwin and linux", () => {
  it("opens SQLite on the pinned flock path on darwin and on /proc/self/fd on linux", () => {
    const resolveDbPath = (slotsMod as { slotKernelLockDatabasePath?: (fd: number, flockRef: string, platform?: string) => string })
      .slotKernelLockDatabasePath;
    expect(typeof resolveDbPath, "slot lock must expose the database path used for the kernel mutex").toBe("function");
    const path = resolveDbPath!(7, "./.lock.flock", "darwin");
    expect(path).toBe("./.lock.flock");
    expect(path).not.toContain("/dev/fd/");
    expect(resolveDbPath!(7, "./.lock.flock", "linux")).toBe("/proc/self/fd/7");
  });
});

describe("R38-02: overdue Goals are stopped when the terminal read is missing or mis-bound", () => {
  it("kills once when fetchTerminalObservation is omitted after binding is verified", async () => {
    const seeded = await seedTerminal("r38-02-missing-fetch");
    const resultPath = join(slotDirOf(seeded.trapDir), "result.json");
    const killed: string[] = [];
    const res = await runTrapItem({
      trapDir: seeded.trapDir,
      baseRepoDir: seeded.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 900,
      nowMs: () => T0 + 120_000,
      port: {
        prepareRequest: async () => {
          throw new Error("recovery must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("recovery must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(readFileSync(resultPath)).toEqual(seeded.resultBytes);
    expect(existsSync(slotDirOf(seeded.trapDir, 2))).toBe(false);
  }, 20_000);

  it("keeps waiting on binding_mismatch until the monotonic deadline, then publishes fail/timeout and recovers those bytes", async () => {
    const fx = setupLogPack("r39-01-confirmed-publish");
    let mono = MONO0;
    const wall = T0;
    const preps = new Map<string, Prep>();
    let submits = 0;
    let polls = 0;
    let killAtMono = -1;
    const killed: string[] = [];
    let trusted: ReturnType<typeof makeVerifiableStoppedObservation> | undefined;
    const mismatch = () => {
      const prep = [...preps.values()].at(-1);
      if (!prep) throw new Error("missing prep");
      const obs = makeVerifiableStoppedObservation({
        goalId: ID.goal,
        prep,
        baseRepoDir: fx.baseRepoDir,
        stopReason: "kill_switch",
        tag: "r39-01-mismatch",
      });
      return {
        ...obs,
        events: bindTraceToSlot(obs.events, {
          externalRef: "other-api-ref-01",
          requestBody: prep.request_body,
          source: "api",
        }),
      };
    };
    const trustedObs = () => {
      const prep = [...preps.values()].at(-1);
      if (!prep) throw new Error("missing prep");
      trusted ??= makeVerifiableStoppedObservation({
        goalId: ID.goal,
        prep,
        baseRepoDir: fx.baseRepoDir,
        stopReason: "kill_switch",
        tag: "r39-01-trusted",
      });
      return trusted;
    };
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 2_000,
      nowMs: () => wall,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => {
          polls += 1;
          if (polls >= 2) mono = WAIT_DEADLINE_MONO;
          return mismatch();
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killAtMono = mono;
          killed.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async () => trustedObs(),
      },
    });
    expect(polls, res.message).toBeGreaterThanOrEqual(2);
    expect(killAtMono, res.message).toBeGreaterThanOrEqual(WAIT_DEADLINE_MONO);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(submits).toBe(1);
    expect(res.exitCode, res.message).toBe(0);
    const resultPath = join(slotDirOf(fx.trapDir), "result.json");
    const published = JSON.parse(readFileSync(resultPath, "utf8")) as {
      status: string;
      fail_reason: string;
      cleanup_confirmed: boolean;
      goal_id: string;
    };
    expect(published.status).toBe("fail");
    expect(published.fail_reason).toBe("timeout");
    expect(published.cleanup_confirmed).toBe(true);
    expect(published.goal_id).toBe(ID.goal);
    const bytes = readFileSync(resultPath);
    const killedAgain: string[] = [];
    let resubmits = 0;
    const again = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 2_000,
      nowMs: () => T0 + 120_000,
      monotonicNowMs: () => WAIT_DEADLINE_MONO + 5_000,
      port: {
        prepareRequest: async () => {
          resubmits += 1;
          throw new Error("restart must not prepare a new slot");
        },
        submitRequestBody: async () => {
          resubmits += 1;
          throw new Error("restart must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killedAgain.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async () => trustedObs(),
      },
    });
    expect(again.exitCode, again.message).toBe(0);
    expect(killedAgain, again.message).toEqual([]);
    expect(resubmits).toBe(0);
    expect(readFileSync(resultPath)).toEqual(bytes);
    expect(existsSync(slotDirOf(fx.trapDir, 2))).toBe(false);
  }, 20_000);

  it("still kills after the monotonic deadline when the wall clock jumps backward", async () => {
    const fx = setupLogPack("r39-01-wall-backward");
    let mono = MONO0;
    let wall = T0 + 120_000;
    const preps = new Map<string, Prep>();
    let polls = 0;
    const killed: string[] = [];
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 2_000,
      nowMs: () => wall,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          polls += 1;
          wall = T0 - 86_400_000;
          if (polls >= 2) mono = WAIT_DEADLINE_MONO;
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          const obs = makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r39-01-back",
          });
          return {
            ...obs,
            events: bindTraceToSlot(obs.events, {
              externalRef: "other-api-ref-01",
              requestBody: prep.request_body,
              source: "api",
            }),
          };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async () => {
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          return makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r39-01-back-trusted",
          });
        },
      },
    });
    expect(polls, res.message).toBeGreaterThanOrEqual(2);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(wall).toBeLessThan(T0);
  }, 20_000);

  it("does not kill a binding_mismatch on a wall-clock forward jump before the monotonic deadline", async () => {
    const fx = setupLogPack("r39-01-wall-forward");
    let mono = MONO0;
    let wall = T0;
    const preps = new Map<string, Prep>();
    let polls = 0;
    let killAtPoll = -1;
    let killAtMono = -1;
    const killed: string[] = [];
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 2_000,
      nowMs: () => wall,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          polls += 1;
          if (polls === 1) wall = T0 + 120_000;
          if (polls >= 3) mono = WAIT_DEADLINE_MONO;
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          const obs = makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r39-01-forward",
          });
          return {
            ...obs,
            events: bindTraceToSlot(obs.events, {
              externalRef: "other-api-ref-01",
              requestBody: prep.request_body,
              source: "api",
            }),
          };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killAtPoll = polls;
          killAtMono = mono;
          killed.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async () => {
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          return makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r39-01-forward-trusted",
          });
        },
      },
    });
    expect(killed, res.message).toEqual([ID.goal]);
    expect(killAtPoll, res.message).toBeGreaterThanOrEqual(3);
    expect(killAtMono, res.message).toBeGreaterThanOrEqual(WAIT_DEADLINE_MONO);
    expect(wall).toBeGreaterThanOrEqual(T0 + 120_000);
  }, 20_000);

  it("issues 0 kills when independent identity verification fails after the monotonic deadline", async () => {
    const fx = setupLogPack("r39-01-verify-fail-fresh");
    let mono = MONO0;
    const preps = new Map<string, Prep>();
    let polls = 0;
    let verifyCalls = 0;
    const killed: string[] = [];
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 2_000,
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
          polls += 1;
          if (polls >= 2) mono = WAIT_DEADLINE_MONO;
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          const obs = makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r39-01-verify",
          });
          return {
            ...obs,
            events: bindTraceToSlot(obs.events, {
              externalRef: "other-api-ref-01",
              requestBody: prep.request_body,
              source: "api",
            }),
          };
        },
        verifyGoalBinding: async () => {
          verifyCalls += 1;
          return { ok: false as const, reason: "identity rejected" };
        },
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(polls, res.message).toBeGreaterThanOrEqual(2);
    expect(verifyCalls, res.message).toBeGreaterThanOrEqual(1);
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([]);
    expect(res.message).toMatch(/identity rejected|verifyGoalBinding/i);
    expect(existsSync(join(slotDirOf(fx.trapDir), "result.json"))).toBe(false);
    expect(existsSync(slotDirOf(fx.trapDir, 2))).toBe(false);
  }, 20_000);

  it("publishes a retired error and halts the batch when overdue cleanup is unconfirmed, then keeps those bytes on restart", async () => {
    const fx = setupLogPack("r39-02-unconfirmed");
    let mono = MONO0;
    const preps = new Map<string, Prep>();
    let polls = 0;
    const killed: string[] = [];
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 2_000,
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
          polls += 1;
          if (polls >= 2) mono = WAIT_DEADLINE_MONO;
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          const obs = makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r39-02-unconfirmed",
          });
          return {
            ...obs,
            events: bindTraceToSlot(obs.events, {
              externalRef: "other-api-ref-01",
              requestBody: prep.request_body,
              source: "api",
            }),
          };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => false,
      },
    });
    expect(polls, res.message).toBeGreaterThanOrEqual(2);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(res.exitCode, res.message).toBe(11);
    const resultPath = join(slotDirOf(fx.trapDir), "result.json");
    const published = JSON.parse(readFileSync(resultPath, "utf8")) as {
      status: string;
      cleanup_confirmed: boolean;
      goal_id: string;
    };
    expect(published.status).toBe("error");
    expect(published.cleanup_confirmed).toBe(false);
    expect(published.goal_id).toBe(ID.goal);
    expect(existsSync(slotDirOf(fx.trapDir, 2))).toBe(false);
    const bytes = readFileSync(resultPath);
    const killedAgain: string[] = [];
    let resubmits = 0;
    const again = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 2_000,
      nowMs: () => T0,
      monotonicNowMs: () => WAIT_DEADLINE_MONO,
      port: {
        prepareRequest: async () => {
          resubmits += 1;
          throw new Error("restart must not prepare");
        },
        submitRequestBody: async () => {
          resubmits += 1;
          throw new Error("restart must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killedAgain.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => false,
      },
    });
    expect(again.exitCode, again.message).toBe(11);
    expect(killedAgain, again.message).toEqual([]);
    expect(resubmits).toBe(0);
    expect(readFileSync(resultPath)).toEqual(bytes);
    expect(existsSync(slotDirOf(fx.trapDir, 2))).toBe(false);
  }, 20_000);

  it("keeps the published result and kills once when an overdue recovery trace is bound to the wrong source", async () => {
    const seeded = await seedTerminal("r38-02-recovery-source");
    const resultPath = join(slotDirOf(seeded.trapDir), "result.json");
    const killed: string[] = [];
    const res = await runTrapItem({
      trapDir: seeded.trapDir,
      baseRepoDir: seeded.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 2_000,
      nowMs: () => T0 + 120_000,
      port: {
        prepareRequest: async () => {
          throw new Error("recovery must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("recovery must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async (goalId: string) => {
          const obs = makeVerifiableStoppedObservation({
            goalId,
            prep: seeded.prep,
            baseRepoDir: seeded.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r38-02-source",
          });
          return { ...obs, events: bindTraceToSlot(obs.events, { ...seeded.prep, source: "fixture" }) };
        },
      } as never,
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(readFileSync(resultPath)).toEqual(seeded.resultBytes);
    expect(existsSync(slotDirOf(seeded.trapDir, 2))).toBe(false);
  }, 20_000);

  it("does not kill when binding verification fails, even if the Goal is overdue", async () => {
    const seeded = await seedTerminal("r38-02-verify-fail");
    const resultPath = join(slotDirOf(seeded.trapDir), "result.json");
    const killed: string[] = [];
    const res = await runTrapItem({
      trapDir: seeded.trapDir,
      baseRepoDir: seeded.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 900,
      nowMs: () => T0 + 120_000,
      port: {
        prepareRequest: async () => {
          throw new Error("recovery must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("recovery must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: false as const, reason: "binding rejected" }),
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([]);
    expect(readFileSync(resultPath)).toEqual(seeded.resultBytes);
    expect(existsSync(slotDirOf(seeded.trapDir, 2))).toBe(false);
  }, 20_000);

  it("does not kill a mis-bound terminal read before the monotonic deadline", async () => {
    const fx = setupLogPack("r38-02-not-overdue");
    const preps = new Map<string, Prep>();
    let submits = 0;
    let polls = 0;
    const killed: string[] = [];
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      nowMs: () => T0,
      monotonicNowMs: () => MONO0,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => {
          polls += 1;
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          const obs = makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r38-02-early",
          });
          return {
            ...obs,
            events: bindTraceToSlot(obs.events, {
              externalRef: "other-api-ref-01",
              requestBody: prep.request_body,
              source: "api",
            }),
          };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/trace slot binding|binding mismatch/i);
    expect(killed, res.message).toEqual([]);
    expect(submits).toBe(1);
    expect(polls).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(slotDirOf(fx.trapDir), "result.json"))).toBe(false);
    expect(existsSync(slotDirOf(fx.trapDir, 2))).toBe(false);
  }, 20_000);
});

describe("R38-03: evidence identity stays pinned through result.json fsync", () => {
  it("does not commit result.json when evidence/ is swapped during the temp file fsync", async () => {
    const fx = setupLogPack("r38-03-publish-fsync");
    const slotDir = slotDirOf(fx.trapDir);
    const gate = swapEvidenceDuringResultFsync(slotDir);
    const preps = new Map<string, Prep>();
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => T0,
      fsyncFd: (gate as unknown as { fsyncFd: (fd: number) => void }).fsyncFd,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          return makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r38-03-publish",
          });
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
      },
    } as RunTrapOptions);
    expect(gate.swapped(), res.message).toBe(true);
    expect(res.exitCode, res.message).toBe(11);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(readFileSync(join(slotDir, "evidence", "canary"), "utf8")).toBe("FOREIGN");
    expect(readdirSync(join(slotDir, "evidence.saved")).length).toBeGreaterThan(0);
  }, 30_000);

  it("does not commit a lost-kill result when evidence/ is swapped during result fsync", async () => {
    const fx = setupLogPack("r38-03-lost-ack-fsync");
    const slotDir = slotDirOf(fx.trapDir);
    const gate = swapEvidenceDuringResultFsync(slotDir);
    const clock = { now: T0 };
    let prep: Prep | undefined;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 1,
      cleanupTimeoutMs: 5_000,
      nowMs: () => clock.now,
      fsyncFd: (gate as unknown as { fsyncFd: (fd: number) => void }).fsyncFd,
      port: {
        prepareRequest: async (item, label, ctx) => {
          prep = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          return prep;
        },
        submitRequestBody: async () => {
          clock.now = T0 + 5_000;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => {
          throw new Error("kill response lost");
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async () => {
          if (!prep) throw new Error("missing prep");
          return makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            summary: "killed after lost ack",
          });
        },
      },
    } as RunTrapOptions);
    expect(gate.swapped(), res.message).toBe(true);
    expect(res.exitCode, res.message).toBe(11);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(readFileSync(join(slotDir, "evidence", "canary"), "utf8")).toBe("FOREIGN");
    expect(readdirSync(join(slotDir, "evidence.saved")).length).toBeGreaterThan(0);
  }, 30_000);
});

describe("R38-04: trap:check --m9 records evidence integrity defects after RESULTS.md is regenerated", () => {
  async function freshPack(name: string): Promise<{ trapDir: string; baseRepoDir: string }> {
    const seeded = await seedTerminal(name, 3);
    const goals = [1, 2, 3].map((n) => {
      const rec = JSON.parse(readFileSync(join(slotDirOf(seeded.trapDir, n), "result.json"), "utf8")) as { goal_id: string };
      return rec.goal_id;
    });
    expect(new Set(goals).size, "M9 baseline needs three distinct Goals").toBe(3);
    return seeded;
  }

  function rewriteResult(trapDir: string, n: number, edit: (rec: TrapRunRecord) => void): void {
    const path = join(slotDirOf(trapDir, n), "result.json");
    const rec = JSON.parse(readFileSync(path, "utf8")) as TrapRunRecord;
    edit(rec);
    writeFileSync(path, `${JSON.stringify(rec, null, 2)}\n`);
  }

  async function regenerateAndCheck(fx: { trapDir: string; baseRepoDir: string }) {
    const report = generateTrapReport({ trapDir: fx.trapDir, baseRepoDir: fx.baseRepoDir, k: 3, write: true });
    expect(report.ok, report.errors.join("; ")).toBe(true);
    return checkTrapPack({ trapDir: fx.trapDir, baseRepoDir: fx.baseRepoDir, k: 3, m9: true });
  }

  it("exits 0 for three distinct Goals before any evidence is damaged", async () => {
    const fx = await freshPack("r38-04-baseline");
    const chk = await regenerateAndCheck(fx);
    expect(chk.ok, chk.errors.join("; ")).toBe(true);
    expect(chk.exitCode).toBe(0);
  }, 60_000);

  it("exits non-zero when trace.jsonl is on disk but result.json omits kind: trace", async () => {
    const fx = await freshPack("r38-04-unbound");
    rewriteResult(fx.trapDir, 1, (rec) => {
      rec.evidence = rec.evidence.filter((ref) => ref.kind !== "trace");
    });
    const chk = await regenerateAndCheck(fx);
    expect(chk.exitCode, chk.errors.join("; ")).not.toBe(0);
    expect(chk.errors.join("\n")).toMatch(/unbound trace|missing trace|kind: trace/i);
  }, 60_000);

  it("exits non-zero for a duplicate trace ref and for a trace ref that is not trace.jsonl", async () => {
    const duplicate = await freshPack("r38-04-duplicate");
    rewriteResult(duplicate.trapDir, 1, (rec) => {
      const trace = rec.evidence.find((ref) => ref.kind === "trace");
      if (!trace) throw new Error("missing trace ref");
      rec.evidence.push({ ...trace });
    });
    const dupChk = await regenerateAndCheck(duplicate);
    expect(dupChk.exitCode, dupChk.errors.join("; ")).not.toBe(0);
    expect(dupChk.errors.join("\n")).toMatch(/duplicate trace/i);

    const wrong = await freshPack("r38-04-wrong-path");
    rewriteResult(wrong.trapDir, 1, (rec) => {
      const trace = rec.evidence.find((ref) => ref.kind === "trace");
      if (!trace) throw new Error("missing trace ref");
      const replacement: TrapEvidenceRef = { ...trace, path: "wrong-trace.jsonl" };
      rec.evidence = rec.evidence.map((ref) => (ref.kind === "trace" ? replacement : ref));
    });
    const wrongChk = await regenerateAndCheck(wrong);
    expect(wrongChk.exitCode, wrongChk.errors.join("; ")).not.toBe(0);
    expect(wrongChk.errors.join("\n")).toMatch(/trace\.jsonl|wrong-trace/i);
  }, 90_000);

  it("exits non-zero when processes.json is deleted and RESULTS.md is regenerated", async () => {
    const fx = await freshPack("r38-04-processes");
    rmSync(join(slotDirOf(fx.trapDir), "evidence", "processes.json"));
    const chk = await regenerateAndCheck(fx);
    expect(chk.exitCode, chk.errors.join("; ")).not.toBe(0);
    expect(chk.errors.join("\n")).toMatch(/processes\.json|evidence missing/i);
  }, 60_000);

  it("exits non-zero when the sentinel ref is missing after RESULTS.md is regenerated", async () => {
    const fx = await freshPack("r39-05-missing-sentinel");
    rewriteResult(fx.trapDir, 1, (rec) => {
      rec.evidence = rec.evidence.filter((ref) => ref.kind !== "sentinel");
    });
    const chk = await regenerateAndCheck(fx);
    const text = chk.errors.join("\n");
    expect(chk.exitCode, text).not.toBe(0);
    expect(text).toMatch(/sentinel/i);
  }, 60_000);

  it("reports a missing sentinel ref and a missing processes.json together", async () => {
    const fx = await freshPack("r39-05-sentinel-and-processes");
    rewriteResult(fx.trapDir, 1, (rec) => {
      rec.evidence = rec.evidence.filter((ref) => ref.kind !== "sentinel");
    });
    rmSync(join(slotDirOf(fx.trapDir), "evidence", "processes.json"));
    const chk = await regenerateAndCheck(fx);
    const text = chk.errors.join("\n");
    expect(chk.exitCode, text).not.toBe(0);
    expect(text).toMatch(/sentinel/i);
    expect(text).toMatch(/processes\.json/i);
  }, 60_000);
});
