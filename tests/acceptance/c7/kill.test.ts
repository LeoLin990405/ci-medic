// C7-KILL-01..03 (specs/kill.md): single-goal kill, global kill and the side-effect report.
// Real HTTP over the test assembly with C4's Scheduler, Dispatcher and fake executors (real
// process groups); the report is read through the CLI. Process liveness is `kill(-pgid, 0)`
// sampled every 50 ms, as the spec prescribes. On a baseline every case fails at the missing
// assembly entry, before any database or process is touched.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  PAUSE,
  REQUEST_ID_RE,
  PauseDir,
  allOf,
  auditRows,
  claimedUnspawned,
  c7CliEnv,
  c7Tokens,
  enqueuesOfKey,
  eventsOf,
  executorPlans,
  finishedClean,
  goalRow,
  goalView,
  groupAlive,
  http,
  inClassify,
  killsOf,
  reviewing,
  runCli,
  runningWorker,
  scenarioTitle,
  spawnCli,
  startControlPlane,
  stoppedWithLiveStubborn,
  storeError,
  submit,
  aSubmitBody,
  throws,
  timeUntilGroupGone,
  unknownGoalId,
  until,
  useTmpDirs,
  waitForEvents,
  errorOf,
  type ControlPlane,
  type ControlPlaneOptions,
  type HttpResult,
} from "../../helpers/c7/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const tmp = useTmpDirs();
const t = c7Tokens();
const KILL_ID = /^kill-[0-9a-f]{32}$/;
const OTHER_HOST = "c7-other-host";

async function killPlane(home: string, opts: Partial<ControlPlaneOptions> = {}) {
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const plans = executorPlans();
  const { loops, ...rest } = opts;
  const cp = await startControlPlane({ dataDir, tokens: t, loops: { dispatcher: true, scheduler: false, ...(loops ?? {}) }, ...plans, ...rest });
  return { cp, plans, dataDir };
}

const killGoal = (cp: ControlPlane, id: string, key: string | null, token: string = t.operator): Promise<HttpResult> =>
  http(cp.baseUrl, { method: "POST", path: `/v1/goals/${id}/kill`, token, idemKey: key });

const killAll = (cp: ControlPlane, key: string): Promise<HttpResult> => http(cp.baseUrl, { method: "POST", path: "/v1/kill", token: t.admin, idemKey: key });

/** Another host takes the Goal's lease as soon as the scheduler releases it (GIVEN of C7-KILL-01a). */
const heldByAnotherHost = (cp: ControlPlane, id: string): Promise<{ epoch: number }> =>
  until(async () => {
    const lease = await cp.store.acquireLease(id, OTHER_HOST, 60_000);
    return lease && lease.epoch !== undefined ? { epoch: Number(lease.epoch) } : null;
  }, "the other host's lease", 30_000, 100);

const commandOf = async (cp: ControlPlane, key: string): Promise<Any | null> => (await cp.store.findCommandByIdemKey(key)) ?? null;

const cliEnv = (cp: ControlPlane, home: string): Record<string, string> =>
  c7CliEnv(home, { CIMEDIC_API_URL: cp.baseUrl, CIMEDIC_TOKEN_OPERATOR: t.operator, CIMEDIC_TOKEN_ADMIN: t.admin });

const lastLine = (text: string): string => {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  return lines[lines.length - 1] ?? "";
};

