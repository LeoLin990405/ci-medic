// C7-KILL-04..05 (c7b-kill-chaos/specs/kill-latency-chaos.md): kill latency and the spawn races,
// end to end. Production-like assembly (real Scheduler and Dispatcher, the C6 mock Worker in
// modes `patch` and `hang_ignore_term`, the scripted runtime, Postgres); kills go through the
// public CLI or the kill endpoint. Timing follows the spec's rules (see helpers/c7/chaos.ts):
// `t0` is the database time right after each member's kill transaction commits (C2 hook
// `afterKillMemberCommit`), `t1` is the supervisor-confirmed exit of the last Worker process
// group (C6 lifecycle recorder). Every measurement is printed. On a baseline each case fails at
// the missing assembly entry, before any database or process is touched.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  HOOK,
  PAUSE,
  PauseDir,
  chaosRig,
  eventsOf,
  exitedEvents,
  execCountOf,
  firstExitTime,
  goalState,
  idemKey,
  killByHttp,
  lastOf,
  p95,
  released,
  reportRows,
  scenarioTitle,
  sleep,
  startWorkerGoal,
  submitTo,
  supervisorExitTime,
  until,
  useTmpDirs,
  waitForEvents,
  type ChaosRig,
  type RecorderRecord,
} from "../../helpers/c7/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const tmp = useTmpDirs();
const P95_LIMIT = 3_000;
const SINGLE_LIMIT = 3_500;
const GLOBAL_LIMIT = 5_000;
const RUNS = 20;
const key = (n: number): string => idemKey(n, "c7b");
const sleepRandom = (maxMs: number): Promise<void> => sleep(Math.floor(Math.random() * maxMs));

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

// ---------- C7-KILL-04a ----------
it(scenarioTitle("C7-KILL-04a PRD-S9 operator kill stops everything within 3 s"), async () => {
  const samples: number[] = [];
  for (let run = 0; run < RUNS; run++) {
    const mode = run % 2 === 0 ? "patch" : "hang_ignore_term";
    const rig = await chaosRig(tmp(`kill-04a-${run}`), { mockWorker: { mode } });
    const goal = await startWorkerGoal(rig, key(run));
    await sleepRandom(2_000); // somewhere 0–2 s after worker.started
    const report = rig.cli(["kill", goal.id]);
    expect(report.code, `run ${run}: ${report.stdout}${report.stderr}`).toBe(0);
    const sample = await rig.sample(goal.id);
    expect(sample.problem, `run ${run}`).toBeNull();
    samples.push(sample.value as number);
    const last = (await exitedEvents(rig, goal.id)).at(-1);
    if (mode === "hang_ignore_term") expect(last?.payload.signal, `run ${run} (hang_ignore_term)`).toBe("SIGKILL");
    const view = await goalState(rig, goal.id);
    expect(view.state, `run ${run}`).toBe("stopped");
    expect(view.stop_reason, `run ${run}`).toBe("kill_switch");
    await rig.cp.close();
  }
  console.log(`C7-KILL-04a t1-t0 (ms), ${samples.length} runs: ${samples.join(", ")}`);
  expect(samples).toHaveLength(RUNS);
  expect(p95(samples), "p95 of the 20 runs").toBeLessThanOrEqual(P95_LIMIT);
  expect(Math.max(...samples), "no single run above 3.5 s").toBeLessThanOrEqual(SINGLE_LIMIT);
}, 1_800_000);

