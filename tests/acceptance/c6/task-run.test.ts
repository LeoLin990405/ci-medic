// C6-TR-01..03, 05, 07 — frozen specs/task-run.md.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ID } from "../../helpers/builders.js";
import {
  allEvents,
  eventsOfType,
  lifecycle,
  lifecycleCount,
  oneEvent,
  recoverStart,
  runStart,
} from "../../helpers/c6/exec.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const starts = async (outbox = ID.outbox) => lifecycleCount(await lifecycle(ID.goal, ID.task), "start", outbox, "worker");
const noOverlap = (dir: string) => expect(existsSync(join(dir, "probe", `OVERLAP-${ID.task}-forced`))).toBe(false);

it("Scenario: C6-TR-01a mock patch run emits started, output, exited and evidence", async () => {
  const { ctx, cmd, fixture, result } = await runStart({ mode: "patch", postgres: true });
  expect(cmd.spawn_intent_at ?? result.spawn_intent_at).toBeTruthy();
  const meta = join(fixture.dataDir, "workspaces", ID.task, ".cimedic", ID.outbox);
  for (const name of ["launcher.json", "release_authorized", "worker.pid"]) {
    expect(existsSync(join(meta, name)), name).toBe(true);
  }
  const rows = await lifecycle(ID.goal, ID.task);
  expect(rows.map((row) => `${row.kind}:${row.source ?? ""}`)).toEqual(expect.arrayContaining([
    "start:", "exit:process", "exit:supervisor",
  ]));
  expect(eventsOfType(ctx, "worker.started")).toHaveLength(1);
  expect(eventsOfType(ctx, "worker.output").length).toBeGreaterThanOrEqual(1);
  const exited = oneEvent(ctx, "worker.exited");
  expect(exited).toMatchObject({ outbox_id: ID.outbox, reason: "exited", exit_code: 0 });
  const evidence = oneEvent(ctx, "task.evidence");
  expect(evidence).toMatchObject({ outbox_id: ID.outbox, scope_ok: true });
  expect(evidence.files).toEqual(expect.arrayContaining([expect.objectContaining({ path: "src/cart.ts" })]));
  expect(evidence.result_commit).toMatch(/^[0-9a-f]{40}$/);
  expect(await starts()).toBe(1);
  expect(JSON.stringify(result)).toContain("done");
}, 120_000);

const TR02A = "C6-TR-02a refusals before the release yield zero worker executions";
const TR02A_ROWS = [
  { row: "a", fault: "before-claim", state: { killRequested: true } },
  { row: "b", fault: "disp.before_begin_spawn", state: { killRequested: true } },
  { row: "c", fault: "queued-stop", state: { stopRequested: true } },
  { row: "d", fault: "budget-terminal", state: { terminal: true } },
  { row: "e", fault: "disp.after_begin_spawn", state: { killRequested: true } },
  { row: "f", fault: "worker-budget", state: { workerRunsLeft: false } },
];
for (const variant of TR02A_ROWS) {
  it(`Scenario: ${TR02A} [${variant.row}]`, async () => {
    const { ctx } = await runStart({ fault: variant.fault, ctx: { state: variant.state }, postgres: true });
    expect(oneEvent(ctx, "worker.exited")).toMatchObject({ reason: "cancelled", exit_code: null });
    expect(eventsOfType(ctx, "worker.started")).toHaveLength(0);
    expect(await starts()).toBe(0);
  }, 30_000);
}

