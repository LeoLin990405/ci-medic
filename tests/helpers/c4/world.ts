// A C4 test world: one per-test temporary directory, an observer EventStore on the gate's Postgres
// (C2 `EventStoreFactory`, used only through the formal entries `createGoal`, `requestKill`,
// `claimCommands`/`appendCommandEvents`/`completeCommand` and the read side), and C4 hosts started
// as child processes through `npm start` with NODE_ENV=test and `NODE_TEST_HARNESS_FILE` (Q-C4-02).
// Hosts run in their own process group so the tests can SIGKILL/SIGSTOP/SIGTERM them (Q-C4-03).
// Without Postgres the world fails the case (no skip), as the C1 helpers do.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { expect } from "vitest";
import { EVENT_PAYLOAD, aHostEnv, someTokens, CROCKFORD } from "../builders.js";
import { requireScript, writeScript } from "../host.js";
import { jsonLines, run } from "../proc.js";
import { REPO_ROOT, repoPath } from "../repo.js";
import { createTestDatabase, pgConnect, type TestDatabase } from "../c7/pg.js";
import { aHarness, type HarnessSpec } from "./harness.js";
import { C4_ENTRY, PAUSE_POINTS, C6_PAUSE_POINTS, infraC4, requireC4, type PausePoint } from "./sut.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
export type LogLine = Record<string, Json>;

export const FAKE_WORKER = repoPath("tests/helpers/c4/fake-worker.mjs");

const c4FixtureManifestBytes = readFileSync(repoPath("fixtures/shop/cimedic.json"));
const c4FixtureManifest = JSON.parse(c4FixtureManifestBytes.toString("utf8")) as {
  allowed_scope: string[];
  acceptance: { command_id: string; argv: string[] };
};
const c4FixtureLock = JSON.parse(readFileSync(repoPath("fixtures/TRUSTED.lock"), "utf8")) as {
  entries: Array<{
    name: string;
    manifest_sha256: string;
    scenarios: Array<{ id: string; base_commit: string }>;
  }>;
};
const c4ShopLockEntry = c4FixtureLock.entries.find((entry) => entry.name === "shop");
const c4ShopScenario = c4ShopLockEntry?.scenarios.find((scenario) => scenario.id === "off-by-one");
if (c4ShopLockEntry === undefined || c4ShopScenario === undefined) {
  throw new Error("C4 default fixture shop/off-by-one is missing from fixtures/TRUSTED.lock");
}
const c4AcceptanceArgvSha256 = createHash("sha256").update(JSON.stringify(c4FixtureManifest.acceptance.argv)).digest("hex");

// ---------- identifiers ----------
const crock = (n: number) => Array.from(randomBytes(n), (b) => CROCKFORD[b % 32]).join("");
export const newId = {
  goal: () => `g_01JD${crock(22)}`,
  request: () => `r_01JD${crock(22)}`,
  kill: () => `kill-${randomBytes(16).toString("hex")}`,
};

// ---------- small utilities ----------
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const monoMs = () => Number(process.hrtime.bigint() / 1_000_000n);
export const ms = (iso: string) => Date.parse(iso);
export function p95(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] ?? Number.NaN;
}
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });

/** True when the flock at `path` can be taken right now (perl `flock LOCK_NB`; no file = free). */
export function lockFree(path: string): boolean {
  if (!existsSync(path)) return true;
  const r = run("perl", ["-e", 'use Fcntl ":flock"; open(F, ">>", $ARGV[0]) or exit 2; exit(flock(F, LOCK_EX|LOCK_NB) ? 0 : 1);', path], { timeoutMs: 5000 });
  return r.code === 0;
}

/** Polls `fn` until it returns a truthy value; fails the case with `label` after `timeoutMs`. */
export async function waitFor<T>(fn: () => Promise<T> | T, label: string, timeoutMs = 30_000, everyMs = 50): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  let last: T | undefined;
  for (;;) {
    last = await fn();
    if (last) return last as NonNullable<T>;
    if (Date.now() > end) throw new Error(`AssertionError: timed out after ${timeoutMs} ms waiting for ${label}`);
    await sleep(everyMs);
  }
}

