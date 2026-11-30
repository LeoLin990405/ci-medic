// C7-API-08, 09, 11 (specs/http-api.md): event pages, following a Goal with the drain rule,
// failure mapping, and writes that survive disconnects and shutdown.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  PAUSE,
  PauseDir,
  allOf,
  aSubmitBody,
  auditRows,
  c7HostEnv,
  c7Tokens,
  createTestDatabase,
  delays,
  errorOf,
  eventsOf,
  executorPlans,
  goalRow,
  goalView,
  goalWithEventCount,
  hangs,
  http,
  idemKey,
  monitorLines,
  placeholderDatabase,
  requireAssembly,
  scenarioTitle,
  spawnCli,
  startControlPlane,
  startHostProcess,
  submit,
  throws,
  throwsValue,
  useTmpDirs,
  waitForEvents,
  waitNothingListening,
  createStore,
  type Child,
  type ControlPlane,
  type ControlPlaneOptions,
  type HttpResult,
} from "../../helpers/c7/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const tmp = useTmpDirs();
const t = c7Tokens();
const SOME_GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

async function plane(home: string, opts: Partial<ControlPlaneOptions> = {}): Promise<ControlPlane> {
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  return startControlPlane({ dataDir, tokens: t, ...opts });
}

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- C7-API-08a ----------
const API08A = "C7-API-08a pages cover the stream exactly once";

/** Reads every page with `limit`, following `next_after`; returns the page shapes and all sequence numbers. */
async function pages(cp: ControlPlane, goalId: string, limit = 100): Promise<{ pages: Array<{ count: number; next: number | null }>; seqs: number[] }> {
  const out: Array<{ count: number; next: number | null }> = [];
  const seqs: number[] = [];
  let after = 0;
  for (let i = 0; i < 50; i++) {
    const res = await http(cp.baseUrl, { path: `/v1/goals/${goalId}/events?after=${after}&limit=${limit}`, token: t.viewer });
    expect(res.status, res.raw).toBe(200);
    expect(Array.isArray(res.body.events)).toBe(true);
    out.push({ count: res.body.events.length, next: res.body.next_after });
    seqs.push(...(res.body.events as Any[]).map((e) => Number(e.goal_seq)));
    if (res.body.next_after === null) return { pages: out, seqs };
    after = Number(res.body.next_after);
  }
  throw new Error("paging did not terminate");
}

it(scenarioTitle(API08A, "pages"), async () => {
  const plans = executorPlans();
  const cp = await plane(tmp("api-08a-pages"), { loops: { dispatcher: true }, ...plans });
  const goal = await goalWithEventCount(cp, t, plans, 250);
  const { pages: out, seqs } = await pages(cp, goal.id);
  expect(out.map((p) => p.count)).toEqual([100, 100, 50]);
  expect(out.map((p) => p.next)).toEqual([100, 200, null]);
  expect(seqs).toEqual(range(250));
}, 900_000);

it(scenarioTitle(API08A, "full-last"), async () => {
  const plans = executorPlans();
  const cp = await plane(tmp("api-08a-full-last"), { loops: { dispatcher: true }, ...plans });
  const goal = await goalWithEventCount(cp, t, plans, 200);
  const { pages: out, seqs } = await pages(cp, goal.id);
  expect(out.map((p) => p.count)).toEqual([100, 100, 0]);
  expect(out.map((p) => p.next)).toEqual([100, 200, null]);
  expect(seqs).toEqual(range(200));
}, 900_000);

it(scenarioTitle(API08A, "bad-params"), async () => {
  const cp = await plane(tmp("api-08a-bad-params"));
  for (const query of ["limit=0", "limit=501", "after=-1", "after=abc"]) {
    const res = await http(cp.baseUrl, { path: `/v1/goals/${SOME_GOAL}/events?${query}`, token: t.viewer, noContractCheck: true });
    expect(res.status, `${query}: ${res.raw}`).toBe(400);
    expect(errorOf(res).code).toBe("bad_input");
  }
}, 90_000);