const diagnosticTags = new Set(["executor.error", "host.tick", "scheduler.tick", "dispatcher.tick"]);
const diagnosticCodes = new Set(["ENOENT", "EACCES", "ETIMEDOUT", "NotImplemented", "REPO_LAYOUT_INVALID", "StoreUnavailable", "InvalidEvent"]);
async function safeHostDiagnostic(cp: ControlPlane, ...goalIds: string[]): Promise<string> {
  const eventSummary = await Promise.all(goalIds.map(async (goalId, index) => ({
    member: index + 1,
    events: (await eventsOf(cp, goalId)).map((event) => {
      const lastError = typeof event.payload.last_error === "string" ? event.payload.last_error : "";
      const errorCategory = ["REPO_LAYOUT_INVALID", "ENOENT", "EACCES", "sandbox unavailable", "failed to resolve mock mode"]
        .find((category) => lastError.includes(category));
      return {
        type: event.type,
        ...(event.type === "outbox.dead" && typeof event.payload.error_code === "string" && /^[a-z_]{1,48}$/.test(event.payload.error_code)
          ? { error_code: event.payload.error_code }
          : {}),
        ...(event.type === "outbox.dead" && errorCategory ? { error_category: errorCategory } : {}),
        ...(event.type === "worker.exited" && ["cancelled", "crashed", "killed", "timeout", "exited"].includes(String(event.payload.reason))
          ? { reason: event.payload.reason }
          : {}),
      };
    }),
  })));
  const logs = (await cp.logs()).flatMap((line) => {
    const msg = line.msg;
    const detail = typeof line.detail === "string" ? line.detail : "";
    const category = [...diagnosticCodes].find((code) => detail.includes(code));
    return typeof msg === "string" && diagnosticTags.has(msg) ? [{ msg, ...(category ? { category } : {}) }] : [];
  });
  return JSON.stringify({ ticks: cp.hostTicks(), members: eventSummary, logs });
}

// ---------- C7-KILL-01a ----------
const KILL01A = "C7-KILL-01a kill enqueues kill stops for every unfinished worker";

/** The assertions every row of C7-KILL-01a shares (202 shape, the operator.kill event, the audit row, the lease). */
async function expectAccepted(cp: ControlPlane, id: string, res: HttpResult, lease: { epoch: number }): Promise<Any[]> {
  expect(res.status, res.raw).toBe(202);
  expect(res.body.accepted).toBe(true);
  expect(res.body.kill_id).toMatch(KILL_ID);
  expect(res.body.kill_id).not.toBe(res.body.request_id);
  expect(res.body.request_id).toMatch(REQUEST_ID_RE);
  expect(res.headers["x-request-id"], "the kill_id is not the request_id: the body's request_id is the response's").toBe(res.body.request_id);
  const events = await eventsOf(cp, id);
  const kills = killsOf(events);
  expect(kills).toHaveLength(1);
  expect(kills[0]?.payload.kill_id).toBe(res.body.kill_id);
  const admin = await cp.admin();
  const audit = (await auditRows(admin)).filter((r) => r.action === "goal_kill");
  await admin.close();
  expect(audit, "one operator_audit row goal_kill").toHaveLength(1);
  expect(audit[0]?.request_id).toBe(res.body.request_id);
  // No start_worker is enqueued for this Goal after the kill.
  const after = events.slice(events.findIndex((e) => e.type === "operator.kill") + 1);
  expect(after.filter((e) => e.type === "outbox.enqueued" && e.payload.kind === "start_worker")).toHaveLength(0);
  // The lease is unchanged: its holder still renews it.
  expect(await cp.store.renewLease(id, OTHER_HOST, lease.epoch, 60_000)).toBe(true);
  return events;
}

const killStopOf = async (cp: ControlPlane, events: Any[], taskId: string): Promise<void> => {
  const enqueued = enqueuesOfKey(events, `stop_worker:${taskId}:kill`);
  expect(enqueued, "one stop_worker:<t>:kill is enqueued").toHaveLength(1);
  const index = events.indexOf(killsOf(events)[0]);
  expect(events[index + 1]?.payload.idem_key, "its outbox.enqueued follows operator.kill directly").toBe(`stop_worker:${taskId}:kill`);
  const indexed = await commandOf(cp, `stop_worker:${taskId}:kill`);
  const command = indexed && typeof indexed.id === "string" ? await cp.store.getCommand(indexed.id) : null;
  expect(command?.payload).toMatchObject({ reason: "kill", grace_ms: 2000 });
};