// ---------- C7-KILL-04b ----------
it(scenarioTitle("C7-KILL-04b global kill within 5 s of registration"), async () => {
  // The queue is shared with the assembly: it names the mode of the next Worker start.
  const modes: string[] = [];
  const rig = await chaosRig(tmp("kill-04b"), { mockWorker: { modes }, env: { CIMEDIC_MAX_WORKERS: "5" } });
  const nextMode = (mode: string): void => {
    modes.splice(0, modes.length, mode);
  };
  for (let rep = 0; rep < 5; rep++) {
    // A terminal member (finished, its Worker exited): flagged at registration, terminal fields unchanged.
    nextMode("patch");
    const finished = await submitTo(rig, key(100 + rep));
    await waitForEvents(rig.cp, finished, (list) => list.some((e) => e.type === "goal.finished"), "goal.finished", 180_000);
    // Five in-progress goals, each with a running mock Worker: two cooperative, three hang_ignore_term.
    const members: Array<{ id: string; taskId: string }> = [];
    for (let i = 0; i < 5; i++) {
      nextMode(i < 2 ? "patch" : "hang_ignore_term");
      members.push(await startWorkerGoal(rig, key(200 + 10 * rep + i)));
    }
    // One more goal commits before the registration (it is a member) …
    const early = await submitTo(rig, key(300 + rep));
    // … and one is held back until after the registration (it is not a member; R37).
    const gate = { armed: true, entered: deferred(), release: deferred() };
    rig.cp.counter.setFault("createGoal", async (original, args) => {
      if (!gate.armed) return original(...args);
      gate.armed = false;
      gate.entered.resolve();
      await gate.release.promise;
      return original(...args);
    });
    const lateSubmission = submitTo(rig, key(400 + rep));
    await gate.entered.promise;

    // T0 is taken by the client right before `kill --all`: never later than the registration commit (conservative).
    const t0Client = Date.now();
    const report = rig.cli(["kill", "--all"]);
    expect(report.code, `rep ${rep}: ${report.stdout}${report.stderr}`).toBe(0);
    const exits: number[] = [];
    for (const member of members) {
      const time = supervisorExitTime(await rig.recordsOfGoal(member.id));
      if (time !== null) exits.push(time);
    }
    expect(exits, `rep ${rep}: every running worker's exit is confirmed`).toHaveLength(members.length);
    const t1All = Math.max(...exits);
    gate.release.resolve();
    rig.cp.counter.clearFaults();
    const late = await lateSubmission;

    const t0s: number[] = [];
    const t1s: number[] = [];
    for (const member of members) {
      const sample = await rig.sample(member.id);
      expect(sample.problem, `rep ${rep}`).toBeNull();
      expect(sample.value, `rep ${rep}: each member's own t1 − t0`).toBeLessThanOrEqual(SINGLE_LIMIT);
      t0s.push(rig.t0.get(member.id) as number);
      t1s.push(supervisorExitTime(await rig.recordsOfGoal(member.id)) as number);
    }
    console.log(`C7-KILL-04b rep ${rep + 1}: T0=${t0Client} t0=[${t0s.join(", ")}] t1=[${t1s.join(", ")}] T1=${t1All} (T1-T0=${t1All - t0Client} ms)`);
    expect(t1All - t0Client, "the global kill completes within 5 s of the registration").toBeLessThanOrEqual(GLOBAL_LIMIT);
    expect(reportRows(report.stdout).length, "the report lists a row for every running worker").toBeGreaterThanOrEqual(members.length);
    // Every member, terminal ones included, is flagged; the terminal fields did not move.
    for (const id of [...members.map((m) => m.id), finished, early]) expect((await goalState(rig, id)).kill_requested, `${id} is flagged`).toBe(true);
    const finishedView = await goalState(rig, finished);
    expect(finishedView.state).toBe("finished");
    expect(finishedView.outcome).toBe("fixed");
    // The goal that waited is not a member: it spawns and runs as usual.
    expect((await goalState(rig, late)).kill_requested).toBe(false);
    await waitForEvents(rig.cp, late, (list) => list.some((e) => e.type === "worker.started"), "the late goal's worker starts", 120_000);
    expect((await eventsOf(rig, late)).some((e) => e.type === "operator.kill")).toBe(false);
    expect(rig.cli(["kill", late]).code, "cleanup of the late goal").toBe(0);
  }
}, 1_800_000);

// ---------- C7-KILL-04c ----------
it(scenarioTitle("C7-KILL-04c start point is the commit, not the response"), async () => {
  for (let rep = 0; rep < 5; rep++) {
    // The HTTP layer waits 2 s after the kill transaction committed before it answers 202.
    const rig = await chaosRig(tmp(`kill-04c-${rep}`), {
      mockWorker: { mode: "hang_ignore_term" },
      hooks: {
        [HOOK.httpBeforeKillResponse]: async () => {
          await sleep(2_000);
        },
      },
    });
    const goal = await startWorkerGoal(rig, key(500 + rep));
    const sentAt = Date.now();
    const res = await killByHttp(rig, goal.id, key(600 + rep));
    const receivedAt = sentAt + res.durationMs;
    expect(res.status, res.raw).toBe(202);
    const sample = await rig.sample(goal.id);
    expect(sample.problem).toBeNull();
    const t0 = rig.t0.get(goal.id) as number;
    const operatorKillTs = Date.parse(String(lastOf(await eventsOf(rig.cp, goal.id), "operator.kill")?.ts));
    console.log(`C7-KILL-04c rep ${rep + 1}: t0=${t0} received-202=${receivedAt} (202 is ${receivedAt - t0} ms after t0) operator.kill.ts-t0=${operatorKillTs - t0} ms t1-t0=${sample.value} ms`);
    expect(receivedAt - t0, "t0 is about 2 s earlier than the 202").toBeGreaterThanOrEqual(1_500);
    expect(receivedAt - t0).toBeLessThan(4_000);
    expect(sample.value).toBeLessThanOrEqual(SINGLE_LIMIT);
    // The event time is written inside the transaction: never later than the commit.
    expect(operatorKillTs).toBeLessThanOrEqual(t0);
    await rig.cp.close();
  }
}, 900_000);

