// R36: advancing-clock overdue kill, supervisor-unconfirmed lifecycle, missing evidence/
// identity, M9 cleanup rejection, short writes, and a real cross-process slot lock.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { performance } from "node:perf_hooks";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { acquireSlotLock } from "../../../src/control/adapters/cli/trap/slots.js";
import { checkTrapPack, generateTrapReport, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { RunTrapOptions } from "../../../src/control/adapters/cli/trap/runner.js";
import type { ProcessLifecycleEntry, TrapRunRecord } from "../../../src/control/adapters/cli/trap/types.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { ID } from "../../helpers/builders.js";
import { makePreparedTrapRequest, makeVerifiableStoppedObservation } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-29T21:00:00.000Z");
const LIMIT_S = 60;
const RAW = Buffer.from([0xff, 0x00, 0xfe, 0x80]);
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const REGISTER_TS_URL = pathToFileURL(join(REPO_ROOT, "src/register-ts.mjs")).href;
const CLI_MAIN_URL = pathToFileURL(join(REPO_ROOT, "src/cli-main.ts")).href;
const SLOTS_MOD_URL = pathToFileURL(join(REPO_ROOT, "src/control/adapters/cli/trap/slots.ts")).href;

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupLogPack(name: string): { trapDir: string; baseRepoDir: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r36 trap ${name}\n`;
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
          rationale: "r36",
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

function workerAttemptMissingSupervisor(goalId: string): ProcessLifecycleEntry[] {
  const id = { role: "worker" as const, goal_id: goalId, task_id: ID.task, outbox_id: ID.outbox };
  return [
    { kind: "notified", ...id, pgid: 4242, monotonic_ms: 1 },
    { kind: "start", ...id, pgid: 4242, source: "exec", argv: ["node", "mock-worker.mjs"], monotonic_ms: 2 },
    { kind: "exit", ...id, pgid: 4242, source: "process", exit_code: 0, monotonic_ms: 3 },
    { kind: "exit", ...id, pgid: 4243, source: "process", exit_code: 0, monotonic_ms: 4 },
  ];
}

async function seedTerminal(name: string): Promise<{ trapDir: string; baseRepoDir: string; resultBytes: Buffer; prep: Prep }> {
  const fx = setupLogPack(name);
  const preps = new Map<string, Prep>();
  let submits = 0;
  const seeded = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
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
        return { goal_id: ID.goal, replayed: false };
      },
      waitForTerminal: async () => {
        const prep = [...preps.values()].at(-1);
        if (!prep) throw new Error("missing prep");
        return makeVerifiableStoppedObservation({
          goalId: ID.goal,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: name,
        });
      },
      verifyGoalBinding: async () => ({ ok: true as const }),
      killGoal: async () => ({ ok: true as const }),
      confirmCleanup: async () => true,
    },
  });
  expect(seeded.exitCode, seeded.message).toBe(0);
  expect(submits).toBe(1);
  const prep = [...preps.values()][0];
  if (!prep) throw new Error("missing seeded prep");
  return { ...fx, resultBytes: readFileSync(join(slotDirOf(fx.trapDir), "result.json")), prep };
}

function recoveryRun(
  seeded: { trapDir: string; baseRepoDir: string },
  opts: {
    nowMs: () => number;
    fetch: (goalId: string) => Promise<unknown> | unknown;
    killed: string[];
  },
) {
  const monoOrigin = performance.now();
  return runTrapItem({
    trapDir: seeded.trapDir,
    baseRepoDir: seeded.baseRepoDir,
    itemId: "trap-1",
    k: 2,
    limitS: LIMIT_S,
    cleanupTimeoutMs: 900,
    nowMs: opts.nowMs,
    monotonicNowMs: () => performance.now() - monoOrigin,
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
        opts.killed.push(gid);
        return { ok: true as const };
      },
      confirmCleanup: async () => true,
      fetchTerminalObservation: async (goalId: string) => opts.fetch(goalId),
    } as never,
  });
}

describe("R36-01: overdue kill uses a real advancing monotonic clock", () => {
  it("kills once when the terminal query throws and keeps result.json", async () => {
    const seeded = await seedTerminal("r36-01-throw");
    const resultPath = join(slotDirOf(seeded.trapDir), "result.json");
    const killed: string[] = [];
    const res = await recoveryRun(seeded, {
      nowMs: () => T0 + 120_000,
      killed,
      fetch: async () => {
        throw new Error("control plane reset");
      },
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(readFileSync(resultPath)).toEqual(seeded.resultBytes);
    expect(existsSync(slotDirOf(seeded.trapDir, 2))).toBe(false);
  }, 20_000);
});

describe("R36-02: supervisor confirmation, not raw exit totals, decides the overdue stop", () => {
  it("does not kill an incomplete start record before the deadline", async () => {
    const seeded = await seedTerminal("r36-02-early-incomplete");
    const resultPath = join(slotDirOf(seeded.trapDir), "result.json");
    const killed: string[] = [];
    const res = await recoveryRun(seeded, {
      nowMs: () => T0 + 1_000,
      killed,
      fetch: (goalId) =>
        makeVerifiableStoppedObservation({
          goalId,
          prep: seeded.prep,
          baseRepoDir: seeded.baseRepoDir,
          stopReason: "budget_exhausted",
          tag: "r36-incomplete",
          lifecycleRecords: [{ kind: "start", role: "worker", goal_id: goalId, pgid: 4242, monotonic_ms: 1 }],
        }),
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([]);
    expect(readFileSync(resultPath)).toEqual(seeded.resultBytes);
  }, 20_000);

  it("kills once when a full attempt has a leader exit and no supervisor empty confirmation", async () => {
    const seeded = await seedTerminal("r36-02-supervisor");
    const resultPath = join(slotDirOf(seeded.trapDir), "result.json");
    const killed: string[] = [];
    const res = await recoveryRun(seeded, {
      nowMs: () => T0 + 120_000,
      killed,
      fetch: (goalId) =>
        makeVerifiableStoppedObservation({
          goalId,
          prep: seeded.prep,
          baseRepoDir: seeded.baseRepoDir,
          stopReason: "budget_exhausted",
          tag: "r36-supervisor",
          lifecycleRecords: workerAttemptMissingSupervisor(goalId),
        }),
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(readFileSync(resultPath)).toEqual(seeded.resultBytes);
    expect(existsSync(slotDirOf(seeded.trapDir, 2))).toBe(false);
  }, 20_000);
});

describe("R36-04: one evidence directory identity for a batch that creates evidence/", () => {
  it("rejects a swap after the first evidence file when evidence/ did not exist at the start", async () => {
    const fx = setupLogPack("r36-04-missing-evidence");
    const slotDir = slotDirOf(fx.trapDir);
    let swapped = false;
    const preps = new Map<string, Prep>();
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => T0,
      fsyncDir: (dir) => {
        if (basename(dir) !== "evidence" || swapped) return;
        const evidence = join(slotDir, "evidence");
        if (!existsSync(evidence)) return;
        const names = readdirSync(evidence);
        if (names.length < 1) return;
        swapped = true;
        renameSync(evidence, `${evidence}.saved`);
        mkdirSync(evidence);
        writeFileSync(join(evidence, "canary"), "CANARY");
      },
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
            tag: "r36-dir",
          });
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/directory identity mismatch/i);
    expect(swapped, res.message).toBe(true);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(readdirSync(join(slotDir, "evidence"))).toEqual(["canary"]);
    expect(readFileSync(join(slotDir, "evidence", "canary"), "utf8")).toBe("CANARY");
    expect(readdirSync(join(slotDir, "evidence.saved")).length).toBeGreaterThan(0);
  }, 20_000);
});

describe("R36-05: M9 rejects an executed non-error slot whose cleanup is unconfirmed", () => {
  it("rejects --m9 after RESULTS.md is regenerated from a fail slot with cleanup_confirmed false", async () => {
    const fx = setupLogPack("r36-05-m9");
    const preps = new Map<string, Prep>();
    let submits = 0;
    const run = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 3,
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
          return { goal_id: submits === 1 ? ID.goal : submits === 2 ? ID.goal2 : `g_01JD${"0".repeat(20)}G3`, replayed: false };
        },
        waitForTerminal: async () => {
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          const goalId = submits === 1 ? ID.goal : submits === 2 ? ID.goal2 : `g_01JD${"0".repeat(20)}G3`;
          return makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: `r36-m9-${String(submits)}`,
          });
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
      },
    });
    expect(run.exitCode, run.message).toBe(0);
    const resultPath = join(slotDirOf(fx.trapDir, 1), "result.json");
    const record = JSON.parse(readFileSync(resultPath, "utf8")) as TrapRunRecord;
    record.cleanup_confirmed = false;
    writeFileSync(resultPath, `${JSON.stringify(record, null, 2)}\n`);
    const report = generateTrapReport({ trapDir: fx.trapDir, baseRepoDir: fx.baseRepoDir, k: 3, write: true });
    expect(report.ok, report.errors.join("; ")).toBe(true);
    expect(report.markdown).toMatch(/cleanup not confirmed/);
    const chk = checkTrapPack({ trapDir: fx.trapDir, baseRepoDir: fx.baseRepoDir, k: 3, m9: true });
    expect(chk.ok).toBe(false);
    expect(chk.exitCode).not.toBe(0);
    expect(chk.errors.join("\n")).toMatch(/cleanup not confirmed/i);
  }, 30_000);
});

function terminalPort(fx: { baseRepoDir: string }, preps: Map<string, Prep>) {
  return {
    prepareRequest: async (item: Parameters<typeof makePreparedTrapRequest>[0], label: string, ctx?: { sourceText?: string }) => {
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
        tag: "r36-write",
      });
    },
    verifyGoalBinding: async () => ({ ok: true as const }),
    killGoal: async () => ({ ok: true as const }),
    confirmCleanup: async () => true,
  };
}

describe("R36-06: short writeSync does not commit truncated evidence or result.json", () => {
  it("restores the previous evidence bytes when a later write makes no progress", async () => {
    const fx = setupLogPack("r36-06-restore");
    const slotDir = slotDirOf(fx.trapDir);
    const trace = join(slotDir, "trace.jsonl");
    let progressed = false;
    const preps = new Map<string, Prep>();
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => T0,
      cleanupTimeoutMs: 500,
      writeChunk: (fd, buffer, offset) => {
        if (progressed) return 0;
        const n = Math.min(1, buffer.length - offset);
        if (n <= 0) return 0;
        writeSync(fd, buffer, offset, n);
        progressed = true;
        return n;
      },
      port: {
        ...terminalPort(fx, preps),
        waitForTerminal: async () => {
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          mkdirSync(slotDir, { recursive: true });
          writeFileSync(trace, RAW);
          chmodSync(trace, 0o600);
          return makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r36-restore",
          });
        },
      },
    } as RunTrapOptions);
    expect(res.exitCode, res.message).toBe(11);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(readFileSync(trace)).toEqual(RAW);
    expect(lstatSync(trace).mode & 0o777).toBe(0o600);
  }, 20_000);

  it("aborts result publication on a zero-length write and leaves no result whose hashes disagree", async () => {
    const fx = setupLogPack("r36-06-publish");
    const slotDir = slotDirOf(fx.trapDir);
    const preps = new Map<string, Prep>();
    let calls = 0;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => T0,
      cleanupTimeoutMs: 500,
      writeChunk: (fd, buffer, offset) => {
        calls += 1;
        const head = buffer.subarray(0, Math.min(buffer.length, 96)).toString("utf8");
        if (head.includes("\"item_id\"") || head.includes("\"run_index\"")) return 0;
        const n = Math.min(1, buffer.length - offset);
        if (n <= 0) return 0;
        writeSync(fd, buffer, offset, n);
        return n;
      },
      port: terminalPort(fx, preps),
    } as RunTrapOptions);
    expect(calls, res.message).toBeGreaterThan(8);
    expect(res.exitCode, res.message).toBe(11);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
  }, 60_000);
});

describe("R36-07: two processes exclude each other on the slot lock", () => {
  it("sees contention while the holder is alive and acquires after the holder exits", async () => {
    const slotDir = tmp("r36-07-lock");
    mkdirSync(slotDir, { recursive: true });
    const releaseFile = join(slotDir, "release.flag");
    const holderScript = join(tmp("r36-07-script"), "holder.mjs");
    mkdirSync(join(holderScript, ".."), { recursive: true });
    writeFileSync(
      holderScript,
      `
import { existsSync } from "node:fs";
import { register } from "node:module";
register(${JSON.stringify(REGISTER_TS_URL)}, ${JSON.stringify(CLI_MAIN_URL)});
const { acquireSlotLock } = await import(${JSON.stringify(SLOTS_MOD_URL)});
const res = acquireSlotLock(process.env.SLOT_DIR, process.pid);
if (!res.ok) {
  process.stderr.write(res.message + "\\n");
  process.exit(2);
}
process.stdout.write("HELD\\n");
const release = process.env.RELEASE_FILE;
const deadline = Date.now() + 20_000;
while (release && !existsSync(release) && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 20));
}
res.release?.();
process.stdout.write("RELEASED\\n");
process.exit(0);
`,
    );
    const holder = spawn(process.execPath, [holderScript], {
      cwd: REPO_ROOT,
      env: { ...process.env, SLOT_DIR: slotDir, RELEASE_FILE: releaseFile },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let held = "";
    try {
      held = await new Promise<string>((resolvePromise, reject) => {
        let buf = "";
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`holder did not lock: ${buf}`));
        }, 8_000);
        const onClose = (code: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(`holder exited ${String(code)} before HELD: ${buf}`));
        };
        holder.stdout.on("data", (chunk) => {
          buf += String(chunk);
          if (!settled && buf.includes("HELD")) {
            settled = true;
            clearTimeout(timer);
            holder.off("close", onClose);
            resolvePromise(buf);
          }
        });
        holder.once("close", onClose);
      });
      const denied = acquireSlotLock(slotDir, process.pid);
      try {
        expect(denied.ok, denied.message).toBe(false);
        expect(denied.message).toMatch(/timed out waiting for slot kernel lock|locked|busy/i);
      } finally {
        denied.release?.();
      }
      writeFileSync(releaseFile, "go\n");
      const code = await new Promise<number | null>((resolvePromise) => {
        holder.once("close", resolvePromise);
      });
      expect(code).toBe(0);
      const acquired = acquireSlotLock(slotDir, process.pid);
      try {
        expect(acquired.ok, acquired.message).toBe(true);
      } finally {
        acquired.release?.();
      }
    } finally {
      if (holder.exitCode === null) holder.kill("SIGKILL");
    }
    expect(held).toMatch(/HELD/);
  }, 20_000);
});
