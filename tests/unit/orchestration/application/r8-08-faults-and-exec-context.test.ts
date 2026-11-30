// R8c-01 / R8c-02: synchronous pause cwd pinning, disp fault wiring, and enriched getTaskContext.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, OUTBOX, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const HOLDER = "host-r8-08";
const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

beforeEach(() => {
  unhandled.length = 0;
});

afterEach(async () => {
  await flushTicks(8);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

const RECEIVED: R7Event = {
  goal_seq: 1,
  type: "goal.received",
  id: r7EventId(1),
  causation_id: null,
  payload: {
    objective: "fix",
    limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 },
  },
};

async function pauseCwdDuring(point: string, pauseDir: string): Promise<string[]> {
  const { createFaultsFactory } = await importAllOrFail("src/orchestration/application/factories/faults-factory.ts", [
    "createFaultsFactory",
  ]);
  const factory = createFaultsFactory({ nodeEnv: "test" });
  const faults = factory.create("env", { pauseDir }).port;
  const cwdSamples: string[] = [];
  const orig = process.cwd();
  const pending = faults.pause(point).then(() => {
    cwdSamples.push(process.cwd());
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  cwdSamples.push(process.cwd());
  writeFileSync(join(pauseDir, `${point}.release`), "go");
  await pending;
  expect(process.cwd()).toBe(orig);
  return cwdSamples;
}

it("overlapping pause(a) and pause(b) never leave process.cwd in the pause directory across async waits", async () => {
  const pauseDir = mkdtempSync(join(tmpdir(), "c4-pause-overlap-"));
  try {
    const samples = await Promise.all([
      pauseCwdDuring("disp.between_recheck_and_release", pauseDir),
      pauseCwdDuring("turn.after_context_build", pauseDir),
    ]);
    for (const row of samples) {
      for (const cwd of row) {
        expect(cwd).not.toBe(pauseDir);
      }
    }
    expect(existsSync(join(pauseDir, "disp.between_recheck_and_release.waiting"))).toBe(true);
    expect(existsSync(join(pauseDir, "turn.after_context_build.waiting"))).toBe(true);
  } finally {
    rmSync(pauseDir, { recursive: true, force: true });
  }
});

it("refuses ancestor symlink swap before opening the pause marker", async () => {
  const pauseDir = mkdtempSync(join(tmpdir(), "c4-pause-ancestor-"));
  const { createFaultsFactory } = await importAllOrFail("src/orchestration/application/factories/faults-factory.ts", [
    "createFaultsFactory",
  ]);
  try {
    const factory = createFaultsFactory({ nodeEnv: "test" });
    const faults = factory.create("env", { pauseDir }).port;
    const point = "disp.after_claim";
    const pending = faults.pause(point);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const waiting = join(pauseDir, `${point}.waiting`);
    expect(existsSync(waiting)).toBe(true);
    const moved = `${pauseDir}.moved`;
    const { renameSync, symlinkSync } = await import("node:fs");
    renameSync(pauseDir, moved);
    symlinkSync(moved, pauseDir);
    writeFileSync(join(moved, `${point}.release`), "x");
    await expect(pending).rejects.toMatchObject({ code: "ELOOP" });
  } finally {
    rmSync(pauseDir, { recursive: true, force: true });
    try {
      rmSync(`${pauseDir}.moved`, { recursive: true, force: true });
    } catch {
      // absent
    }
  }
});

it("disp.before_complete kill runs before settlement and a hit crash leaves the command unsettled", async () => {
  const store = r7Store({ events: [RECEIVED], claims: [[{
    goal_id: GOAL,
    goalId: GOAL,
    kind: "start_worker",
    outbox_id: OUTBOX,
    claim_token: "tok-1",
    attempts: 1,
    task_id: TASK,
  }]] });
  let beforeCompleteHit = false;
  const { createFaultsFactory } = await importAllOrFail("src/orchestration/application/factories/faults-factory.ts", [
    "createFaultsFactory",
  ]);
  const pauseDir = mkdtempSync(join(tmpdir(), "c4-before-complete-"));
  const factory = createFaultsFactory({ nodeEnv: "test", fault: "disp.before_complete:1" });
  const faultsPort = factory.create("env", { pauseDir }).port;
  const wired = await (async () => {
    const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
    return wireLiveHost({
      domain: minimalUpstreamDomain({ create: () => store }),
      registry: wireTestRegistry({ execute: () => Promise.resolve({ kind: "complete", drafts: [] }) }),
      faults: {
        hit(point: string) {
          if (point === "disp.before_complete") {
            beforeCompleteHit = true;
            throw Object.assign(new Error("fault.kill disp.before_complete"), { code: "FaultKill" });
          }
          faultsPort.hit(point);
        },
        async pause(point: string) {
          await faultsPort.pause(point);
        },
      },
      holder: HOLDER,
      maxWorkers: 1,
      storeKind: "fake",
      storeConfig: {},
      testPauseDir: pauseDir,
    });
  })();
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  try {
    await wired.started;
    writeFileSync(join(pauseDir, "disp.after_claim.release"), "go");
    wired.host.doorbell();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 80);
    });
    await flushTicks(8);
    expect(beforeCompleteHit).toBe(true);
    expect(store.calls.complete).toEqual([]);
  } finally {
    try {
      writeFileSync(join(pauseDir, "disp.after_claim.release"), "go");
    } catch {
      // already removed
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
    rmSync(pauseDir, { recursive: true, force: true });
  }
}, 15_000);

it("disp.after_claim pause fires at claim before execute begins", async () => {
  const store = r7Store({ events: [RECEIVED], claims: [[{
    goal_id: GOAL,
    goalId: GOAL,
    kind: "start_worker",
    outbox_id: OUTBOX,
    claim_token: "tok-1",
    attempts: 1,
    task_id: TASK,
  }]] });
  const order: string[] = [];
  const pauseDir = mkdtempSync(join(tmpdir(), "c4-after-claim-"));
  const { createFaultsFactory } = await importAllOrFail("src/orchestration/application/factories/faults-factory.ts", [
    "createFaultsFactory",
  ]);
  const factory = createFaultsFactory({ nodeEnv: "test" });
  const faults = factory.create("env", { pauseDir }).port;
  let releaseExecute: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    releaseExecute = resolve;
  });
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }),
    registry: wireTestRegistry({
      execute() {
        order.push("execute");
        return held;
      },
    }),
    faults: {
      hit(point: string) {
        order.push(`hit:${point}`);
        faults.hit(point);
      },
      async pause(point: string) {
        order.push(`pause:${point}`);
        await faults.pause(point);
      },
    },
    holder: HOLDER,
    maxWorkers: 1,
    storeKind: "fake",
    storeConfig: {},
    testPauseDir: pauseDir,
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  try {
    await wired.started;
    wired.host.doorbell();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(order).toEqual(["pause:disp.after_claim"]);
    writeFileSync(join(pauseDir, "disp.after_claim.release"), "go");
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 80);
    });
    await flushTicks(8);
    expect(order).toEqual(["pause:disp.after_claim", "hit:disp.after_claim", "execute"]);
    releaseExecute?.({ kind: "complete", drafts: [] });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    await flushTicks(8);
  } finally {
    try {
      writeFileSync(join(pauseDir, "disp.after_claim.release"), "go");
    } catch {
      // already removed
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
    rmSync(pauseDir, { recursive: true, force: true });
  }
}, 15_000);