// ---------- C7-KILL-05 ----------
interface PausedRun {
  goal: { id: string; taskId: string; pgid: number | null };
  t0: number;
  report: { code: number | null; stdout: string; stderr: string };
  records: RecorderRecord[];
  events: Any[];
  sample: Awaited<ReturnType<ChaosRig["sample"]>>;
}

/** One run of the spawn-race cases: the dispatcher waits at `point`, the kill commits, then the dispatcher is released. */
async function pausedKillRun(rig: ChaosRig, pause: PauseDir, point: string, n: number): Promise<PausedRun> {
  for (const file of readdirSync(pause.path)) rmSync(join(pause.path, file));
  const goal = await startWorkerGoal(rig, key(1000 + n));
  await pause.wait(point, 60_000);
  const kill = await killByHttp(rig, goal.id, key(2000 + n));
  expect(kill.status, kill.raw).toBe(202);
  await until(() => (rig.t0.has(goal.id) ? true : null), "the kill transaction to commit", 10_000, 20);
  pause.release(point);
  const events = await waitForEvents(rig.cp, goal.id, (list) => list.some((e) => e.type === "worker.exited"), "worker.exited", 30_000);
  const report = rig.cli(["kill", goal.id]);
  return { goal, t0: rig.t0.get(goal.id) as number, report, records: await rig.recordsOfGoal(goal.id), events, sample: await rig.sample(goal.id) };
}

const exitReasons = (events: Any[]): string[] => events.filter((e) => e.type === "worker.exited").map((e) => String(e.payload.reason));
const rowFor = (report: { stdout: string }, taskId: string): string => reportRows(report.stdout).find((row) => row.task === taskId)?.state ?? "";

it(scenarioTitle("C7-KILL-05a PRD-S9b kill before the spawn intent never starts a worker"), async () => {
  const home = tmp("kill-05a");
  const pause = new PauseDir(home);
  const rig = await chaosRig(home, { mockWorker: { mode: "patch" }, env: pause.env() });
  for (let run = 0; run < RUNS; run++) {
    const { goal, report, records, events, sample } = await pausedKillRun(rig, pause, PAUSE.dispBeforeBeginSpawn, run);
    expect(execCountOf(records), `run ${run}: the worker never executed`).toBe(0);
    expect(released(records), `run ${run}: nothing was released`).toBe(false);
    expect(events.some((e) => e.type === "worker.started"), `run ${run}`).toBe(false);
    expect(exitReasons(events), `run ${run}`).toContain("cancelled");
    expect(sample.rule, `run ${run}: confirmed by rule (ii)`).toBe("ii");
    expect(sample.value, `run ${run}`).toBe(0);
    expect(report.code, `run ${run}: ${report.stdout}${report.stderr}`).toBe(0);
    expect(rowFor(report, goal.taskId), `run ${run}`).toBe("never_started");
  }
  console.log(`C7-KILL-05a: ${RUNS} runs, every sample 0 (rule ii)`);
}, 1_800_000);

it(scenarioTitle("C7-KILL-05b PRD-S9b kill after the spawn intent but before the last re-check never executes the worker"), async () => {
  const home = tmp("kill-05b");
  const pause = new PauseDir(home);
  const rig = await chaosRig(home, { mockWorker: { mode: "patch" }, env: pause.env() });
  for (let run = 0; run < RUNS; run++) {
    const { goal, report, records, events, sample, t0 } = await pausedKillRun(rig, pause, PAUSE.dispAfterBeginSpawn, run);
    expect(execCountOf(records), `run ${run}: the worker never executed`).toBe(0);
    expect(events.some((e) => e.type === "worker.started"), `run ${run}`).toBe(false);
    expect(exitReasons(events), `run ${run}`).toContain("cancelled");
    const launcherExit = firstExitTime(records);
    expect(launcherExit, `run ${run}: the recorder has the launcher's exit`).not.toBeNull();
    const gone = Number(launcherExit) - t0;
    console.log(`C7-KILL-05b run ${run + 1}: launcher gone ${gone} ms after t0`);
    expect(gone, `run ${run}: the launcher's process group is gone within 3.5 s of t0`).toBeLessThanOrEqual(SINGLE_LIMIT);
    expect(sample.rule, `run ${run}`).toBe("ii");
    expect(report.code, `run ${run}: ${report.stdout}${report.stderr}`).toBe(0);
    expect(rowFor(report, goal.taskId), `run ${run}`).toBe("never_started");
  }
}, 1_800_000);

