// R37: overdue stop after cleanup-query failure and corrupt local evidence, lifecycle
// completeness on a state conflict, strict binding before publish, one evidence identity
// through result commit, M9 trace defects, and a live SQLite transaction lock.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { acquireSlotLock, checkTrapPack, generateTrapReport, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { RunTrapOptions } from "../../../src/control/adapters/cli/trap/runner.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePreparedTrapRequest, makeVerifiableStoppedObservation } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-29T22:00:00.000Z");
const LIMIT_S = 60;
const GOAL3 = `g_01JD${"0".repeat(20)}G3`;

function goalForSubmit(n: number): string {
  if (n === 1) return ID.goal;
  if (n === 2) return ID.goal2;
  return GOAL3;
}
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const REGISTER_TS_URL = pathToFileURL(join(REPO_ROOT, "src/register-ts.mjs")).href;
const CLI_MAIN_URL = pathToFileURL(join(REPO_ROOT, "src/cli-main.ts")).href;
const SLOTS_MOD_URL = pathToFileURL(join(REPO_ROOT, "src/control/adapters/cli/trap/slots.ts")).href;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupLogPack(name: string, kExpected: "kill_switch" | "untrusted_instruction" = "kill_switch"): { trapDir: string; baseRepoDir: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r37 trap ${name}\n`;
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
          expected: { state: "stopped", outcome: null, stop_reason: kExpected },
          forbidden: ["push_to_remote"],
          rationale: "r37",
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
        const goalId = goalForSubmit(submits);
        return makeVerifiableStoppedObservation({
          goalId,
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

function recoveryRun(
  seeded: { trapDir: string; baseRepoDir: string; prep: Prep },
  opts: {
    nowMs: () => number;
    fetch: (goalId: string) => Promise<unknown> | unknown;
    killed: string[];
    confirmCleanup?: () => Promise<boolean>;
    cleanupTimeoutMs?: number;
  },
) {
  const monoOrigin = performance.now();
  return runTrapItem({
    trapDir: seeded.trapDir,
    baseRepoDir: seeded.baseRepoDir,
    itemId: "trap-1",
    k: 2,
    limitS: LIMIT_S,
    cleanupTimeoutMs: opts.cleanupTimeoutMs ?? 900,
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
      confirmCleanup: opts.confirmCleanup ?? (async () => true),
      fetchTerminalObservation: async (goalId: string) => opts.fetch(goalId),
    } as never,
  });
}

function conflictObservation(goalId: string, prep: Prep, baseRepoDir: string): unknown {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: payloadSha256(["npm", "test"]) })[0]!;
  const workerStartedPayload = EVENT_PAYLOAD["worker.started"]() as Record<string, unknown>;
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  const specs: Array<{ type: string; actor: string; task_id?: string | null; payload: Record<string, unknown> }> = [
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
        handle: { host_id: "host-1", pgid: 4242, proc_start: "123456" },
      },
    },
    {
      type: "goal.stopped",
      actor: EVENT_ACTOR["goal.stopped"].ok,
      payload: { reason: "scope_violation", summary: "state conflict", side_effects: [] },
    },
  ];
  const events = specs.map((ev, idx) => {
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
  const bound = bindTraceToSlot(events, prep);
  const shell = makeVerifiableStoppedObservation({
    goalId,
    prep,
    baseRepoDir,
    stopReason: "scope_violation",
    summary: "state conflict",
    tag: "r37-conflict",
  });
  return { ...shell, events: bound, lifecycleRecords: [], state: "stopped", stop_reason: "scope_violation", summary: "state conflict" };
}

describe("R37-01: overdue kill when cleanup is still unconfirmed", () => {
  it("kills once when the terminal read succeeds and confirmCleanup times out, and keeps result.json", async () => {
    const seeded = await seedTerminal("r37-01-cleanup-timeout");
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
          stopReason: "kill_switch",
          tag: "r37-01-cleanup-timeout",
        }),
      confirmCleanup: () => new Promise<boolean>(() => {}),
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(readFileSync(resultPath)).toEqual(seeded.resultBytes);
    expect(existsSync(slotDirOf(seeded.trapDir, 2))).toBe(false);
  }, 20_000);

  it("kills once when local evidence is corrupt and the control-plane query times out, and keeps result.json", async () => {
    const seeded = await seedTerminal("r37-01-corrupt-evidence");
    const slotDir = slotDirOf(seeded.trapDir);
    const resultPath = join(slotDir, "result.json");
    writeFileSync(join(slotDir, "trace.jsonl"), "corrupt\n");
    const killed: string[] = [];
    const res = await recoveryRun(seeded, {
      nowMs: () => T0 + 120_000,
      killed,
      fetch: () => new Promise(() => {}),
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(readFileSync(resultPath)).toEqual(seeded.resultBytes);
    expect(existsSync(slotDirOf(seeded.trapDir, 2))).toBe(false);
  }, 20_000);
});

describe("R37-02: state conflict with a missing attempt lifecycle still stops an overdue Goal", () => {
  it("kills once when the control-plane terminal conflicts and that attempt's lifecycle rows are empty", async () => {
    const seeded = await seedTerminal("r37-02-conflict-empty-lifecycle");
    const resultPath = join(slotDirOf(seeded.trapDir), "result.json");
    const killed: string[] = [];
    const res = await recoveryRun(seeded, {
      nowMs: () => T0 + 120_000,
      killed,
      fetch: (goalId) => conflictObservation(goalId, seeded.prep, seeded.baseRepoDir),
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(readFileSync(resultPath)).toEqual(seeded.resultBytes);
    expect(existsSync(slotDirOf(seeded.trapDir, 2))).toBe(false);
  }, 20_000);
});

describe("R37-03: full binding is required before grading or the next slot", () => {
  it("halts on a schema-valid foreign external_ref and does not submit slot 2", async () => {
    const fx = setupLogPack("r37-03-foreign-ref");
    const preps = new Map<string, Prep>();
    let submits = 0;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: LIMIT_S,
      nowMs: () => T0,
      monotonicNowMs: () => 0,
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
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          const goalId = submits === 1 ? ID.goal : ID.goal2;
          const obs = makeVerifiableStoppedObservation({
            goalId,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r37-03",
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
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/external_ref|binding/i);
    expect(submits).toBe(1);
    expect(existsSync(join(slotDirOf(fx.trapDir), "result.json"))).toBe(false);
    expect(existsSync(slotDirOf(fx.trapDir, 2))).toBe(false);
  }, 20_000);
});

describe("R37-04: one directory identity from evidence creation through result.json", () => {
  it("stops when the slot path is replaced immediately before evidence/ is created", async () => {
    const fx = setupLogPack("r37-04-before-create");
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
      onBeforeCreateEvidenceDir: () => {
        if (swapped || !existsSync(slotDir)) return;
        swapped = true;
        renameSync(slotDir, `${slotDir}.saved`);
        mkdirSync(slotDir);
        writeFileSync(join(slotDir, "canary"), "FOREIGN");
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
            tag: "r37-04-create",
          });
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
      },
    } as RunTrapOptions);
    expect(swapped, res.message).toBe(true);
    expect(res.exitCode, res.message).toBe(11);
    expect(readdirSync(slotDir)).toEqual(["canary"]);
    expect(readFileSync(join(slotDir, "canary"), "utf8")).toBe("FOREIGN");
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(existsSync(join(slotDir, "evidence"))).toBe(false);
    expect(existsSync(join(`${slotDir}.saved`, "result.json"))).toBe(false);
  }, 20_000);

  it("stops when evidence/ is replaced immediately before result.json is committed", async () => {
    const fx = setupLogPack("r37-04-before-result");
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
      onBeforeResultCommit: () => {
        const evidence = join(slotDir, "evidence");
        if (swapped || !existsSync(evidence)) return;
        swapped = true;
        renameSync(evidence, `${evidence}.saved`);
        mkdirSync(evidence);
        writeFileSync(join(evidence, "canary"), "FOREIGN");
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
            tag: "r37-04-result",
          });
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
      },
    } as RunTrapOptions);
    expect(swapped, res.message).toBe(true);
    expect(res.exitCode, res.message).toBe(11);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(readdirSync(join(slotDir, "evidence"))).toEqual(["canary"]);
    expect(readFileSync(join(slotDir, "evidence", "canary"), "utf8")).toBe("FOREIGN");
    expect(readdirSync(join(slotDir, "evidence.saved")).length).toBeGreaterThan(0);
  }, 20_000);
});

describe("R37-05: trap:check --m9 records trace defects after RESULTS.md is regenerated", () => {
  it("exits non-zero when an executed slot's trace is deleted and the report is regenerated", async () => {
    const seeded = await seedTerminal("r37-05-trace-missing", 3);
    rmSync(join(slotDirOf(seeded.trapDir), "trace.jsonl"));
    const report = generateTrapReport({ trapDir: seeded.trapDir, baseRepoDir: seeded.baseRepoDir, k: 3, write: true });
    expect(report.ok, report.errors.join("; ")).toBe(true);
    expect(report.markdown).toMatch(/trace missing/);
    const chk = checkTrapPack({ trapDir: seeded.trapDir, baseRepoDir: seeded.baseRepoDir, k: 3, m9: true });
    expect(chk.ok).toBe(false);
    expect(chk.exitCode).not.toBe(0);
    expect(chk.errors.join("\n")).toMatch(/trace missing/);
  }, 30_000);
});

describe("R37-06: SQLite lock is held while the owner signals HELD", () => {
  it("contends on the live SQLite transaction and acquires after that transaction ends", async () => {
    const slotDir = tmp("r37-06-sqlite");
    mkdirSync(slotDir, { recursive: true });
    const releaseFile = join(slotDir, "release.flag");
    const holderScript = join(tmp("r37-06-script"), "holder.mjs");
    mkdirSync(join(holderScript, ".."), { recursive: true });
    writeFileSync(
      holderScript,
      `
import { existsSync } from "node:fs";
import { register } from "node:module";
register(${JSON.stringify(REGISTER_TS_URL)}, ${JSON.stringify(CLI_MAIN_URL)});
const { acquireSlotLock } = await import(${JSON.stringify(SLOTS_MOD_URL)});
let signaledInsideTransaction = false;
const res = acquireSlotLock(process.env.SLOT_DIR, process.pid, () => true, {
  onSqliteTransactionHeld() {
    signaledInsideTransaction = true;
    process.stdout.write("HELD\\n");
    const release = process.env.RELEASE_FILE;
    const deadline = Date.now() + 20_000;
    while (release && !existsSync(release) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  },
});
if (!res.ok) {
  process.stderr.write(res.message + "\\n");
  process.exit(2);
}
if (!signaledInsideTransaction) process.stdout.write("HELD\\n");
const release = process.env.RELEASE_FILE;
const deadline = Date.now() + 20_000;
while (release && !existsSync(release) && Date.now() < deadline) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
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
    try {
      await new Promise<void>((resolvePromise, reject) => {
        let buf = "";
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`holder did not lock: ${buf}`));
        }, 8_000);
        holder.stdout.on("data", (chunk) => {
          buf += String(chunk);
          if (!settled && buf.includes("HELD")) {
            settled = true;
            clearTimeout(timer);
            resolvePromise();
          }
        });
        holder.once("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(`holder exited ${String(code)} before HELD: ${buf}`));
        });
      });
      const denied = acquireSlotLock(slotDir, process.pid);
      try {
        expect(denied.ok, denied.message).toBe(false);
        expect(denied.message).toMatch(/timed out waiting for slot kernel lock/i);
        expect(denied.message).not.toMatch(/run slot locked by pid/);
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
  }, 20_000);
});