// ---------- goal drafts (valid defaults, C1-CON-05 goal.received) ----------
export interface GoalOptions {
  budget?: Partial<{ max_tokens: number; max_agent_turns: number; max_worker_runs: number; max_wall_clock_s: number }>;
  limits?: Record<string, number>;
}
export function aGoalDraft(goalId: string, o: GoalOptions = {}): Json {
  const payload = EVENT_PAYLOAD["goal.received"]();
  payload.external_ref = `c4-${goalId}`;
  payload.mock_output ??= null;
  payload.budget = { ...payload.budget, ...(o.budget ?? {}) };
  payload.limits_snapshot = {
    ...payload.limits_snapshot,
    guard_repeat_tool_n: 8,
    guard_causation_depth_max: 32,
    guard_events_per_minute_max: 300,
    guard_delivery_max: 5,
    guard_output_bytes_max: 4194304,
    ...(o.limits ?? {}),
  };
  payload.target.base_commit = c4ShopScenario.base_commit;
  payload.target.manifest_sha256 = c4ShopLockEntry.manifest_sha256;
  payload.target.allowed_scope = [...c4FixtureManifest.allowed_scope];
  payload.acceptance.command_id = c4FixtureManifest.acceptance.command_id;
  payload.acceptance.argv_sha256 = c4AcceptanceArgvSha256;
  return { goal_id: goalId, type: "goal.received", actor: "trigger", payload, idem_key: "root:goal.received" };
}

// ---------- hosts ----------
export interface HostOptions {
  id?: string;
  roles?: Array<"scheduler" | "dispatcher">;
  harness?: Partial<HarnessSpec>;
  env?: Record<string, string>;
  /** `CIMEDIC_TEST_FAULT=<point>[:<n>]` for this host only. */
  fault?: string;
}

export class Host {
  stdout = "";
  stderr = "";
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; atMono: number }>;
  constructor(
    readonly id: string,
    readonly child: ChildProcess,
    readonly apiPort: number,
  ) {
    child.stdout?.on("data", (d: Buffer) => (this.stdout += d.toString("utf8")));
    child.stderr?.on("data", (d: Buffer) => (this.stderr += d.toString("utf8")));
    this.exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, atMono: monoMs() })));
  }
  private nodePid(): number {
    const groupPid = this.child.pid;
    if (groupPid === undefined || groupPid <= 1) throw new Error("cannot identify the owned C4 host process");
    const listing = execFileSync("ps", ["-ww", "-axo", "pid=,ppid=,pgid=,command="], { encoding: "utf8" });
    const hostProcesses = listing.split(/\r?\n/).flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
      if (match === null) return [];
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const pgid = Number(match[3]);
      const command = match[4] ?? "";
      return pid > 1 && ppid === groupPid && pgid === groupPid &&
        /(?:^|\/)node(?:\s|$).*--experimental-strip-types\s+src\/main\.ts(?:\s|$)/.test(command)
        ? [pid]
        : [];
    });
    if (hostProcesses.length !== 1) throw new Error("cannot identify the owned C4 host Node process for exact signal");
    return hostProcesses[0]!;
  }
  /** Graceful signals target the verified Node host; hard-stop/freeze signals retain process-group scope. */
  signal(sig: NodeJS.Signals): void {
    const groupPid = this.child.pid;
    if (groupPid === undefined || groupPid <= 1) return;
    if (sig === "SIGTERM" || sig === "SIGINT") {
      process.kill(this.nodePid(), sig);
      return;
    }
    process.kill(-groupPid, sig);
  }
  /** Freeze/resume only this verified C4 Node host, leaving its launcher and sibling hosts alone. */
  signalHost(sig: "SIGSTOP" | "SIGCONT"): void {
    process.kill(this.nodePid(), sig);
  }
  logs(): LogLine[] {
    return jsonLines(this.stdout);
  }
  async readyz(): Promise<Json> {
    const r = await fetch(`http://127.0.0.1:${this.apiPort}/readyz`).catch(() => null);
    if (!r) return { reachable: false };
    return { reachable: true, status: r.status, body: await r.json().catch(() => null) };
  }
}