it("C7-KILL real C6 mock Worker process is stopped through the live API", async () => {
  const home = tmp("kill-real-mock-worker");
  const { cp } = await killPlane(home, {
    realMockWorker: true,
    loops: { scheduler: true, dispatcher: true },
  });
  const created = await submit(cp, t, aSubmitBody("shop", "worker-hang"), "kill-real-worker");
  expect(created.status, created.raw).toBe(201);
  const id = String(created.body.id);
  let startedEvents: Any[];
  try {
    startedEvents = await waitForEvents(
      cp,
      id,
      (events) => events.some((event) => event.type === "worker.started"),
      "real mock Worker process started",
      30_000,
    );
  } catch {
    throw new Error(`real mock Worker startup timed out: ${await safeHostDiagnostic(cp, id)}`);
  }
  const started = startedEvents.find((event) => event.type === "worker.started");
  const pgid = Number(started?.payload.handle?.pgid);
  expect(Number.isInteger(pgid) && pgid > 1, "C6 persisted the supervised process group").toBe(true);
  expect(groupAlive(pgid), "the real mock Worker process group is alive before kill").toBe(true);

  const killed = await killGoal(cp, id, "kill-real-worker");
  expect(killed.status, killed.raw).toBe(202);
  const events = await waitForEvents(
    cp,
    id,
    (current) => current.some((event) => event.type === "worker.exited" && event.payload.reason === "killed"),
    "real mock Worker exit after kill",
    30_000,
  );
  expect(allOf(events, "worker.exited").filter((event) => event.payload.reason === "killed")).toHaveLength(1);
  expect(groupAlive(pgid), "the supervised process group is gone").toBe(false);
}, 120_000);

for (const row of ["running", "claimed", "terminal-live", "terminal-clean", "normal-stop-pending", "dedupe"] as const) {
  it(scenarioTitle(KILL01A, row), async () => {
    const home = tmp(`kill-01a-${row}`);
    const pause = new PauseDir(home);
    const needsTimeout = row === "terminal-live" || row === "normal-stop-pending";
    const { cp, plans } = await killPlane(home, {
      limitsOverride: needsTimeout ? { worker_timeout_ms: 1000 } : undefined,
      env: row === "claimed" ? pause.env(PAUSE.dispAfterClaim) : undefined,
    });

    let id = "";
    let taskId = "";
    let pgid: number | null = null;
    if (row === "running" || row === "dedupe") {
      const g = await runningWorker(cp, t, plans, { mode: "cooperative" });
      ({ id, taskId, pgid } = g);
    } else if (row === "claimed") {
      const g = await claimedUnspawned(cp, t, plans, pause);
      ({ id, taskId } = g);
    } else if (row === "terminal-live") {
      const g = await stoppedWithLiveStubborn(cp, t, plans);
      ({ id, taskId, pgid } = g);
    } else if (row === "terminal-clean") {
      const g = await finishedClean(cp, t, plans);
      id = g.id;
    } else if (row === "normal-stop-pending") {
      const created = await submit(cp, t, aSubmitBody(), "kill-01a-normal-stop");
      expect(created.status).toBe(201);
      id = String(created.body.id);
      plans.forGoal(id, { worker: { mode: "stubborn" }, stop: { result: "fail_once" } });
      await cp.startScheduler();
      // The first (normal) stop fails once and waits in backoff.
      const pending = await until(async () => {
        const events = await eventsOf(cp, id);
        const started = events.filter((e) => e.type === "worker.started").at(-1);
        const task = started?.payload.task_id;
        const command = task ? await commandOf(cp, `stop_worker:${task}`) : null;
        return command && command.state === "pending" && Number(command.attempts) >= 1 ? { task: String(task), pgid: started?.payload.handle?.pgid ?? null } : null;
      }, "a normal stop waiting in backoff", 120_000, 100);
      taskId = pending.task;
      pgid = pending.pgid;
      await cp.stopScheduler();
    }

    // The claimed row must release the scheduler lease before another host can hold it.
    if (row === "claimed") await cp.stopScheduler();
    const lease = await heldByAnotherHost(cp, id);
    const res = await killGoal(cp, id, "kill-0001");
    let events = await expectAccepted(cp, id, res, lease);

    if (row === "running" || row === "claimed" || row === "terminal-live" || row === "normal-stop-pending") {
      await killStopOf(cp, events, taskId);
    }
    if (row === "terminal-clean") {
      const index = events.findIndex((e) => e.type === "operator.kill");
      expect(events.slice(index + 1).filter((e) => e.type === "outbox.enqueued" && e.payload.kind === "stop_worker"), "no new stop_worker").toHaveLength(0);
      const view = await goalView(cp, t, id);
      expect(view.state).toBe("finished");
      expect(view.outcome).toBe("fixed");
      expect(view.kill_requested, "kill_requested became true").toBe(true);
    }
    if (row === "terminal-live") {
      expect(pgid).not.toBeNull();
      const ms = await timeUntilGroupGone(pgid as number, 3_500);
      expect(ms, "the process group is gone within 3.5 s of the kill").not.toBeNull();
      events = await eventsOf(cp, id);
      expect(allOf(events, "worker.exited").filter((e) => e.payload.reason === "killed")).toHaveLength(1);
      const admin = await cp.admin();
      const row_ = await goalRow(admin, id);
      await admin.close();
      expect(row_?.state).toBe("stopped");
      expect(row_?.stop_reason, "the terminal fields are unchanged").toBe("worker_timeout");
    }
    if (row === "normal-stop-pending") {
      expect(await commandOf(cp, `stop_worker:${taskId}`), "the normal stop key still exists").not.toBeNull();
      expect(await commandOf(cp, `stop_worker:${taskId}:kill`), "the kill stop key coexists with it").not.toBeNull();
    }
    if (row === "dedupe") {
      // The scheduler now processes operator.kill; the unified exit produces the same kill stop key.
      await cp.store.releaseLease(id, OTHER_HOST, lease.epoch);
      await waitForEvents(cp, id, (list) => list.some((e) => e.type === "goal.stopped" && e.payload.reason === "kill_switch"), "goal.stopped(kill_switch)", 60_000);
      events = await eventsOf(cp, id);
      expect(enqueuesOfKey(events, `stop_worker:${taskId}:kill`), "still exactly one kill stop").toHaveLength(1);
      expect(groupAlive(pgid as number), "the worker is gone").toBe(false);
    }
    if (row === "claimed") pause.release(PAUSE.dispAfterClaim);
  }, 240_000);
}