it(scenarioTitle(API08A, "ids"), async () => {
  const cp = await plane(tmp("api-08a-ids"));
  const missing = await http(cp.baseUrl, { path: `/v1/goals/${SOME_GOAL}/events`, token: t.viewer });
  expect(missing.status, "a well-formed id that does not exist").toBe(404);
  expect(errorOf(missing).code).toBe("not_found");
  const malformed = await http(cp.baseUrl, { path: "/v1/goals/g_x/events", token: t.viewer, noContractCheck: true });
  expect(malformed.status).toBe(400);
}, 90_000);

// ---------- C7-API-09a ----------
const API09A = "C7-API-09a following is complete and ends by the drain rule";

/** A control plane whose dispatcher runs and whose scheduler is started by the case. */
async function followPlane(home: string) {
  const plans = executorPlans();
  const cp = await plane(home, { loops: { dispatcher: true }, ...plans });
  return { cp, plans };
}

const cliEnvFor = (cp: ControlPlane, home: string): Record<string, string> => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LANG: "en_US.UTF-8",
  HOME: home,
  CIMEDIC_API_URL: cp.baseUrl,
  CIMEDIC_DATA_DIR: join(home, "cli-data"),
  CIMEDIC_TOKEN_VIEWER: t.viewer,
});

function startMonitor(cp: ControlPlane, home: string, goalId: string): Child {
  return spawnCli(["monitor", goalId], cliEnvFor(cp, home));
}

/** Waits until the child's stdout contains `needle`, then kills its process group. */
async function killWhenPrinted(child: Child, needle: string, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!child.stdout().includes(needle)) {
    if (Date.now() > end) throw new Error(`monitor never printed ${needle}`);
    await sleep(50);
  }
  child.killGroup("SIGKILL");
  await child.exited;
}

/** The monitor printed every sequence number exactly once, in order, up to `lastSeq`. */
function expectComplete(stdout: string, lastSeq: number): void {
  const lines = monitorLines(stdout);
  for (const line of lines) expect(line.seq, `every monitor line carries an event sequence number: ${line.text}`).not.toBeNull();
  expect(lines.map((l) => l.seq)).toEqual(range(lastSeq));
}

it(scenarioTitle(API09A, "live"), async () => {
  const home = tmp("api-09a-live");
  const { cp, plans } = await followPlane(home);
  const created = await submit(cp, t, aSubmitBody(), idemKey(91));
  expect(created.status).toBe(201);
  const goalId = String(created.body.id);
  plans.forGoal(goalId, {});
  const monitor = startMonitor(cp, home, goalId);
  await cp.startScheduler();
  const exit = await monitor.exited;
  expect(exit.code, monitor.stdout() + monitor.stderr()).toBe(0);
  const view = await goalView(cp, t, goalId);
  expect(view.state).toBe("finished");
  expectComplete(monitor.stdout(), Number(view.last_seq));
}, 300_000);

/** A stubborn worker killed by the operator: `worker.exited` follows `goal.stopped` by about 2 s (the kill grace). */
async function stubbornKilled(cp: ControlPlane, plans: ReturnType<typeof executorPlans>, home: string): Promise<{ id: string; monitor: Child }> {
  const created = await submit(cp, t, aSubmitBody(), idemKey(92));
  expect(created.status).toBe(201);
  const goalId = String(created.body.id);
  plans.forGoal(goalId, { worker: { mode: "stubborn" } });
  await cp.startScheduler();
  await waitForEvents(cp, goalId, (events) => events.some((e) => e.type === "worker.started"), "worker.started", 60_000);
  const monitor = startMonitor(cp, home, goalId);
  const kill = await http(cp.baseUrl, { method: "POST", path: `/v1/goals/${goalId}/kill`, token: t.operator, idemKey: "kill-0001" });
  expect(kill.status, kill.raw).toBe(202);
  return { id: goalId, monitor };
}

const tsOf = (events: Any[], type: string): number => Date.parse(events.find((e) => e.type === type)?.ts);