export interface WorldOptions {
  label: string;
  harness?: Partial<HarnessSpec>;
  /** Private C2 global-kill pause used by C4-KILL-04a observer setup. */
  globalKillTest?: { kill_id: string; pause_at: "G1" | "G2" | "G3" | "members_selected" };
  /** Hosts to start at open (default one host `h1` running both loops); `[]` starts none. */
  hosts?: HostOptions[];
  env?: Record<string, string>;
  /** Pause points that block until released (all others are pre-released). */
  pauses?: PausePoint[];
  /** `CIMEDIC_TEST_TIME_SCALE` (recovery cases only, shutdown-faults-chaos.md). */
  timeScale?: number;
}

export class World {
  readonly hosts = new Map<string, Host>();
  readonly dataDir: string;
  readonly traceDir: string;
  readonly pauseDir: string;
  private readonly home: string;
  private hostSeq = 0;

  private ownsFakeWorker(pid: number): boolean {
    try {
      const command = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
      return command.includes(resolve(FAKE_WORKER)) && command.includes(resolve(this.traceDir));
    } catch {
      return false;
    }
  }

  private constructor(
    readonly dir: string,
    readonly store: Json,
    readonly databaseUrl: string,
    readonly testDatabase: TestDatabase,
    readonly opts: WorldOptions,
  ) {
    this.dataDir = join(dir, "data");
    this.traceDir = join(dir, "trace");
    this.pauseDir = join(dir, "pause");
    this.home = join(dir, "home");
    for (const d of [this.dataDir, this.traceDir, this.pauseDir, this.home]) mkdirSync(d, { recursive: true });
    const blocking = new Set<string>(opts.pauses ?? []);
    for (const p of [...PAUSE_POINTS, ...C6_PAUSE_POINTS]) if (!blocking.has(p)) writeFileSync(join(this.pauseDir, `${p}.release`), "");
  }

  /** Opens a world in `dir` (a fresh `useTmpDirs()` directory) and starts its hosts. */
  static async open(dir: string, opts: WorldOptions): Promise<World> {
    // Keep every private path under the same canonical root used by OS custody checks.
    const worldDir = realpathSync(dir);
    await requireC4();
    const EventStoreFactory = await infraC4("EventStoreFactory");
    expect(process.env.GATE_DATABASE_URL ?? "", "GATE_DATABASE_URL must point at the gate's Postgres (C4 acceptance needs real Postgres)").toMatch(/^postgres/);
    const testDatabase = await createTestDatabase(`c4-${opts.label}`);
    const url = testDatabase.appUrl;
    const dataDir = join(worldDir, "data");
    const traceDir = join(worldDir, "trace");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(traceDir, { recursive: true });
    const testHooks: Record<string, (...args: Json[]) => Promise<void>> = {};
    const pausePlan = opts.globalKillTest;
    if (pausePlan !== undefined) {
      const releasePath = join(worldDir, "pause", "global-kill-between-steps.release");
      const traceHook = (method: string, step?: string) => {
        appendFileSync(join(traceDir, "store.jsonl"), `${JSON.stringify({
          method,
          kill_id: pausePlan.kill_id,
          ...(step === undefined ? {} : { step }),
        })}\n`, { mode: 0o600 });
      };
      const waitForRelease = async (method: string): Promise<void> => {
        await waitFor(() => existsSync(releasePath), `release ${method}`, 50_000, 10);
      };
      if (pausePlan.pause_at === "G1" || pausePlan.pause_at === "G2" || pausePlan.pause_at === "G3") {
        const expectedStep = pausePlan.pause_at;
        testHooks["afterKillStepCommit"] = async (meta) => {
          if (meta?.step !== expectedStep) return;
          const method = expectedStep === "G1"
            ? "globalKill.requestRegistered"
            : expectedStep === "G2"
              ? "globalKill.firstStepCommitted"
              : "globalKill.effectiveCommitted";
          traceHook(method, expectedStep);
          await waitForRelease(`global kill ${expectedStep}`);
        };
      } else {
        testHooks["afterGlobalMembersSelected"] = async () => {
          traceHook("globalKill.admissionLocked");
          await waitForRelease("global member selection");
        };
      }
    }
    let store: Json | undefined;
    let w: World | undefined;
    try {
      requireScript(C4_ENTRY.hostMain, "start");
      store = EventStoreFactory.create("postgres", {
        database_url: url,
        data_dir: dataDir,
        trace_dir: traceDir,
      }, Object.keys(testHooks).length === 0 ? undefined : { hooks: testHooks });
      await store.start();
      w = new World(worldDir, store, url, testDatabase, opts);
      for (const h of opts.hosts ?? [{}]) await w.startHost(h);
      return w;
    } catch (error) {
      if (w !== undefined) {
        await w.close().catch(() => undefined);
      } else {
        try {
          await store?.dispose?.();
        } finally {
          await testDatabase.drop();
        }
      }
      throw error;
    }
  }