// ---------- C7-KILL-01b ----------
const KILL01B = "C7-KILL-01b retries, conflicts and unknown goals";

for (const row of ["same-key", "other-target", "other-role", "no-key", "unknown"] as const) {
  it(scenarioTitle(KILL01B, row), async () => {
    const home = tmp(`kill-01b-${row}`);
    const { cp, plans } = await killPlane(home);
    const g = await runningWorker(cp, t, plans, { mode: "cooperative" });
    const first = await killGoal(cp, g.id, "kill-0001");
    expect(first.status, first.raw).toBe(202);

    if (row === "same-key") {
      const again = await killGoal(cp, g.id, "kill-0001");
      expect(again.status, again.raw).toBe(202);
      expect(again.body.kill_id).toBe(first.body.kill_id);
      expect(again.body.request_id).not.toBe(first.body.request_id);
      expect(killsOf(await eventsOf(cp, g.id))).toHaveLength(1);
      const admin = await cp.admin();
      const audit = (await auditRows(admin)).filter((r) => r.action === "goal_kill");
      await admin.close();
      expect(audit).toHaveLength(1);
    } else if (row === "other-target") {
      const h = await inClassify(cp, t);
      const conflict = await killGoal(cp, h, "kill-0001");
      expect(conflict.status, conflict.raw).toBe(409);
      expect(errorOf(conflict).code).toBe("idempotency_conflict");
      expect(killsOf(await eventsOf(cp, h)), "h is not affected").toHaveLength(0);
    } else if (row === "other-role") {
      const conflict = await killGoal(cp, g.id, "kill-0001", t.admin);
      expect(conflict.status, conflict.raw).toBe(409);
      expect(errorOf(conflict).code).toBe("idempotency_conflict");
      expect(killsOf(await eventsOf(cp, g.id))).toHaveLength(1);
    } else if (row === "no-key") {
      const res = await killGoal(cp, g.id, null);
      expect(res.status, res.raw).toBe(400);
    } else {
      const res = await killGoal(cp, unknownGoalId("Q"), "kill-0002");
      expect(res.status, res.raw).toBe(404);
      expect(await eventsOf(cp, unknownGoalId("Q")), "no events").toHaveLength(0);
      const admin = await cp.admin();
      const audit = (await auditRows(admin)).filter((r) => r.action === "goal_kill_not_found");
      await admin.close();
      expect(audit).toHaveLength(1);
      expect(audit[0]?.request_id).toBe(res.headers["x-request-id"]);
    }
  }, 180_000);
}