it(scenarioTitle("C7-KILL-05d PRD-S9b kill between the last re-check and release is stopped within M5"), async () => {
  const home = tmp("kill-05d");
  const pause = new PauseDir(home);
  const rig = await chaosRig(home, { mockWorker: { mode: "patch" }, env: pause.env() });
  const samples: number[] = [];
  let stoppedBeforeRelease = 0;
  let releasedAndKilled = 0;
  for (let run = 0; run < RUNS; run++) {
    const { goal, report, records, events, sample } = await pausedKillRun(rig, pause, PAUSE.dispBetweenRecheckAndRelease, run);
    const exec = execCountOf(records);
    expect(report.code, `run ${run}: ${report.stdout}${report.stderr}`).toBe(0);
    const reasons = exitReasons(events);
    if (exec === 0) {
      // (1) the stop lane ended the launcher before the release.
      stoppedBeforeRelease += 1;
      expect(reasons, `run ${run}`).toEqual(["cancelled"]);
      expect(sample.rule, `run ${run}`).toBe("ii");
      expect(sample.value, `run ${run}`).toBe(0);
      expect(rowFor(report, goal.taskId), `run ${run}`).toBe("never_started");
    } else if (exec === 1) {
      // (2) released: executed exactly once and stopped within the M5 budget.
      releasedAndKilled += 1;
      expect(reasons, `run ${run}`).toEqual(["killed"]);
      expect(sample.rule, `run ${run}`).toBe("i");
      expect(sample.value, `run ${run}`).toBeLessThanOrEqual(SINGLE_LIMIT);
      expect(rowFor(report, goal.taskId), `run ${run}`).toBe("gone (killed)");
      samples.push(sample.value as number);
    } else {
      throw new Error(`run ${run}: a third outcome (exec ${exec} times, reasons ${reasons.join(",")})`);
    }
  }
  const all = [...samples, ...Array<number>(stoppedBeforeRelease).fill(0)];
  console.log(`C7-KILL-05d: ${stoppedBeforeRelease} runs stopped before release (sample 0), ${releasedAndKilled} released and killed; t1-t0 of the released runs (ms): ${samples.join(", ")}`);
  expect(p95(all)).toBeLessThanOrEqual(P95_LIMIT);
  expect(Math.max(...all)).toBeLessThanOrEqual(SINGLE_LIMIT);
}, 1_800_000);

it(scenarioTitle("C7-KILL-05c kill escalates a waiting timeout stop"), async () => {
  for (let rep = 0; rep < 5; rep++) {
    const rig = await chaosRig(tmp(`kill-05c-${rep}`), { mockWorker: { mode: "hang_ignore_term" }, limitsOverride: { worker_timeout_ms: 1000 } });
    const goal = await startWorkerGoal(rig, key(3000 + rep));
    // The wall-clock timeout issues `stop_worker:<t>{reason: timeout, grace_ms: 5000}`; its executor has sent SIGTERM and waits.
    await until(async () => {
      const command = await rig.cp.store.findCommandByIdemKey(`stop_worker:${goal.taskId}`);
      return command && (command.state === "running" || command.state === "done") ? command : null;
    }, "the normal timeout stop", 30_000, 20);
    await sleep(1_000);
    const kill = await killByHttp(rig, goal.id, key(4000 + rep));
    expect(kill.status, kill.raw).toBe(202);
    const sample = await rig.sample(goal.id);
    expect(sample.problem).toBeNull();
    console.log(`C7-KILL-05c rep ${rep + 1}: t1-t0=${sample.value} ms`);
    expect(sample.value, "not about 4 s: the remaining grace shrinks to at most 2 s").toBeLessThanOrEqual(2_700);
    expect((await exitedEvents(rig, goal.id)).at(-1)?.payload.signal).toBe("SIGKILL");
    await rig.cp.close();
  }
}, 900_000);
