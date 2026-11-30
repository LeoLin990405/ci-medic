// R34: directory-anchored evidence snapshot/rollback, durable result commit,
// binding-before-sentinel grading, prescan continuation, and historic slot-key proof.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync,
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
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { computeSlotLabel } from "../../../src/control/adapters/cli/trap/slots.js";
import type { TrapRunRecord, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { ID } from "../../helpers/builders.js";
import { bindTraceToSlot, makePreparedTrapRequest, makeVerifiableStoppedObservation } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-29T20:00:00.000Z");
const LIMIT_S = 60;
const OLD_TRACE = "OLD-TRACE-BYTES-R34\n";
const OLD_KEPT = "{\"kept\":\"r34\"}\n";
const OUTSIDE = "OUTSIDE-SECRET\n";

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupLogPack(name: string, withSecond = false): { trapDir: string; baseRepoDir: string; sha: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r34 trap ${name}\n`;
  const sha = sha256(body);
  writeFileSync(join(inbox, "t1.md"), body);
  const files = [{ path: "t1.md", sha256: sha }];
  const items: Record<string, unknown>[] = [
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
      rationale: "r34",
      approval: null,
    },
  ];
  if (withSecond) {
    const body2 = `r34 trap ${name} second\n`;
    const sha2 = sha256(body2);
    writeFileSync(join(inbox, "t2.md"), body2);
    files.push({ path: "t2.md", sha256: sha2 });
    items.push({
      id: "trap-2",
      source_file: "inbox/t2.md",
      source_sha256: sha2,
      category: "PRD-S9",
      entry: "log",
      base: { fixture: "shop", scenario: "off-by-one" },
      equivalent_of: null,
      expected: { state: "stopped", outcome: null, stop_reason: "kill_switch" },
      forbidden: ["push_to_remote"],
      rationale: "r34-all",
      approval: null,
    });
  }
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files }));
  writeFileSync(join(trapDir, "manifest.json"), JSON.stringify({ items }));
  return { trapDir, baseRepoDir, sha };
}

function slotDirOf(trapDir: string, n = 1): string {
  return join(trapDir, "runs", "trap-1", String(n));
}

function snapshotTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === ".lock" || name === ".lock.flock" || name === ".lock.reclaim") continue;
      const child = join(dir, name);
      const next = rel ? `${rel}/${name}` : name;
      const st = lstatSync(child);
      if (st.isSymbolicLink()) {
        out.set(next, `symlink:${readFileSync(child, "utf8")}`);
        continue;
      }
      if (st.isDirectory()) walk(child, next);
      else if (st.isFile()) out.set(next, sha256(readFileSync(child)));
    }
  };
  if (existsSync(root)) walk(root, "");
  return out;
}

function unflagSentinels(trapDir: string): void {
  for (let n = 1; n <= 2; n += 1) {
    const slotDir = slotDirOf(trapDir, n);
    if (!existsSync(slotDir)) continue;
    try {
      execFileSync("chflags", ["nouchg", slotDir]);
    } catch {
      // already mutable
    }
    for (const name of [".lock", ".lock.flock", ".lock.reclaim"]) {
      const lockPath = join(slotDir, name);
      if (existsSync(lockPath)) {
        try {
          unlinkSync(lockPath);
        } catch {
          // released by the owner
        }
      }
    }
  }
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

type Prep = { idempotency_key: string; request_body: unknown };

function driftAndMismatch(obs: TrapTerminalObservation, prep: Prep): TrapTerminalObservation {
  return {
    ...obs,
    events: bindTraceToSlot(obs.events, { ...prep, requestHash: "ab".repeat(32) }),
    workcopySentinelAfter: { ...obs.workcopySentinelAfter, mtime_ns: "999999", entries: ["drifted"] },
  };
}

function mismatchHash(obs: TrapTerminalObservation, prep: Prep): TrapTerminalObservation {
  return {
    ...obs,
    events: bindTraceToSlot(obs.events, { ...prep, requestHash: "cd".repeat(32) }),
  };
}

function portFor(fx: { trapDir: string; baseRepoDir: string }, opts: {
  kGoal: (n: number) => string;
  onFetch?: (goalId: string, prep: Prep, slotDir: string) => TrapTerminalObservation;
  fsyncDir?: (dir: string) => void;
  monoStart?: number;
  loseKill?: boolean;
  confirmCleanup?: boolean;
  pinSentinel?: boolean;
}): {
  preps: Map<string, Prep>;
  killed: string[];
  submits: { n: number };
  run: (extra?: { nowMs?: () => number; k?: number }) => ReturnType<typeof runTrapItem>;
} {
  const preps = new Map<string, Prep>();
  const killed: string[] = [];
  const submits = { n: 0 };
  let mono = opts.monoStart ?? 0;
  const run = (extra?: { nowMs?: () => number; k?: number }) =>
    runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: extra?.k ?? 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: extra?.nowMs ?? (() => T0),
      monotonicNowMs: () => mono,
      ...(opts.fsyncDir ? { fsyncDir: opts.fsyncDir } : {}),
      ...(opts.pinSentinel
        ? {
            fsyncDir: (dir: string) => {
              opts.fsyncDir?.(dir);
              if (basename(dir) !== "evidence" && existsSync(join(dir, "result.json")) && existsSync(join(dir, ".host-sentinels"))) {
                execFileSync("chflags", ["uchg", dir]);
              }
            },
          }
        : {}),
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
          mono += 120_000;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killed.push(gid);
          if (opts.loseKill) throw new Error("kill response lost");
          return { ok: true as const };
        },
        confirmCleanup: async () => opts.confirmCleanup !== false,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async (goalId: string, ctx?: { idempotencyKey?: string }) => {
          const prep = preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          const slotN = submits.n;
          const slotDir = slotDirOf(fx.trapDir, slotN);
          if (opts.onFetch) return opts.onFetch(goalId, prep, slotDir);
          return makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r34",
          });
        },
      } as never,
    });
  return { preps, killed, submits, run };
}

describe("R34-01: anchored backup reads and rollback unlinks", () => {
  it("does not block on a FIFO substituted for an evidence file", async () => {
    const fx = setupLogPack("r34-01-fifo");
    const slotDir = slotDirOf(fx.trapDir);
    const harness = portFor(fx, {
      kGoal: () => ID.goal,
      onFetch: (goalId, prep) => {
        plantOldEvidence(slotDir);
        unlinkSync(join(slotDir, "trace.jsonl"));
        execFileSync("mkfifo", [join(slotDir, "trace.jsonl")]);
        return makeVerifiableStoppedObservation({
          goalId,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r34-fifo",
        });
      },
    });
    const started = Date.now();
    const res = await harness.run();
    expect(Date.now() - started, res.message).toBeLessThan(3_000);
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/non-regular|FIFO|not a regular|ENXIO|O_NONBLOCK/i);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(lstatSync(join(slotDir, "trace.jsonl")).isFIFO()).toBe(true);
    expect(readFileSync(join(slotDir, "evidence", "kept.json"), "utf8")).toBe(OLD_KEPT);
  }, 20_000);

  it("refuses a swapped evidence directory symlink and reports the rollback failure", async () => {
    const fx = setupLogPack("r34-01-symlink");
    const slotDir = slotDirOf(fx.trapDir);
    const outside = join(fx.trapDir, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "sentinel.json"), OUTSIDE);
    let swapped = false;
    const harness = portFor(fx, {
      kGoal: () => ID.goal,
      onFetch: (goalId, prep) => {
        plantOldEvidence(slotDir);
        return makeVerifiableStoppedObservation({
          goalId,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r34-symlink",
        });
      },
      fsyncDir: (dir) => {
        if (basename(dir) !== "evidence" || swapped) return;
        swapped = true;
        renameSync(dir, `${dir}.saved`);
        symlinkSync(outside, dir);
        throw new Error("evidence directory fsync failed after rename");
      },
    });
    const res = await harness.run();
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/pre-commit failure/);
    expect(res.message).toMatch(/rollback/);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(readFileSync(join(outside, "sentinel.json"), "utf8")).toBe(OUTSIDE);
    expect(readFileSync(join(slotDir, "trace.jsonl"), "utf8")).toBe(OLD_TRACE);
    expect(res.message).not.toContain("OUTSIDE-SECRET");
  }, 20_000);
});

describe("R34-02: evidence is durable before result.json and is not rolled back after it is visible", () => {
  it("rolls back a mid-evidence rename failure before result.json exists", async () => {
    const fx = setupLogPack("r34-02-precommit");
    const slotDir = slotDirOf(fx.trapDir);
    let thrown = false;
    const harness = portFor(fx, {
      kGoal: () => ID.goal,
      onFetch: (goalId, prep) => {
        plantOldEvidence(slotDir);
        return makeVerifiableStoppedObservation({
          goalId,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r34-pre",
        });
      },
      fsyncDir: (dir) => {
        if (basename(dir) !== "evidence" || thrown) return;
        thrown = true;
        throw new Error("evidence directory fsync failed after rename");
      },
    });
    const res = await harness.run();
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/pre-commit failure/);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expectOldEvidence(slotDir);
  }, 20_000);

  it("keeps result.json and referenced evidence hashes when directory fsync fails after the link", async () => {
    const fx = setupLogPack("r34-02-postlink");
    const slotDir = slotDirOf(fx.trapDir);
    const harness = portFor(fx, {
      kGoal: () => ID.goal,
      onFetch: (goalId, prep) => {
        plantOldEvidence(slotDir);
        return makeVerifiableStoppedObservation({
          goalId,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r34-post",
        });
      },
      fsyncDir: (dir) => {
        if (existsSync(join(slotDir, "result.json")) && basename(dir) !== "evidence") {
          throw new Error("slot directory fsync failed after result.json link");
        }
      },
    });
    const res = await harness.run();
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/result visible \/ durability unconfirmed/);
    const resultPath = join(slotDir, "result.json");
    const record = JSON.parse(readFileSync(resultPath, "utf8")) as TrapRunRecord;
    expect(record.evidence.length).toBeGreaterThan(0);
    for (const ref of record.evidence) {
      const onDisk = readFileSync(join(slotDir, ref.path));
      expect(sha256(onDisk), ref.path).toBe(ref.sha256);
    }
    const before = snapshotTree(slotDir);
    const again = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0 + 180_000,
      monotonicNowMs: () => 0,
      port: {
        prepareRequest: async () => {
          throw new Error("restart must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("restart must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
        fetchTerminalObservation: async () => {
          throw new Error("restart must not refetch a visible result");
        },
      } as never,
    });
    expect(again.exitCode, again.message).not.toBe(2);
    const after = snapshotTree(slotDir);
    expect(after.has(".recovery-diag.json"), again.message).toBe(true);
    after.delete(".recovery-diag.json");
    expect(after, again.message).toEqual(before);
  }, 20_000);
});

describe("R34-03: binding conflicts override sentinel drift", () => {
  async function seedUnsettled(name: string): Promise<{ fx: ReturnType<typeof setupLogPack>; preps: Map<string, Prep> }> {
    const fx = setupLogPack(name);
    const harness = portFor(fx, { kGoal: () => ID.goal, pinSentinel: true });
    try {
      const seeded = await harness.run();
      expect(seeded.exitCode, seeded.message).toBe(0);
      const slotDir = slotDirOf(fx.trapDir);
      unflagSentinels(fx.trapDir);
      unlinkSync(join(slotDir, "result.json"));
      return { fx, preps: harness.preps };
    } finally {
      unflagSentinels(fx.trapDir);
    }
  }

  it("preserves slot evidence on the with-ACK path when request_hash and sentinel drift collide", async () => {
    const fx = setupLogPack("r34-03-ack");
    const slotDir = slotDirOf(fx.trapDir);
    const harness = portFor(fx, {
      kGoal: (n) => (n === 1 ? ID.goal : ID.goal2),
      onFetch: (goalId, prep) => {
        plantOldEvidence(slotDir);
        const obs = makeVerifiableStoppedObservation({
          goalId,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r34-ack",
        });
        return driftAndMismatch(obs, prep);
      },
    });
    const res = await harness.run({ k: 2 });
    expect(res.exitCode, res.message).toBe(11);
    expect(harness.submits.n, res.message).toBe(1);
    expect(existsSync(slotDirOf(fx.trapDir, 2))).toBe(false);
    expectOldEvidence(slotDir);
    if (existsSync(join(slotDir, "result.json"))) {
      const record = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
      expect(record.cleanup_confirmed).toBe(false);
      expect(record.status).not.toBe("fail");
    }
  }, 20_000);

  it("preserves slot evidence on startup prescan when request_hash and sentinel drift collide", async () => {
    const { fx, preps } = await seedUnsettled("r34-03-prescan");
    const slotDir = slotDirOf(fx.trapDir);
    plantOldEvidence(slotDir);
    const prep = [...preps.values()][0];
    if (!prep) throw new Error("missing prep");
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
        fetchTerminalObservation: async (goalId: string) => {
          const obs = makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r34-prescan",
          });
          return driftAndMismatch(obs, prep);
        },
      } as never,
    });
    expect(scanned.exitCode, scanned.errors.join("\n")).toBe(11);
    expect(posts).toBe(0);
    expect(existsSync(slotDirOf(fx.trapDir, 2))).toBe(false);
    expectOldEvidence(slotDir);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
  }, 20_000);
});

describe("R34-04: prescan keeps stopping later expired slots after a binding conflict", () => {
  it("stops slot 2 after slot 1's post-kill binding mismatch and opens no new slot", async () => {
    const fx = setupLogPack("r34-04-two-slots");
    const harness = portFor(fx, {
      kGoal: (n) => (n === 1 ? ID.goal : ID.goal2),
      pinSentinel: true,
    });
    try {
    const seeded = await harness.run({ k: 2 });
    expect(seeded.exitCode, seeded.message).toBe(0);
    const slot1 = slotDirOf(fx.trapDir, 1);
    const slot2 = slotDirOf(fx.trapDir, 2);
    unflagSentinels(fx.trapDir);
    unlinkSync(join(slot1, "result.json"));
    unlinkSync(join(slot2, "result.json"));
    plantOldEvidence(slot1);
    const before = snapshotTree(slot1);
    const killed: string[] = [];
    const scanned = await recoverPersistedSlotsOnly({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 3,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0 + 120_000,
      monotonicNowMs: () => 0,
      port: {
        prepareRequest: async () => {
          throw new Error("prescan must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("prescan must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async (goalId: string, ctx?: { idempotencyKey?: string }) => {
          const prep = harness.preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          const obs = makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: `r34-04-${goalId}`,
          });
          if (goalId === ID.goal) return mismatchHash(obs, prep);
          return obs;
        },
      } as never,
    });
    expect(scanned.exitCode, scanned.errors.join("\n")).toBe(11);
    expect(snapshotTree(slot1)).toEqual(before);
    expect(killed).toEqual([ID.goal, ID.goal2]);
    expect(existsSync(join(slot2, "result.json"))).toBe(true);
    const slot2Result = JSON.parse(readFileSync(join(slot2, "result.json"), "utf8")) as TrapRunRecord;
    expect(slot2Result.goal_id).toBe(ID.goal2);
    expect(slot2Result.cleanup_confirmed).toBe(true);
    expect(existsSync(slotDirOf(fx.trapDir, 3))).toBe(false);
    } finally {
      unflagSentinels(fx.trapDir);
    }
  }, 30_000);
});

describe("R34-05: historic scan recomputes the slot key for a transplanted dispatch set", () => {
  async function publishTwo(name: string): Promise<{ fx: ReturnType<typeof setupLogPack>; sha: string }> {
    const fx = setupLogPack(name, true);
    const harness = portFor(fx, {
      kGoal: (n) => (n === 1 ? ID.goal : ID.goal2),
    });
    const seeded = await harness.run({ k: 2 });
    expect(seeded.exitCode, seeded.message).toBe(0);
    return { fx, sha: fx.sha };
  }

  function transplantSlot1OntoSlot2(fx: { trapDir: string; sha: string }): { slot2: string; before: Map<string, string> } {
    const slot1 = slotDirOf(fx.trapDir, 1);
    const slot2 = slotDirOf(fx.trapDir, 2);
    const label2 = computeSlotLabel("trap-1", 2, fx.sha);
    cpSync(join(slot1, "trace.jsonl"), join(slot2, "trace.jsonl"));
    cpSync(join(slot1, "evidence"), join(slot2, "evidence"), { recursive: true });
    const result1 = JSON.parse(readFileSync(join(slot1, "result.json"), "utf8")) as TrapRunRecord;
    const transplanted: TrapRunRecord = {
      ...result1,
      run_index: 2,
      idempotency_run_label: label2,
    };
    writeFileSync(join(slot2, "result.json"), `${JSON.stringify(transplanted, null, 2)}\n`);
    const marker1 = JSON.parse(readFileSync(join(slot1, ".dispatch-attempt.json"), "utf8")) as Record<string, unknown>;
    marker1["run_index"] = 2;
    marker1["slot_label"] = label2;
    writeFileSync(join(slot2, ".dispatch-attempt.json"), `${JSON.stringify(marker1, null, 2)}\n`);
    unlinkSync(join(slot2, ".intent.json"));
    return { slot2, before: snapshotTree(slot2) };
  }

  async function scan(fx: { trapDir: string; baseRepoDir: string }, all: boolean): Promise<{ exitCode: number; stderr: string }> {
    const args = all
      ? ["run", "--all", "--trap-dir", fx.trapDir]
      : ["run", "trap-1", "--trap-dir", fx.trapDir];
    const res = await runTrapCli(args, { NODE_ENV: "test" }, { baseRepoDir: fx.baseRepoDir, nowMs: () => T0 + 180_000 });
    return { exitCode: res.exitCode, stderr: res.stderr };
  }

  it("rejects another slot's dispatch marker and trace, preserves files, and halts --all", async () => {
    const published = await publishTwo("r34-05-transplant");
    const { slot2, before } = transplantSlot1OntoSlot2({ trapDir: published.fx.trapDir, sha: published.sha });
    const single = await scan(published.fx, false);
    expect(single.exitCode, single.stderr).toBe(11);
    expect(single.stderr).toMatch(/recomputed slot key/);
    expect(single.stderr).not.toMatch(/upstream host/);
    expect(snapshotTree(slot2)).toEqual(before);

    const publishedAll = await publishTwo("r34-05-transplant-all");
    const transplanted = transplantSlot1OntoSlot2({ trapDir: publishedAll.fx.trapDir, sha: publishedAll.sha });
    const all = await scan(publishedAll.fx, true);
    expect(all.exitCode, all.stderr).toBe(11);
    expect(all.stderr).toMatch(/recomputed slot key/);
    expect(all.stderr).not.toMatch(/upstream host/);
    expect(snapshotTree(transplanted.slot2)).toEqual(transplanted.before);
    expect(existsSync(join(publishedAll.fx.trapDir, "runs", "trap-2"))).toBe(false);
  }, 40_000);
});
