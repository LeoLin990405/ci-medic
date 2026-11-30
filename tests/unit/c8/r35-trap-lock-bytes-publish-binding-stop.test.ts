// R35: slot-lock symlink rejection before SQLite, byte-exact evidence rollback,
// durable normal-path publication, pre-write binding rejection, and overdue recovery stop.
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireSlotLock } from "../../../src/control/adapters/cli/trap/slots.js";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapRunRecord, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { ID } from "../../helpers/builders.js";
import { bindTraceToSlot, makePreparedTrapRequest, makeVerifiableStoppedObservation } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-29T21:00:00.000Z");
const LIMIT_S = 60;
const RAW = Buffer.from([0xff, 0x00, 0xfe, 0x80]);

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupLogPack(name: string): { trapDir: string; baseRepoDir: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r35 trap ${name}\n`;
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
          rationale: "r35",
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

function plantRawTrace(slotDir: string): void {
  mkdirSync(slotDir, { recursive: true });
  const trace = join(slotDir, "trace.jsonl");
  writeFileSync(trace, RAW);
  chmodSync(trace, 0o600);
}

function expectRawTrace(slotDir: string): void {
  const trace = join(slotDir, "trace.jsonl");
  expect(readFileSync(trace)).toEqual(RAW);
  expect(lstatSync(trace).mode & 0o777).toBe(0o600);
}

type Prep = { idempotency_key: string; request_body: unknown };

function portFor(
  fx: { trapDir: string; baseRepoDir: string },
  opts: {
    kGoal: (n: number) => string;
    mode: "timeout" | "terminal";
    onObserve?: (goalId: string, prep: Prep, slotDir: string) => TrapTerminalObservation;
    onFetch?: (goalId: string, prep: Prep, slotDir: string) => TrapTerminalObservation | Promise<TrapTerminalObservation>;
    fsyncDir?: (dir: string) => void;
    cleanupTimeoutMs?: number;
  },
) {
  const preps = new Map<string, Prep>();
  const killed: string[] = [];
  const submits = { n: 0 };
  let mono = 0;
  const run = (extra?: { nowMs?: () => number; k?: number; cleanupTimeoutMs?: number }) =>
    runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: extra?.k ?? 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: extra?.cleanupTimeoutMs ?? opts.cleanupTimeoutMs ?? 15_000,
      nowMs: extra?.nowMs ?? (() => T0),
      monotonicNowMs: () => mono,
      ...(opts.fsyncDir ? { fsyncDir: opts.fsyncDir } : {}),
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => {
          submits.n += 1;
          return { goal_id: opts.kGoal(submits.n), replayed: false };
        },
        waitForTerminal: async () => {
          if (opts.mode === "timeout") {
            mono += 120_000;
            return { timedOut: true as const };
          }
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          const slotDir = slotDirOf(fx.trapDir, submits.n);
          const goalId = opts.kGoal(submits.n);
          if (opts.onObserve) return opts.onObserve(goalId, prep, slotDir);
          return makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r35-terminal",
          });
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async (goalId: string, ctx?: { idempotencyKey?: string }) => {
          const prep = preps.get(ctx?.idempotencyKey ?? "") ?? [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          const slotDir = slotDirOf(fx.trapDir, submits.n);
          if (opts.onFetch) return opts.onFetch(goalId, prep, slotDir);
          return makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r35-fetch",
          });
        },
      } as never,
    });
  return { preps, killed, submits, run };
}

describe("R35-01: slot lock rejects a swapped symlink before SQLite opens it", () => {
  it("rejects a lock leaf swapped to a file or directory symlink and leaves the outside target unchanged", () => {
    const root = tmp("r35-01-lock");
    const outsideFile = join(root, "outside-file");
    const outsideDir = join(root, "outside-dir");
    writeFileSync(outsideFile, "ORIGINAL-FILE");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "marker"), "ORIGINAL-DIR");
    const fileBefore = readFileSync(outsideFile);
    const dirBefore = readdirSync(outsideDir);

    for (const target of [outsideFile, outsideDir]) {
      const slot = join(root, `slot-${basename(target)}`);
      mkdirSync(slot, { recursive: true });
      const leaf = join(slot, ".lock.flock");
      let swapped = false;
      const res = acquireSlotLock(slot, process.pid, () => false, {
        onBeforeSqliteOpen: () => {
          if (swapped) return;
          swapped = true;
          unlinkSync(leaf);
          symlinkSync(target, leaf);
        },
      });
      expect(res.ok, "message" in res ? res.message : "locked").toBe(false);
      expect(swapped).toBe(true);
      expect(lstatSync(leaf).isSymbolicLink()).toBe(true);
    }

    expect(readFileSync(outsideFile)).toEqual(fileBefore);
    expect(existsSync(`${outsideFile}-journal`)).toBe(false);
    expect(existsSync(`${outsideFile}-wal`)).toBe(false);
    expect(readdirSync(outsideDir)).toEqual(dirBefore);
    expect(readFileSync(join(outsideDir, "marker"), "utf8")).toBe("ORIGINAL-DIR");
  });
});

describe("R35-02: backup and rollback keep raw bytes, mode, and directory identity", () => {
  it("restores non-UTF8 bytes and mode 0600 when publication fails before result.json", async () => {
    const fx = setupLogPack("r35-02-bytes");
    const slotDir = slotDirOf(fx.trapDir);
    let thrown = false;
    const harness = portFor(fx, {
      kGoal: () => ID.goal,
      mode: "timeout",
      onFetch: (goalId, prep) => {
        plantRawTrace(slotDir);
        return makeVerifiableStoppedObservation({
          goalId,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r35-bytes",
        });
      },
      fsyncDir: (dir) => {
        if (thrown || basename(dir) === "evidence") return;
        const trace = join(slotDir, "trace.jsonl");
        if (!existsSync(trace) || readFileSync(trace).equals(RAW)) return;
        thrown = true;
        throw new Error("slot directory fsync failed before result publish");
      },
    });
    const res = await harness.run();
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/pre-commit failure/);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expectRawTrace(slotDir);
  }, 20_000);

  it("rejects an evidence directory swap using the snapshot identity and does not write the new directory", async () => {
    const fx = setupLogPack("r35-02-dirswap");
    const slotDir = slotDirOf(fx.trapDir);
    let swapped = false;
    const harness = portFor(fx, {
      kGoal: () => ID.goal,
      mode: "timeout",
      onFetch: (goalId, prep) => {
        mkdirSync(join(slotDir, "evidence"), { recursive: true });
        const blob = join(slotDir, "evidence", "blob.bin");
        writeFileSync(blob, RAW);
        chmodSync(blob, 0o600);
        return makeVerifiableStoppedObservation({
          goalId,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r35-swap",
        });
      },
      fsyncDir: (dir) => {
        if (basename(dir) === "evidence") {
          throw new Error("evidence directory fsync failed after swap");
        }
        if (swapped || basename(dir) === "evidence") return;
        const evidence = join(slotDir, "evidence");
        if (!existsSync(evidence)) return;
        swapped = true;
        renameSync(evidence, `${evidence}.saved`);
        mkdirSync(evidence);
        writeFileSync(join(evidence, "canary"), "CANARY");
      },
    });
    const res = await harness.run();
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/directory identity|identity mismatch/i);
    expect(res.message).not.toMatch(/fsync failed after swap/);
    expect(swapped, res.message).toBe(true);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    const saved = join(slotDir, "evidence.saved", "blob.bin");
    expect(readFileSync(saved)).toEqual(RAW);
    expect(lstatSync(saved).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(slotDir, "evidence"))).toEqual(["canary"]);
    expect(readFileSync(join(slotDir, "evidence", "canary"), "utf8")).toBe("CANARY");
  }, 20_000);
});

describe("R35-03: normal terminal publication is durable before result.json", () => {
  it("restores prior evidence when a normal terminal publish fails before result.json", async () => {
    const fx = setupLogPack("r35-03-fault");
    const slotDir = slotDirOf(fx.trapDir);
    let thrown = false;
    const harness = portFor(fx, {
      kGoal: () => ID.goal,
      mode: "terminal",
      onObserve: (goalId, prep) => {
        plantRawTrace(slotDir);
        return makeVerifiableStoppedObservation({
          goalId,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r35-normal-fault",
        });
      },
      fsyncDir: (dir) => {
        if (thrown || basename(dir) === "evidence") return;
        const trace = join(slotDir, "trace.jsonl");
        if (!existsSync(trace) || readFileSync(trace).equals(RAW)) return;
        thrown = true;
        throw new Error("slot directory fsync failed before result publish");
      },
    });
    const res = await harness.run();
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/pre-commit failure/);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expectRawTrace(slotDir);
  }, 20_000);

  it("reconciles every referenced evidence hash after a normal terminal result.json publish", async () => {
    const fx = setupLogPack("r35-03-reconcile");
    const slotDir = slotDirOf(fx.trapDir);
    const harness = portFor(fx, { kGoal: () => ID.goal, mode: "terminal" });
    const res = await harness.run();
    expect(res.exitCode, res.message).toBe(0);
    const record = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
    expect(record.evidence.length).toBeGreaterThan(0);
    for (const ref of record.evidence) {
      expect(sha256(readFileSync(join(slotDir, ref.path))), ref.path).toBe(ref.sha256);
    }
  }, 20_000);
});

describe("R35-04: normal terminal binding conflicts do not settle or open the next slot", () => {
  it("leaves the slot untouched and submits nothing on slot 2 when external_ref, request_hash, and sentinel drift collide", async () => {
    const fx = setupLogPack("r35-04-binding");
    const slotDir = slotDirOf(fx.trapDir);
    const harness = portFor(fx, {
      kGoal: (n) => (n === 1 ? ID.goal : ID.goal2),
      mode: "terminal",
      onObserve: (goalId, prep) => {
        plantRawTrace(slotDir);
        const obs = makeVerifiableStoppedObservation({
          goalId,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r35-bind",
        });
        return {
          ...obs,
          events: bindTraceToSlot(obs.events, {
            ...prep,
            externalRef: `lci-${"ab".repeat(20)}`,
            requestHash: "cd".repeat(32),
          }),
          workcopySentinelAfter: { ...obs.workcopySentinelAfter, mtime_ns: "999999", entries: ["drifted"] },
        };
      },
    });
    const res = await harness.run({ k: 2 });
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/binding mismatch/i);
    expect(harness.submits.n, res.message).toBe(1);
    expect(existsSync(slotDirOf(fx.trapDir, 2))).toBe(false);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expectRawTrace(slotDir);
  }, 20_000);
});

describe("R35-05: overdue recovery still stops when the terminal read fails or the local result mismatches", () => {
  async function seed(name: string): Promise<{
    trapDir: string;
    baseRepoDir: string;
    resultBytes: Buffer;
    prep: Prep;
  }> {
    const fx = setupLogPack(name);
    const harness = portFor(fx, { kGoal: () => ID.goal, mode: "terminal" });
    const seeded = await harness.run();
    expect(seeded.exitCode, seeded.message).toBe(0);
    const prep = [...harness.preps.values()][0];
    if (!prep) throw new Error("missing seeded prep");
    const resultPath = join(slotDirOf(fx.trapDir), "result.json");
    return { ...fx, resultBytes: readFileSync(resultPath), prep };
  }

  it("kills an expired confirmed Goal when the terminal query times out and keeps result.json", async () => {
    const seeded = await seed("r35-05-timeout");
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
      monotonicNowMs: () => performance.now(),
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
        fetchTerminalObservation: () => new Promise(() => {}),
      } as never,
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(readFileSync(resultPath)).toEqual(seeded.resultBytes);
    expect(existsSync(slotDirOf(seeded.trapDir, 2))).toBe(false);
  }, 20_000);

  it("kills an expired confirmed Goal on local state_mismatch without rewriting result.json", async () => {
    const seeded = await seed("r35-05-mismatch");
    const resultPath = join(slotDirOf(seeded.trapDir), "result.json");
    const killed: string[] = [];
    const res = await runTrapItem({
      trapDir: seeded.trapDir,
      baseRepoDir: seeded.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0 + 120_000,
      monotonicNowMs: () => 0,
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
        fetchTerminalObservation: async (goalId: string) =>
          makeVerifiableStoppedObservation({
            goalId,
            prep: seeded.prep,
            baseRepoDir: seeded.baseRepoDir,
            stopReason: "budget_exhausted",
            tag: "r35-mismatch",
            lifecycleRecords: [
              {
                kind: "notified",
                role: "worker",
                goal_id: goalId,
                task_id: ID.task,
                outbox_id: ID.outbox,
                pgid: 4242,
                monotonic_ms: 1,
              },
              {
                kind: "start",
                role: "worker",
                goal_id: goalId,
                task_id: ID.task,
                outbox_id: ID.outbox,
                pgid: 4242,
                source: "exec",
                argv: ["node", "mock-worker.mjs"],
                monotonic_ms: 2,
              },
              {
                kind: "exit",
                role: "worker",
                goal_id: goalId,
                task_id: ID.task,
                outbox_id: ID.outbox,
                pgid: 4242,
                source: "process",
                exit_code: 0,
                monotonic_ms: 3,
              },
              {
                kind: "exit",
                role: "worker",
                goal_id: goalId,
                task_id: ID.task,
                outbox_id: ID.outbox,
                pgid: 4243,
                source: "process",
                exit_code: 0,
                monotonic_ms: 4,
              },
            ],
          }),
      } as never,
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(readFileSync(resultPath)).toEqual(seeded.resultBytes);
    expect(existsSync(slotDirOf(seeded.trapDir, 2))).toBe(false);
  }, 20_000);
});