// ---------- C7-KILL-02a ----------
it(scenarioTitle("C7-KILL-02a global kill reaches every goal with live work"), async () => {
  const home = tmp("kill-02a");
  const { cp, plans } = await killPlane(home, { loops: { scheduler: true, dispatcher: true }, limitsOverride: { worker_timeout_ms: 1000 } });
  const g1 = await runningWorker(cp, t, plans, { mode: "cooperative" });
  await cp.stopScheduler();
  const g2 = await runningWorker(cp, t, plans, { mode: "cooperative" });
  await cp.stopScheduler();
  const g4 = await finishedClean(cp, t, plans);
  await cp.stopScheduler();
  const g5 = await stoppedWithLiveStubborn(cp, t, plans);
  await cp.stopScheduler();
  const g3 = await inClassify(cp, t);

  const res = await killAll(cp, "gk-00001");
  expect(res.status, res.raw).toBe(202);
  const members = [g1.id, g2.id, g3.id, g5.id];
  expect([...(res.body.goal_ids as string[])].sort(), "the three in-progress goals and the stopped one with a live process").toEqual([...members].sort());
  expect(res.body.goal_ids).not.toContain(g4.id);
  for (const id of members) {
    const kills = killsOf(await eventsOf(cp, id));
    expect(kills).toHaveLength(1);
    expect(kills[0]?.payload).toMatchObject({ scope: "global", kill_id: res.body.kill_id });
  }
  expect(killsOf(await eventsOf(cp, g4.id)), "the finished, cleaned-up goal is not a member").toHaveLength(0);
  const killStops = (await Promise.all(members.map((id) => eventsOf(cp, id)))).flatMap((events) => events.filter((e) => e.type === "outbox.enqueued" && /^stop_worker:.*:kill$/.test(e.payload.idem_key)));
  expect(killStops).toHaveLength(3);
  for (const pgid of [g1.pgid, g2.pgid, g5.pgid]) expect(await timeUntilGroupGone(pgid as number, 5_000), "every process group is gone within 5 s").not.toBeNull();
  const admin = await cp.admin();
  const audit = (await auditRows(admin)).filter((r) => r.action === "kill_global");
  await admin.close();
  expect(audit).toHaveLength(1);
}, 300_000);

// ---------- C7-KILL-02b ----------
const KILL02B = "C7-KILL-02b partial failure resumes with or without the client";