it(scenarioTitle(API09A, "restart-after-terminal"), async () => {
  const home = tmp("api-09a-restart");
  const { cp, plans } = await followPlane(home);
  const { id, monitor } = await stubbornKilled(cp, plans, home);
  // The monitor is killed once it has printed goal.stopped; worker.exited is appended about 2 s later.
  await killWhenPrinted(monitor, "goal.stopped", 120_000);
  const exited = await waitForEvents(cp, id, (events) => events.some((e) => e.type === "worker.exited"), "worker.exited", 30_000);
  expect(tsOf(exited, "worker.exited") - tsOf(exited, "goal.stopped"), "worker.exited comes at least a second after goal.stopped").toBeGreaterThanOrEqual(1_000);
  const restarted = startMonitor(cp, home, id);
  const startedAt = Date.now();
  const exit = await restarted.exited;
  expect(exit.code, restarted.stdout() + restarted.stderr()).toBe(0);
  expect(Date.now() - startedAt, "the restarted monitor ends right after its replay").toBeLessThan(15_000);
  expectComplete(restarted.stdout(), Number((await goalView(cp, t, id)).last_seq));
  expect(restarted.stdout()).toContain("worker.exited");
}, 600_000);

it(scenarioTitle(API09A, "late-exit"), async () => {
  const home = tmp("api-09a-late-exit");
  const { cp, plans } = await followPlane(home);
  const { id, monitor } = await stubbornKilled(cp, plans, home);
  const exit = await monitor.exited;
  expect(exit.code, monitor.stdout() + monitor.stderr()).toBe(0);
  const events = await eventsOf(cp, id);
  expect(tsOf(events, "worker.exited") - tsOf(events, "goal.stopped")).toBeGreaterThanOrEqual(1_000);
  const lines = monitor.stdout().split("\n");
  const stoppedLine = lines.findIndex((l) => l.includes("goal.stopped"));
  const exitedLine = lines.findIndex((l) => l.includes("worker.exited"));
  expect(exitedLine, "worker.exited is printed before the monitor ends").toBeGreaterThan(stoppedLine);
  expectComplete(monitor.stdout(), Number((await goalView(cp, t, id)).last_seq));
}, 300_000);

it(scenarioTitle(API09A, "stream-deferred"), async () => {
  const home = tmp("api-09a-stream");
  const { cp } = await followPlane(home);
  const created = await submit(cp, t, aSubmitBody(), idemKey(93));
  const stream = await http(cp.baseUrl, { path: `/v1/goals/${created.body.id}/stream`, token: t.viewer });
  expect(stream.status, stream.raw).toBe(503);
  expect(errorOf(stream).code).toBe("not_ready");
}, 120_000);

// ---------- C7-API-11a ----------
const API11A = "C7-API-11a failures map to safe responses";
const LOG_FIELDS = ["detail", "goal_id", "level", "msg", "request_id", "task_id", "trace_id", "ts"];

/** A control plane over the in-memory fake store (「存储 fake」); faults are injected after start-up. */
async function fakePlane(home: string): Promise<ControlPlane> {
  await requireAssembly();
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const store = await createStore(placeholderDatabase(), { kind: "fake" });
  return startControlPlane({ dataDir, tokens: t, store, noDatabase: true });
}

it(scenarioTitle(API11A, "outage"), async () => {
  const cp = await fakePlane(tmp("api-11a-outage"));
  cp.counter.setFault("*", throws("StoreUnavailable"));
  const read = await http(cp.baseUrl, { path: `/v1/goals/${SOME_GOAL}`, token: t.viewer });
  expect(read.status, read.raw).toBe(503);
  expect(errorOf(read).code).toBe("not_ready");
  const write = await submit(cp, t, aSubmitBody(), idemKey(94));
  expect(write.status, write.raw).toBe(503);
  expect(errorOf(write).code).toBe("not_ready");
}, 90_000);

it(scenarioTitle(API11A, "slow-read"), async () => {
  const cp = await fakePlane(tmp("api-11a-slow-read"));
  cp.counter.setFault("getGoal", hangs());
  const res = await http(cp.baseUrl, { path: `/v1/goals/${SOME_GOAL}`, token: t.viewer, timeoutMs: 60_000 });
  expect(res.status, res.raw).toBe(503);
  expect(errorOf(res).code).toBe("not_ready");
  expect(res.durationMs, "read requests are limited to 10 s").toBeGreaterThanOrEqual(9_000);
  expect(res.durationMs).toBeLessThan(20_000);
}, 120_000);