  harnessFor(o: HostOptions): HarnessSpec {
    const base = aHarness(this.traceDir, this.opts.harness ?? {});
    const merged: HarnessSpec = { ...base, ...(o.harness ?? {}), trace_dir: this.traceDir };
    merged.executors = { ...(merged.executors ?? {}), worker_bin: FAKE_WORKER };
    if (o.roles) merged.roles = o.roles;
    return merged;
  }

  async startHost(o: HostOptions = {}): Promise<Host> {
    const id = o.id ?? `h${++this.hostSeq}`;
    const harnessFile = join(this.dir, `harness-${id}.json`);
    writeFileSync(harnessFile, JSON.stringify(this.harnessFor(o), null, 2));
    const port = await freePort();
    const env: Record<string, string> = {
      ...aHostEnv(writeScript(this.dir), someTokens()),
      HOME: this.home,
      // The host's env is intentionally sparse. Keep its OS temp root aligned with Vitest so
      // the existing pause-dir ancestry check accepts this world's test-owned pause directory.
      TMPDIR: realpathSync(tmpdir()),
      npm_config_update_notifier: "false",
      NODE_ENV: "test",
      DATABASE_URL: this.databaseUrl,
      CIMEDIC_STORE: "postgres",
      CIMEDIC_HOST_ID: id,
      CIMEDIC_DATA_DIR: this.dataDir,
      CIMEDIC_API_PORT: String(port),
      CIMEDIC_LOG_LEVEL: "debug",
      NODE_TEST_HARNESS_FILE: harnessFile,
      ...((this.opts.pauses ?? []).length ? { CIMEDIC_TEST_PAUSE_DIR: this.pauseDir } : {}),
      ...(this.opts.timeScale ? { CIMEDIC_TEST_TIME_SCALE: String(this.opts.timeScale) } : {}),
      ...(o.fault ? { CIMEDIC_TEST_FAULT: o.fault } : {}),
      ...(this.opts.env ?? {}),
      ...(o.env ?? {}),
    };
    const child = spawn("npm", ["--silent", "start"], { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const host = new Host(id, child, port);
    this.hosts.set(id, host);
    return host;
  }

  host(id = "h1"): Host {
    const h = this.hosts.get(id);
    if (!h) throw new Error(`AssertionError: no host ${id}`);
    return h;
  }

  /** Restarts a host with the same id and options after it exited (kill-point recovery). */
  async restart(id: string, o: HostOptions = {}): Promise<Host> {
    const old = this.hosts.get(id);
    if (old) await Promise.race([old.exited, sleep(10_000)]);
    return this.startHost({ ...o, id });
  }

  // ----- formal entries -----
  async createGoal(o: GoalOptions = {}): Promise<string> {
    const goalId = newId.goal();
    const r = await this.store.createGoal({ draft: aGoalDraft(goalId, o) }, { max_active: 100 });
    return r?.goal?.id ?? goalId;
  }

  /** `requestKill` with monotonic m0/m1 around the call (shutdown-faults-chaos.md, M5 timing). */
  async kill(target: string, killId = newId.kill()): Promise<{ kill_id: string; m0: number; m1: number; goal_ids: string[] }> {
    const m0 = monoMs();
    const requestId = newId.request();
    const r = await this.store.requestKill(target, "operator:operator", killId, {
      request_id: requestId,
      audit: {
        role: "operator",
        action: target === "global" || target === "*" ? "kill_global" : "kill_goal",
        target,
        request_id: requestId,
        kill_id: killId,
      },
    });
    const m1 = monoMs();
    return { kill_id: killId, m0, m1, goal_ids: r?.goal_ids ?? [] };
  }

  /** Claims one pending command of `kind` for `goalId` as a test executor. */
  async claim(goalId: string, kind: string, holder = "test-executor", leaseMs = 60_000): Promise<Json> {
    return waitFor(async () => {
      const rows: Json[] = await this.store.claimCommands({ holder, kinds: [kind], limit: 50, lease_ms: leaseMs });
      return rows.find((r) => r.goal_id === goalId);
    }, `claim of ${kind} for ${goalId}`);
  }

  // ----- read side -----
  async events(goalId: string): Promise<Json[]> {
    const out: Json[] = [];
    for (let after = 0; ; ) {
      const page: Json[] = await this.store.readEvents(goalId, after, 500);
      out.push(...page);
      if (page.length < 500) return out;
      after = page[page.length - 1].goal_seq;
    }
  }
  async ofType(goalId: string, type: string, where: (p: Json, e: Json) => boolean = () => true): Promise<Json[]> {
    return (await this.events(goalId)).filter((e) => e.type === type && where(e.payload, e));
  }
  async types(goalId: string): Promise<string[]> {
    return (await this.events(goalId)).map((e) => e.type);
  }
  goal(goalId: string): Promise<Json> {
    return this.store.getGoal(goalId);
  }
  command(idemKey: string): Promise<Json> {
    return this.store.findCommandByIdemKey(idemKey);
  }
  /** Commands of a Goal, from its `outbox.enqueued` events. */
  async commands(goalId: string, kind?: string): Promise<Json[]> {
    const enq = await this.ofType(goalId, "outbox.enqueued", (p) => !kind || p.kind === kind);
    return Promise.all(enq.map((e) => this.store.getCommand(e.payload.outbox_id)));
  }
  async waitTerminal(goalId: string, timeoutMs = 120_000): Promise<Json> {
    return waitFor(async () => {
      const g = await this.goal(goalId);
      return g && (g.state === "finished" || g.state === "stopped") ? g : null;
    }, `terminal state of ${goalId}`, timeoutMs, 100);
  }
  async waitEvent(goalId: string, type: string, where: (p: Json) => boolean = () => true, timeoutMs = 30_000): Promise<Json> {
    return waitFor(async () => (await this.ofType(goalId, type, where))[0], `${type} on ${goalId}`, timeoutMs);
  }

  // ----- logs and traces -----
  logs(hostId?: string): LogLine[] {
    const hosts = hostId ? [this.host(hostId)] : [...this.hosts.values()];
    return hosts.flatMap((h) => h.logs().map((l) => ({ ...l, __host: h.id })));
  }
  log(msg: string, where: (d: Json, l: LogLine) => boolean = () => true, hostId?: string): LogLine[] {
    return this.logs(hostId).filter((l) => (l.msg === msg || String(l.msg ?? "").startsWith(`${msg} `)) && where(l.detail ?? {}, l));
  }
  private jsonl(file: string): Json[] {
    if (!existsSync(file)) return [];
    return jsonLines(readFileSync(file, "utf8"));
  }
  /** Every `TurnRequest` FakeAgentRuntime received (`<trace_dir>/runtime.jsonl`, Q-C4-02). */
  runtimeCalls(goalId?: string): Json[] {
    const calls = new Map<string, Json>();
    for (const row of this.jsonl(join(this.traceDir, "runtime.jsonl"))) {
      if (row.request && typeof row.request.turn_id === "string") calls.set(row.request.turn_id, { ...row });
      else if (typeof row.turn_id === "string" && row.abort_reason && calls.has(row.turn_id)) {
        calls.set(row.turn_id, { ...calls.get(row.turn_id), abort_reason: row.abort_reason });
      }
    }
    return [...calls.values()].filter((c) => !goalId || c.request?.goal_id === goalId);
  }
  /** FakeExecutors calls (`execute`/`recover`/`cleanup`/`release`/`refused`) from `<trace_dir>/executors.jsonl`. */
  executorCalls(where: (c: Json) => boolean = () => true): Json[] {
    return this.jsonl(join(this.traceDir, "executors.jsonl")).filter(where);
  }
  /** Start/exit records the fake Worker program writes itself. */
  fakeProcesses(where: (r: Json) => boolean = () => true): Json[] {
    return this.jsonl(join(this.traceDir, "fake-processes.jsonl")).filter(where);
  }
  starts(outboxIds?: string[], mode: "worker" | "review_test" = "worker"): Json[] {
    return this.fakeProcesses((r) => r.what === "start" && r.mode === mode && (!outboxIds || outboxIds.includes(r.outbox_id)));
  }
  storeCalls(where: (r: Json) => boolean = () => true): Json[] {
    return this.jsonl(join(this.traceDir, "store.jsonl")).filter(where);
  }
  timerRows(goalId: string): Json[] {
    return this.jsonl(join(this.traceDir, "timers.jsonl")).filter((r) => r.goal_id === goalId);
  }
  async persistedTimerRows(goalId: string): Promise<Json[]> {
    const db = await pgConnect(this.databaseUrl);
    try {
      return await db.query(`SELECT goal_id, key AS timer_key,
        CASE WHEN cancelled_at IS NOT NULL THEN 'cancelled' WHEN fired_at IS NOT NULL THEN 'fired' ELSE 'active' END AS state,
        cancelled_at, fired_at FROM timers WHERE goal_id = '${goalId.replace(/'/g, "''")}' ORDER BY key`);
    } finally {
      await db.close();
    }
  }
  scopeRecords(goalId?: string): Json[] {
    return this.jsonl(join(this.traceDir, "scopes.jsonl")).filter((r) => !goalId || r.goal_id === goalId);
  }
  /** C6 process lifecycle recorder (`<CIMEDIC_DATA_DIR>/lifecycle/*.jsonl`, Q-C4-05). */
  lifecycle(where: (r: Json) => boolean = () => true): Json[] {
    const dir = join(this.dataDir, "lifecycle");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).flatMap((f) => this.jsonl(join(dir, f))).filter(where);
  }
  probeFree(taskId: string): boolean {
    return lockFree(join(this.dataDir, "probe", `${taskId}.lock`));
  }
  overlapMarkers(): string[] {
    const dir = join(this.dataDir, "probe");
    return existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith("OVERLAP-")) : [];
  }
  /** Proves «process gone»: the recorder has the group's exit and the probe can be taken (R18). */
  async waitGone(taskId: string, timeoutMs = 10_000): Promise<number> {
    await waitFor(() => this.probeFree(taskId) && this.lifecycle((r) => r.task_id === taskId && r.kind === "exit").length > 0, `processes of ${taskId} gone`, timeoutMs);
    return monoMs();
  }