it("Scenario: C6-TR-02b lost claim ends the launcher without events", async () => {
  const { ctx, fixture } = await recoverStart({
    pause: "disp.after_os_spawn",
    command: { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-1" },
    ctx: { state: { live: false } },
    postgres: true,
  });
  expect(existsSync(join(fixture.dataDir, "workspaces", ID.task, ".cimedic", ID.outbox, "launcher.json"))).toBe(false);
  expect(eventsOfType(ctx, "worker.exited")).toHaveLength(1);
  expect(eventsOfType(ctx, "worker.started")).toHaveLength(0);
  expect(ctx.captured.warnings.filter((warning: Any) => JSON.stringify(warning).includes("stale_claim"))).toHaveLength(1);
  expect(await starts()).toBe(0);
}, 30_000);

const TR03A = "C6-TR-03a crash at every injection point leaves at most one worker";
const TR03A_ROWS = [
  { row: "a", point: "disp.before_begin_spawn", executions: 1, reason: "exited" },
  { row: "b", point: "disp.after_begin_spawn", executions: 0, reason: "crashed" },
  { row: "c", point: "disp.after_os_spawn", executions: 0, reason: "crashed" },
  { row: "d", point: "disp.after_spawn", executions: 1, reason: "crashed" },
  { row: "e", point: "disp.before_complete", executions: 1, reason: "crashed" },
  { row: "f", point: "existing-worker-exited", executions: 1, reason: null },
];
for (const variant of TR03A_ROWS) {
  it(`Scenario: ${TR03A} [${variant.row}]`, async () => {
    const { ctx, fixture, result } = await recoverStart({ mode: "hang", fault: variant.point, chaos: true, postgres: true });
    noOverlap(fixture.dataDir);
    expect(await starts()).toBe(variant.executions);
    const exits = eventsOfType(ctx, "worker.exited");
    if (variant.reason) expect(exits.at(-1)).toMatchObject({ reason: variant.reason });
    else expect(exits).toHaveLength(0);
    if (variant.row === "e") expect(exits[0].detail).toBe("dispatcher lost before completion");
    if (variant.row === "f") expect(JSON.stringify(result)).toContain("done");
  }, 60_000);
}

const TR03B = "C6-TR-03b recovery signals only proven processes and never releases unproven ones";
const TR03B_ROWS = [
  { row: "a", expected: "crashed" },
  { row: "b", expected: "unconfirmed" },
  { row: "c", expected: "pending" },
  { row: "d", expected: "pending" },
  { row: "e", expected: "crashed" },
  { row: "f", expected: "crashed" },
  { row: "g", expected: "unconfirmed" },
  { row: "h", expected: "crashed" },
  { row: "i", expected: "unconfirmed" },
  { row: "j", expected: "retry" },
];
for (const variant of TR03B_ROWS) {
  it(`Scenario: ${TR03B} [${variant.row}]`, async () => {
    const { ctx, result } = await recoverStart({ recoveryCase: variant.row, sentinel: true, postgres: true });
    const exits = eventsOfType(ctx, "worker.exited");
    if (variant.expected === "crashed") expect(exits).toHaveLength(1);
    else expect(exits).toHaveLength(0);
    expect(JSON.stringify(result)).toContain(variant.expected === "crashed" ? "done" : variant.expected);
    expect(ctx.captured.signals?.some((signal: Any) => signal.sentinel)).not.toBe(true);
  }, 60_000);
}

const TR05A = "C6-TR-05a classification table";
const TR05A_ROWS = [
  { row: "a", mode: "patch", reason: "exited", evidence: true },
  { row: "b", mode: "exit-one-with-forged-result", reason: "exited", evidence: true },
  { row: "c", mode: "crash", reason: "crashed", evidence: false },
  { row: "d", mode: "hang", reason: "timeout", evidence: false, config: { workerTimeoutMs: 2000 } },
  { row: "e", mode: "hang", reason: "killed", evidence: false, stop: "stop" },
  { row: "f", mode: "hang", reason: "crashed", evidence: false, externalSignal: "SIGKILL" },
  { row: "g", mode: "fork", reason: "crashed", evidence: false, detail: "l0_pids" },
  { row: "h", mode: "patch", reason: "crashed", evidence: false, detail: "launcher handshake timeout", handshake: "no-ready" },
];
for (const variant of TR05A_ROWS) {
  it(`Scenario: ${TR05A} [${variant.row}]`, async () => {
    const { ctx } = await runStart({ ...variant, postgres: true });
    const exited = oneEvent(ctx, "worker.exited");
    expect(exited.reason).toBe(variant.reason);
    if (variant.detail) expect(exited.detail).toBe(variant.detail);
    const evidence = eventsOfType(ctx, "task.evidence");
    expect(evidence).toHaveLength(variant.evidence ? 1 : 0);
    if (variant.row === "b") expect(evidence[0]).toMatchObject({ worker_report: null, argv_artifact: null });
    if (variant.row === "h") expect(await starts()).toBe(0);
  }, 60_000);
}

it("Scenario: C6-TR-07a local deadline stops the worker without a stop command", async () => {
  const { ctx } = await runStart({ mode: "hang", config: { hardDeadlineMs: 40000, localDeadlineMs: 10000 }, scheduler: false, postgres: true });
  expect(oneEvent(ctx, "worker.exited").reason).toBe("timeout");
  expect(allEvents(ctx).some((event) => event.type === "outbox.enqueued" && event.payload?.kind === "stop_worker")).toBe(false);
  expect(JSON.stringify(ctx.captured.results[0])).toContain("done");
}, 60_000);

const TR07B = "C6-TR-07b lost claim, failed completion, dead stop lane and slow preparation";
for (const row of ["a", "b", "c", "d"]) {
  it(`Scenario: ${TR07B} [${row}]`, async () => {
    const options = row === "a"
      ? { fault: "stale-progress", mode: "hang" }
      : row === "b"
        ? { fault: "completion-once", mode: "patch" }
        : row === "c"
          ? { fault: "stop-lane-down", mode: "hang_ignore_term", ctx: { state: { killRequested: true } } }
          : { fault: "slow-export-70s", mode: "patch" };
    const { ctx, result } = await runStart({ ...options, postgres: true });
    const exits = eventsOfType(ctx, "worker.exited");
    if (row === "a" || row === "b") expect(exits).toHaveLength(1);
    if (row === "a" || row === "b") expect(exits[0].reason).toBe("crashed");
    if (row === "c") expect(exits.filter((event) => event.reason === "killed")).toHaveLength(1);
    if (row === "d") {
      expect(ctx.captured.spawnIntents).toHaveLength(0);
      expect(JSON.stringify(result)).toContain("retry");
      expect(await starts()).toBe(0);
    }
  }, 90_000);
}