it("getTaskContext returns persisted task facts beyond the raw getTask row", async () => {
  const created: R7Event = {
    goal_seq: 2,
    type: "task.created",
    id: r7EventId(2),
    causation_id: r7EventId(1),
    payload: { task_id: TASK, role: "worker", workspace_ref: `ws/${TASK}`, objective: "fix" },
  };
  const started: R7Event = {
    goal_seq: 3,
    type: "worker.started",
    id: r7EventId(3),
    causation_id: r7EventId(2),
    payload: { task_id: TASK, outbox_id: OUTBOX, handle: "h-1" },
  };
  const store = r7Store({
    events: [RECEIVED, created, started],
    claims: [[{
      goal_id: GOAL,
      goalId: GOAL,
      kind: "start_worker",
      outbox_id: OUTBOX,
      claim_token: "tok-1",
      attempts: 1,
      task_id: TASK,
      spawn_host: "host-old",
      spawn_intent_at: "2026-11-28T12:00:00.000Z",
    }]],
    tasks: [{ task_id: TASK, role: "worker", state: "running", workspace_ref: `ws/${TASK}` }],
  });
  store.getCommand = async (outboxId: string) => ({
    outbox_id: outboxId,
    kind: "start_worker",
    task_id: TASK,
    state: "running",
    spawn_intent_at: "2026-11-28T12:00:00.000Z",
    spawn_host: "host-old",
  });
  const logLines: string[] = [];
  const telemetryEvents: string[] = [];
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }),
    registry: wireTestRegistry({
      async execute(_cmd, ctx) {
        const task = await (ctx as { getTaskContext(id: string): Promise<Record<string, unknown>> }).getTaskContext(TASK);
        expect(task).toMatchObject({
          task_id: TASK,
          task_created: created.payload,
          outbox_id: OUTBOX,
          command_status: "running",
          spawn_intent_at: "2026-11-28T12:00:00.000Z",
          spawn_host: "host-old",
          worker_started: true,
          worker_exited: false,
        });
        const artifacts = (ctx as { artifacts?: { read(n: string): Promise<unknown> } }).artifacts;
        const logger = (ctx as { logger?: { info(l: string): void } }).logger;
        const telemetry = (ctx as { telemetry?: { event(n: string): void } }).telemetry;
        expect(artifacts?.read).toBeTypeOf("function");
        expect(logger?.info).toBeTypeOf("function");
        expect(telemetry?.event).toBeTypeOf("function");
        logger?.info("exec-context-ok");
        telemetry?.event("exec.probe");
        await artifacts?.read("trace");
        return { kind: "complete", drafts: [] };
      },
    }),
    faults: { hit() {}, async pause() {} },
    holder: HOLDER,
    maxWorkers: 1,
    storeKind: "fake",
    storeConfig: {},
    executorLogger: { info: (l) => logLines.push(l), warn: (l) => logLines.push(l), error: (l) => logLines.push(l) },
    executorTelemetry: { event: (n) => telemetryEvents.push(n) },
    executorArtifacts: {
      async read(name: string) {
        return new TextEncoder().encode(name);
      },
      async write() {},
    },
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  try {
    await wired.started;
    wired.host.doorbell();
    await flushTicks(40);
    expect(logLines).toContain("exec-context-ok");
    expect(telemetryEvents).toContain("exec.probe");
    expect(store.calls.complete).toHaveLength(1);
  } finally {
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("concurrent host relative file I/O during pause does not read the pause marker path", async () => {
  const hostCwd = process.cwd();
  const pauseDir = mkdtempSync(join(tmpdir(), "c4-host-io-"));
  const rel = "host-relative.probe";
  const abs = join(hostCwd, rel);
  try {
    const { createFaultsFactory } = await importAllOrFail("src/orchestration/application/factories/faults-factory.ts", [
      "createFaultsFactory",
    ]);
    const factory = createFaultsFactory({ nodeEnv: "test" });
    const faults = factory.create("env", { pauseDir }).port;
    const point = "shutdown.waiting_tx";
    const pending = faults.pause(point);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const outcome = (() => {
      try {
        writeFileSync(rel, "host-cwd");
        return readFileSync(rel, "utf8");
      } catch {
        return "fail";
      }
    })();
    expect(outcome).toBe("host-cwd");
    writeFileSync(join(pauseDir, `${point}.release`), "go");
    await pending;
  } finally {
    rmSync(pauseDir, { recursive: true, force: true });
    try {
      rmSync(abs, { force: true });
    } catch {
      // absent
    }
  }
});