  // ----- pause points (C4-FAULT-01) -----
  async waitPaused(point: PausePoint, timeoutMs = 30_000): Promise<void> {
    await waitFor(() => existsSync(join(this.pauseDir, `${point}.waiting`)), `pause point ${point}`, timeoutMs, 20);
  }
  release(point: PausePoint): void {
    writeFileSync(join(this.pauseDir, `${point}.release`), "");
  }

  async close(): Promise<void> {
    try {
      for (const h of this.hosts.values()) {
        if (h.child.exitCode !== null || h.child.signalCode !== null || h.child.pid === undefined) continue;
        try {
          h.signal("SIGKILL");
        } catch {
          // already gone
        }
      }
      await Promise.all([...this.hosts.values()].map((h) => Promise.race([h.exited, sleep(5000)])));
    } finally {
      try {
        // Kill every fake process this world started (by pid, recorded by the program itself).
        const latestByPid = new Map<number, Json>();
        for (const record of this.fakeProcesses()) {
          if (Number.isSafeInteger(record.pid) && record.pid > 1) latestByPid.set(record.pid, record);
        }
        for (const [pid, record] of latestByPid) {
          if (record.what !== "start" || !this.ownsFakeWorker(pid)) continue;
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already gone
          }
          await waitFor(() => !this.ownsFakeWorker(pid), `owned fake worker ${pid} exit`, 5000, 50);
        }
      } finally {
        try {
          await this.store?.dispose?.();
        } finally {
          await this.testDatabase.drop();
        }
      }
    }
  }
}

/** Opens a world, runs `body`, always closes it. */
export async function withWorld<T>(dir: string, opts: WorldOptions, body: (w: World) => Promise<T>): Promise<T> {
  const w = await World.open(dir, opts);
  try {
    return await body(w);
  } finally {
    await w.close();
  }
}

/** Seq-ordered list of `[type, payload]` for compact sequence assertions. */
export const seqOf = (events: Json[]) => events.map((e) => e.type);
/** Index of the first event matching. */
export const idx = (events: Json[], type: string, where: (p: Json) => boolean = () => true) => events.findIndex((e) => e.type === type && where(e.payload));