it(scenarioTitle(API11A, "leak"), async () => {
  const hostPath = ["/", "Users", "/x"].join("");
  const cp = await fakePlane(tmp("api-11a-leak"));
  cp.counter.setFault("getGoal", throwsValue(new Error(`boom at ${hostPath}/secret.ts ${t.admin}`)));
  const res = await http(cp.baseUrl, { path: `/v1/goals/${SOME_GOAL}`, token: t.admin });
  expect(res.status, res.raw).toBe(500);
  expect(errorOf(res).code).toBe("internal");
  expect(errorOf(res).message).toBe("internal error");
  for (const forbidden of [hostPath, t.admin, "at "]) expect(res.raw).not.toContain(forbidden);
  // The log lines follow the C1 log rules (C1-LOG-01): fixed top-level fields, no stack, no secret, no host path.
  const lines = await cp.logs();
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(Object.keys(line).sort()).toEqual(LOG_FIELDS);
    const text = JSON.stringify(line);
    for (const forbidden of [hostPath, t.admin, "stack", "cause"]) expect(text).not.toContain(forbidden);
  }
}, 90_000);

// ---------- C7-API-11b ----------
const API11B = "C7-API-11b writes survive disconnects and shutdown";

it(scenarioTitle(API11B, "disconnect"), async () => {
  const cp = await plane(tmp("api-11b-disconnect"));
  const body = aSubmitBody("shop", "off-by-one", { objective: "Fix the cart total (disconnect)" });
  cp.counter.setFault("createGoal", delays(6_000));
  const controller = new AbortController();
  const started = Date.now();
  const pending = http(cp.baseUrl, { method: "POST", path: "/v1/goals", token: t.operator, idemKey: "k-00000005", body, signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 5_000);
  await expect(pending).rejects.toThrow();
  clearTimeout(timer);
  expect(Date.now() - started, "the client disconnected after about 5 s").toBeGreaterThanOrEqual(4_500);
  await sleep(2_000);
  cp.counter.clearFaults();
  const replay = await submit(cp, t, body, "k-00000005");
  expect(replay.status, replay.raw).toBe(200);
  const admin = await cp.admin();
  const goals = Number((await admin.query("SELECT count(*)::int AS n FROM goals"))[0]?.n);
  const submits = (await auditRows(admin)).filter((r) => r.action === "goal_submit");
  await admin.close();
  expect(goals).toBe(1);
  expect(submits).toHaveLength(1);
}, 120_000);

interface PausedWrite {
  host: Awaited<ReturnType<typeof startHostProcess>>;
  request: Promise<HttpResult>;
  release: () => void;
}

/** A host process paused (C7 pause point) inside the `createGoal` of one submission. */
async function pausedWrite(home: string, appUrl: string, key: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<PausedWrite> {
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const pause = new PauseDir(home);
  const npmHome = join(home, "npm-home");
  mkdirSync(npmHome, { recursive: true });
  const host = await startHostProcess({ ...c7HostEnv(t, appUrl, { CIMEDIC_DATA_DIR: dataDir, HOME: npmHome, ...pause.env() }) });
  const request = http(host.baseUrl, { method: "POST", path: "/v1/goals", token: t.operator, idemKey: key, body, signal, noContractCheck: true });
  await pause.wait(PAUSE.submitInCreateGoal, 30_000);
  return { host, request, release: () => pause.release(PAUSE.submitInCreateGoal) };
}

/** Resolves once a new connection to `baseUrl` is refused (the process stopped accepting). */
async function expectRefusing(baseUrl: string, withinMs: number): Promise<void> {
  const end = Date.now() + withinMs;
  for (;;) {
    try {
      await http(baseUrl, { path: "/healthz", noContractCheck: true, timeoutMs: 2_000 });
    } catch {
      return;
    }
    if (Date.now() > end) throw new Error(`new connections were still accepted for ${withinMs} ms`);
    await sleep(50);
  }
}

it(scenarioTitle(API11B, "shutdown"), async () => {
  await requireAssembly();
  const home = tmp("api-11b-shutdown");
  const db = await createTestDatabase("shut");
  const { host, request, release } = await pausedWrite(home, db.appUrl, "k-00000006", aSubmitBody("shop", "off-by-one", { objective: "Fix the cart total (shutdown)" }));
  try {
    host.sigtermService();
    const sigtermAt = Date.now();
    const refusing = expectRefusing(host.baseUrl, 5_000);
    release();
    const res = await request;
    expect(res.status, res.raw).toBe(201);
    await refusing;
    const exit = await host.exited;
    expect(exit.code, host.stderr()).toBe(0);
    expect(Date.now() - sigtermAt, "exit within 10 s of SIGTERM").toBeLessThan(10_000);
  } finally {
    await host.stop();
    await db.drop();
  }
}, 180_000);

it(scenarioTitle(API11B, "disconnect-and-shutdown"), async () => {
  await requireAssembly();
  const home = tmp("api-11b-disconnect-and-shutdown");
  const db = await createTestDatabase("dshut");
  const body = aSubmitBody("shop", "off-by-one", { objective: "Fix the cart total (disconnect and shutdown)" });
  const controller = new AbortController();
  const { host, request, release } = await pausedWrite(home, db.appUrl, "k-00000007", body, controller.signal);
  const started = Date.now();
  request.catch(() => undefined);
  try {
    await sleep(Math.max(0, 3_000 - (Date.now() - started)));
    host.sigtermService();
    const sigtermAt = Date.now();
    const refusing = expectRefusing(host.baseUrl, 5_000);
    await sleep(Math.max(0, 5_000 - (Date.now() - started)));
    controller.abort();
    release();
    const exit = await host.exited;
    expect(exit.code, host.stderr()).toBe(0);
    expect(Date.now() - sigtermAt, "exit within 10 s of SIGTERM").toBeLessThan(10_000);
    await refusing;
  } finally {
    await host.stop();
  }
  // After a restart the same key replays the committed goal.
  const npmHome = join(home, "npm-home-2");
  mkdirSync(npmHome, { recursive: true });
  const restarted = await startHostProcess({ ...c7HostEnv(t, db.appUrl, { CIMEDIC_DATA_DIR: join(home, "data"), HOME: npmHome }) });
  try {
    const replay = await http(restarted.baseUrl, { method: "POST", path: "/v1/goals", token: t.operator, idemKey: "k-00000007", body });
    expect(replay.status, replay.raw).toBe(200);
  } finally {
    await restarted.stop();
    await db.drop();
  }
}, 240_000);

it(scenarioTitle(API11B, "global-budget"), async () => {
  await requireAssembly();
  const home = tmp("api-11b-global-budget");
  const db = await createTestDatabase("gkb");
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  // While `slow` is set, every transaction that allocates a sequence number (each member's kill
  // transaction does) takes 3 s: the store hook sleeps inside the transaction.
  let slow = false;
  const store = await createStore(db, { hooks: { afterSeqAllocated: async () => { if (slow) await sleep(3_000); } } });
  const cp = await startControlPlane({ dataDir, tokens: t, db, store, loops: { scheduler: false } });
  const goalIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const created = await submit(cp, t, aSubmitBody("shop", "off-by-one", { objective: `Fix the cart total ${i}` }), idemKey(200 + i));
    expect(created.status).toBe(201);
    goalIds.push(String(created.body.id));
  }
  slow = true;
  const started = Date.now();
  const res = await http(cp.baseUrl, { method: "POST", path: "/v1/kill", token: t.admin, idemKey: "gk-budget", timeoutMs: 60_000 });
  slow = false;
  const elapsed = Date.now() - started;
  expect(res.status, res.raw).toBe(202);
  expect(elapsed, "the response arrives within about 8 s").toBeLessThan(9_000);
  expect([...(res.body.goal_ids as string[])].sort()).toEqual([...goalIds].sort());
  const admin = await cp.admin();
  for (const id of goalIds) expect((await goalRow(admin, id))?.kill_requested, `${id} is flagged at registration`).toBe(true);
  await admin.close();
  await cp.startScheduler();
  // The members left for C4 are completed by `resumeKill`.
  for (const id of goalIds) {
    const events = await waitForEvents(cp, id, (list) => list.some((e) => e.type === "operator.kill"), `operator.kill of ${id}`, 60_000);
    expect(allOf(events, "operator.kill")).toHaveLength(1);
  }
}, 240_000);