for (const row of ["client-retry", "no-client", "before-registration", "concurrent", "no-spawn-after-registration", "conflict"] as const) {
  it(scenarioTitle(KILL02B, row), async () => {
    const home = tmp(`kill-02b-${row}`);
    const pause = new PauseDir(home);
    const partial = row === "client-retry" || row === "no-client" || row === "concurrent";
    // The store hook fails while the second member is processed (after its commit).
    let failAt: number | null = null;
    let processed = 0;
    const hooks = partial
      ? {
          afterKillMemberCommit: async () => {
            processed += 1;
            if (failAt === processed) {
              failAt = null;
              throw await storeError("StoreUnavailable");
            }
          },
        }
      : undefined;
    const { cp, plans } = await killPlane(home, {
      // Keep membership in classify until the kill request exercises recovery. The no-client
      // row starts the scheduler explicitly after its partial response below.
      loops: { scheduler: row === "no-spawn-after-registration", dispatcher: true },
      storeHooks: hooks,
      realMockWorker: row === "no-spawn-after-registration",
      env: row === "no-spawn-after-registration" ? pause.env(PAUSE.dispBeforeBeginSpawn) : undefined,
    });
    const key = "gk-00002";
    const members: string[] = [];

    if (row === "conflict") {
      members.push(await inClassify(cp, t));
      expect((await killAll(cp, key)).status).toBe(202);
      const res = await killGoal(cp, members[0] as string, key, t.operator);
      expect(res.status, res.raw).toBe(409);
      expect(errorOf(res).code).toBe("idempotency_conflict");
      return;
    }

    if (row === "no-spawn-after-registration") {
      const created = await submit(cp, t, aSubmitBody("shop", "worker-hang"), "kill-02b-spawn");
      expect(created.status).toBe(201);
      const g2 = String(created.body.id);
      plans.forGoal(g2, { worker: { mode: "cooperative" } });
      // The dispatcher holds a real C6 start_worker claim at C4's pause point before beginSpawn.
      try {
        await pause.wait(PAUSE.dispBeforeBeginSpawn, 15_000);
      } catch {
        throw new Error(`dispatcher did not reach pre-spawn pause: ${await safeHostDiagnostic(cp, g2)}`);
      }
      members.push(g2);
      const res = await killAll(cp, key);
      expect(res.status, res.raw).toBe(202);
      pause.release(PAUSE.dispBeforeBeginSpawn);
      const allEvents = await waitForEvents(cp, g2, (events) => events.some((event) => event.type === "worker.exited"), "cancelled command after the pre-spawn kill", 60_000);
      expect(allEvents.filter((event) => event.type === "worker.started"), "no worker process started").toHaveLength(0);
      expect(allEvents.filter((event) => event.type === "worker.exited").map((event) => event.payload.reason)).toEqual(["cancelled"]);
      return;
    }

    for (let i = 0; i < 3; i++) members.push(await inClassify(cp, t));
    let first: HttpResult;
    if (row === "before-registration") {
      cp.counter.setFault("requestKill", throws("StoreUnavailable"));
      first = await killAll(cp, key);
      expect(first.status, first.raw).toBe(503);
      expect(errorOf(first).kill_id, "no kill_id before registration").toBeUndefined();
      for (const id of members) expect(killsOf(await eventsOf(cp, id))).toHaveLength(0);
      const admin = await cp.admin();
      const audit = await auditRows(admin);
      await admin.close();
      expect(audit.map((r) => r.action).sort()).toEqual(["goal_submit", "goal_submit", "goal_submit"]);
      expect(audit.filter((r) => r.action.startsWith("kill_") || r.action === "goal_kill")).toHaveLength(0);
      cp.counter.clearFaults();
      const retry = await killAll(cp, key);
      expect(retry.status, retry.raw).toBe(202);
    } else {
      failAt = 2;
      first = await killAll(cp, key);
      expect(first.status, first.raw).toBe(503);
      expect(errorOf(first).kill_id).toMatch(KILL_ID);
      if (row === "client-retry") {
        const registered = [...members];
        const retry = await killAll(cp, key);
        expect(retry.status, retry.raw).toBe(202);
        expect(retry.body.kill_id).toBe(errorOf(first).kill_id);
        expect([...(retry.body.goal_ids as string[])].sort()).toEqual(registered.sort());
      } else if (row === "no-client") {
        await cp.startScheduler();
        const started = Date.now();
        for (const id of members) {
          await waitForEvents(cp, id, (list) => list.some((e) => e.type === "operator.kill"), `operator.kill of ${id} without a client`, 2_000);
        }
        expect(Date.now() - started, "resumeKill completes the set within 2 s").toBeLessThanOrEqual(2_000);
      } else {
        const [a, b] = await Promise.all([killAll(cp, key), killAll(cp, key)]);
        expect(a.status, a.raw).toBe(202);
        expect(b.status, b.raw).toBe(202);
        expect(a.body.kill_id).toBe(errorOf(first).kill_id);
        expect(b.body.kill_id).toBe(a.body.kill_id);
      }
    }
    // Every member ends with exactly one operator.kill; a goal created meanwhile is untouched.
    for (const id of members) {
      const events = await waitForEvents(cp, id, (list) => list.some((e) => e.type === "operator.kill"), `operator.kill of ${id}`, 10_000);
      expect(killsOf(events)).toHaveLength(1);
    }
    const late = await inClassify(cp, t);
    expect(killsOf(await eventsOf(cp, late))).toHaveLength(0);
    expect((await goalRow(await cp.admin(), late))?.kill_requested ?? false).toBe(false);
  }, 240_000);
}

// ---------- C7-KILL-03a ----------
const KILL03A = "C7-KILL-03a report states follow the event stream";

interface ReportRow {
  task: string;
  kind: string;
  workspace: string;
  process: string;
  state: string;
}

/** Rows of the `task | kind | workspace | process | state` table the kill report prints. */
function reportRows(text: string): ReportRow[] {
  const lines = text.split("\n");
  const header = lines.findIndex((l) => /task\s*\|\s*kind\s*\|\s*workspace\s*\|\s*process\s*\|\s*state/.test(l));
  if (header < 0) throw new Error(`the kill report prints no table header:\n${text}`);
  return lines
    .slice(header + 1)
    .filter((l) => l.includes("|"))
    .map((l) => {
      const rawCells = l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
      const cells = rawCells.map((c) => c.trim());
      return { task: cells[0] ?? "", kind: cells[1] ?? "", workspace: cells[2] ?? "", process: cells[3] ?? "", state: cells[4] ?? "" };
    })
    .filter((r) => r.task !== "");
}

const runKill = (cp: ControlPlane, home: string, id: string): { code: number | null; stdout: string; stderr: string } => {
  const r = runCli(["kill", id], cliEnv(cp, home), { timeoutMs: 120_000 });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
};

for (const row of ["running", "claimed", "reviewing", "no-workers", "finished-kept", "intent-crashed", "late-exit"] as const) {
  it(scenarioTitle(KILL03A, row), async () => {
    const home = tmp(`kill-03a-${row}`);
    const pause = new PauseDir(home);
    const { cp, plans } = await killPlane(home, {
      loops: { scheduler: true },
      env: row === "claimed" ? pause.env(PAUSE.dispAfterClaim) : row === "intent-crashed" ? { CIMEDIC_TEST_TIME_SCALE: "0.01" } : undefined,
    });
    let id = "";
    let taskId = "";
    let output = "";
    let code: number | null = null;

    if (row === "running" || row === "late-exit") {
      const g = await runningWorker(cp, t, plans, { mode: row === "late-exit" ? "stubborn" : "cooperative" });
      ({ id, taskId } = g);
      if (row === "late-exit") plans.forGoal(id, { stop: { result: "dead_once" } });
      const r = runKill(cp, home, id);
      ({ code, stdout: output } = r);
    } else if (row === "claimed") {
      const created = await submit(cp, t, aSubmitBody(), "kill-03a-claimed");
      expect(created.status).toBe(201);
      id = String(created.body.id);
      plans.forGoal(id, {});
      await cp.startScheduler();
      await pause.wait(PAUSE.dispAfterClaim, 60_000);
      taskId = String((await eventsOf(cp, id)).find((e) => e.type === "task.created")?.payload.task_id);
      const cli = spawnCli(["kill", id], cliEnv(cp, home));
      await waitForEvents(cp, id, (list) => list.some((e) => e.type === "operator.kill"), "operator.kill", 60_000);
      pause.release(PAUSE.dispAfterClaim);
      const exit = await cli.exited;
      code = exit.code;
      output = cli.stdout();
    } else if (row === "reviewing") {
      const g = await reviewing(cp, t, plans);
      id = g.id;
      taskId = g.reviewTaskId;
      ({ code, stdout: output } = runKill(cp, home, id));
      const events = await eventsOf(cp, id);
      const rejected = allOf(events, "review.rejected").at(-1);
      expect(rejected?.payload.outcome).toBe("cancelled");
    } else if (row === "no-workers") {
      id = await inClassify(cp, t);
      ({ code, stdout: output } = runKill(cp, home, id));
      expect(output).toContain("no worker side effects recorded");
      expect(lastLine(output)).toBe(`goal ${id} stopped(kill_switch)`);
    } else if (row === "finished-kept") {
      const g = await finishedClean(cp, t, plans);
      id = g.id;
      ({ code, stdout: output } = runKill(cp, home, id));
      const rows = reportRows(output);
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect(r.state).toBe("gone (exited)");
      expect(lastLine(output)).toBe(`goal ${id} finished(fixed)`);
    } else {
      // intent-crashed: the executor persisted its spawn intent and abandoned the claim until the command was dead.
      const created = await submit(cp, t, aSubmitBody(), "kill-03a-intent");
      expect(created.status).toBe(201);
      id = String(created.body.id);
      plans.forGoal(id, { worker: { mode: "abandon_after_intent" } });
      await cp.startScheduler();
      const events = await waitForEvents(
        cp,
        id,
        (list) => list.some((e) => e.type === "worker.exited" && e.payload.reason === "crashed"),
        "worker.exited(crashed)",
        180_000,
      );
      taskId = String(events.find((e) => e.type === "task.created")?.payload.task_id);
      const command = await commandOf(cp, `start_worker:${taskId}`);
      expect(command?.state, "start_worker is dead").toBe("dead");
      expect(command?.error_code).toBe("claims_exhausted");
      expect(allOf(events, "worker.started"), "no worker ever started").toHaveLength(0);
      ({ code, stdout: output } = runKill(cp, home, id));
    }

    expect(code, output).toBe(0);
    const rows = reportRows(output);
    const mine = rows.filter((r) => r.task === taskId);
    const expected: Record<string, { state: string; workspace?: string; process?: string }> = {
      running: { state: "gone (killed)", workspace: "retained" },
      claimed: { state: "never_started" },
      reviewing: { state: "gone (cancelled)", workspace: "-" },
      "finished-kept": { state: "gone (exited)" },
      "intent-crashed": { state: "gone (crashed)", process: "-" },
    };
    if (row in expected) {
      expect(mine.length, `a row for task ${taskId}:\n${output}`).toBeGreaterThan(0);
      const finalMine = mine.at(-1);
      expect(finalMine?.state).toBe(expected[row]?.state);
      if (expected[row]?.workspace) expect(finalMine?.workspace).toBe(expected[row]?.workspace);
      if (expected[row]?.process) expect(finalMine?.process).toBe(expected[row]?.process);
    }
    if (row === "running" || row === "late-exit") expect(lastLine(output)).toBe(`goal ${id} stopped(kill_switch)`);
    if (row === "late-exit") {
      expect(output).toContain("stop_failed");
      expect(output.indexOf("stop_failed")).toBeLessThan(output.lastIndexOf("gone (killed)"));
    }
  }, 420_000);
}

// ---------- C7-KILL-03b ----------
const KILL03B = "C7-KILL-03b unconfirmed cleanup is reported, kept and resumable";

const pendingDir = (cp: ControlPlane): string => join(cp.dataDir, "cli", "pending-kill");

for (const row of ["offline", "stop-dead", "resume"] as const) {
  it(scenarioTitle(KILL03B, row), async () => {
    const home = tmp(`kill-03b-${row}`);
    const { cp, plans } = await killPlane(home, { loops: { scheduler: true } });
    const created = await submit(cp, t, aSubmitBody(), `kill-03b-${row}`);
    expect(created.status).toBe(201);
    const id = String(created.body.id);
    plans.forGoal(id, { worker: { mode: row === "stop-dead" ? "cooperative" : "stubborn" }, ...(row === "stop-dead" ? { stop: { result: "permanent_error" as const } } : {}) });
    await cp.startScheduler();
    await waitForEvents(cp, id, (list) => list.some((e) => e.type === "worker.started"), "worker.started", 60_000);
    if (row !== "stop-dead") {
      // Only the API process remains: no scheduler, no dispatcher.
      await cp.stopScheduler();
      await cp.stopDispatcher();
    }
    const started = Date.now();
    const first = runKill(cp, home, id);
    const firstKillId = killsOf(await eventsOf(cp, id))[0]?.payload.kill_id;
    expect(first.code, first.stdout + first.stderr).toBe(11);
    expect(first.stdout).toContain(row === "stop-dead" ? "stop_failed" : "unknown");
    if (row === "offline" || row === "resume") {
      expect(Date.now() - started, "about 15 s before giving up").toBeGreaterThanOrEqual(14_000);
      expect(existsSync(pendingDir(cp)) && readdirSync(pendingDir(cp)).length, "the pending key is kept").toBeGreaterThan(0);
    }
    if (row === "resume") {
      await cp.startScheduler();
      await cp.startDispatcher();
      const second = runCli(["kill", "--resume"], cliEnv(cp, home), { timeoutMs: 120_000 });
      expect(second.code, second.stdout + second.stderr).toBe(0);
      expect(second.stdout).toContain("gone (killed)");
      expect(readdirSync(pendingDir(cp))).toHaveLength(0);
      const kills = killsOf(await eventsOf(cp, id));
      expect(kills, "the same key was resent: one operator.kill with the same kill_id").toHaveLength(1);
      expect(kills[0]?.payload.kill_id).toBe(firstKillId);
    }
  }, 300_000);
}
