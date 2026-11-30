// Harness of the C7b chaos cases (c7b-kill-chaos/specs/kill-latency-chaos.md): the timing rules
// of the spec on top of the test assembly.
//
//  * `t0`: the database `clock_timestamp()` taken right after each member's kill transaction
//    commits, through C2's test hook `afterKillMemberCommit(goal_id)` (R-C7r4-05).
//  * `t1`: the exit time of the Goal's last Worker process group in C6's process lifecycle
//    recorder (the `exit` record with `source: supervisor`, which confirms group B is empty).
//  * Record kinds are C6's (C6-TR-12, seam S5): `notified` = released, `start` = actually
//    executed. This file defines no kind of its own.
//  * A run is confirmed by rule (i) (a release record and a supervisor exit: sample `t1 − t0`)
//    or rule (ii) (no release record and `worker.exited{reason: cancelled}`: sample 0);
//    anything else is a failure, and so is a kill report that exits 11.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { aSubmitBody, c7CliEnv, c7Tokens, idemKey } from "./harness.js";
import { allOf, eventsOf, waitForEvents } from "./givens.js";
import { http, type HttpResult } from "./http.js";
import { run } from "../proc.js";
import { requireAssembly, startControlPlane, type ControlPlane } from "./assembly.js";
import { createTestDatabase, type PgClient, type TestDatabase } from "./pg.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface RecorderRecord {
  kind: string;
  task_id?: string | null;
  source?: string;
  wall_ts?: string;
  monotonic_ms?: number;
  [key: string]: unknown;
}

/** Every lifecycle record under `<dataDir>/lifecycle/` (C6 design D-8 files, one JSON per line). */
export function lifecycleRecords(dataDir: string): RecorderRecord[] {
  const root = join(dataDir, "lifecycle");
  const records: RecorderRecord[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries.sort()) {
      const abs = join(dir, entry);
      const st = statSync(abs, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) walk(abs);
      else if (entry.endsWith(".jsonl")) {
        for (const line of readFileSync(abs, "utf8").split("\n")) {
          if (line.trim() === "") continue;
          try {
            records.push(JSON.parse(line));
          } catch {
            // not a JSON line
          }
        }
      }
    }
  };
  walk(root);
  return records;
}

const RELEASE_KINDS: ReadonlySet<string> = new Set(["notified", "start"]);
const CLOCK_SQL = "SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms";

export const recordsOf = (records: RecorderRecord[], taskIds: readonly string[]): RecorderRecord[] =>
  records.filter((record) => record.task_id !== null && record.task_id !== undefined && taskIds.includes(String(record.task_id)));

/** Exec count of C7b: records whose kind states that the leader actually executed. */
export const execCountOf = (records: RecorderRecord[]): number => records.filter((record) => record.kind === "start").length;

/** True when any record states that group B was released (notified, or actually executed). */
export const released = (records: RecorderRecord[]): boolean => records.some((record) => RELEASE_KINDS.has(record.kind));

const timeOf = (record: RecorderRecord): number => Date.parse(String(record.wall_ts));

/** The latest `exit` record from the supervisor (group B confirmed empty) as epoch milliseconds. */
export function supervisorExitTime(records: RecorderRecord[]): number | null {
  const exits = records.filter((record) => record.kind === "exit" && record.source === "supervisor").map(timeOf).filter((ms) => !Number.isNaN(ms));
  return exits.length === 0 ? null : Math.max(...exits);
}

/** The earliest `exit` record of any source (e.g. the launcher's own exit) as epoch milliseconds. */
export function firstExitTime(records: RecorderRecord[]): number | null {
  const exits = records.filter((record) => record.kind === "exit").map(timeOf).filter((ms) => !Number.isNaN(ms));
  return exits.length === 0 ? null : Math.min(...exits);
}

export interface Sample {
  /** `t1 − t0` in ms (0 for a run that never started anything), or null when the cleanup is unconfirmed. */
  value: number | null;
  rule: "i" | "ii" | null;
  problem: string | null;
}

export interface ChaosRig {
  cp: ControlPlane;
  db: TestDatabase;
  home: string;
  tokens: ReturnType<typeof c7Tokens>;
  /** `t0` per goal, recorded by `afterKillMemberCommit`. */
  t0: Map<string, number>;
  cli(args: string[]): { code: number | null; stdout: string; stderr: string };
  dbNow(): Promise<number>;
  records(): RecorderRecord[];
  taskIds(goalId: string): Promise<string[]>;
  recordsOfGoal(goalId: string): Promise<RecorderRecord[]>;
  /** Evaluates one killed goal by the two confirmation rules. */
  sample(goalId: string): Promise<Sample>;
}

export interface ChaosOptions {
  mockWorker: { mode: string } | { modes: string[] };
  limitsOverride?: Record<string, number>;
  env?: Record<string, string>;
  hooks?: Record<string, Any>;
}

/**
 * The production-like assembly of C7b: real loops, the C6 mock Worker, the scripted runtime and
 * Postgres. The C2 hook `afterKillMemberCommit` is registered before the assembly starts.
 */
export async function chaosRig(home: string, opts: ChaosOptions): Promise<ChaosRig> {
  await requireAssembly();
  const dataDir = join(home, "data");
  const db = await createTestDatabase("c7b");
  const clock = await db.admin();
  const t0 = new Map<string, number>();
  const tokens = c7Tokens("c7b");
  const cp = await startControlPlane({
    dataDir,
    tokens,
    db,
    loops: { scheduler: true, dispatcher: true },
    mockWorker: opts.mockWorker,
    limitsOverride: opts.limitsOverride,
    env: opts.env,
    hooks: opts.hooks,
    storeHooks: {
      afterKillMemberCommit: async (goalId: unknown) => {
        const row = await clock.query(CLOCK_SQL);
        t0.set(String(goalId), Number(row[0]?.ms));
      },
    },
  });
  const cliEnv = c7CliEnv(home, { CIMEDIC_API_URL: cp.baseUrl, CIMEDIC_TOKEN_OPERATOR: tokens.operator, CIMEDIC_TOKEN_ADMIN: tokens.admin, CIMEDIC_DATA_DIR: dataDir });
  const taskIds = async (goalId: string): Promise<string[]> =>
    (await eventsOf(cp, goalId)).filter((e) => e.type === "task.created" && e.payload.role === "worker").map((e) => String(e.payload.task_id));
  return {
    cp,
    db,
    home,
    tokens,
    t0,
    cli: (args) => {
      const r = run("npm", ["--silent", "run", "cli", "--", ...args], { env: { npm_config_update_notifier: "false", ...cliEnv }, timeoutMs: 180_000 });
      return { code: r.code, stdout: r.stdout, stderr: r.stderr };
    },
    dbNow: async () => Number((await clock.query(CLOCK_SQL))[0]?.ms),
    records: () => lifecycleRecords(dataDir),
    taskIds,
    recordsOfGoal: async (goalId) => recordsOf(lifecycleRecords(dataDir), await taskIds(goalId)),
    sample: async (goalId) => {
      const start = t0.get(goalId);
      if (start === undefined) return { value: null, rule: null, problem: `no t0: afterKillMemberCommit never fired for ${goalId}` };
      const records = recordsOf(lifecycleRecords(dataDir), await taskIds(goalId));
      if (released(records)) {
        const exit = supervisorExitTime(records);
        return exit === null
          ? { value: null, rule: null, problem: "released, but no supervisor exit confirms group B is empty" }
          : { value: exit - start, rule: "i", problem: null };
      }
      const cancelled = (await eventsOf(cp, goalId)).some((e) => e.type === "worker.exited" && e.payload.reason === "cancelled");
      return cancelled ? { value: 0, rule: "ii", problem: null } : { value: null, rule: null, problem: "never released and no worker.exited{cancelled}" };
    },
  };
}

const post = (rig: ChaosRig, path: string, key: string, token: string, body?: unknown): Promise<HttpResult> =>
  http(rig.cp.baseUrl, { method: "POST", path, token, idemKey: key, body });

/** Submits a Goal; returns its id. */
export async function submitTo(rig: ChaosRig, key: string): Promise<string> {
  const res = await post(rig, "/v1/goals", key, rig.tokens.operator, aSubmitBody());
  if (res.status !== 201) throw new Error(`submission answered ${res.status}: ${res.raw.slice(0, 200)}`);
  return String(res.body.id);
}

/** Submits a Goal and waits until its Worker is running. */
export async function startWorkerGoal(rig: ChaosRig, key = idemKey(1 + Math.floor(Math.random() * 1e8), "c7b")): Promise<{ id: string; taskId: string; pgid: number | null }> {
  const id = await submitTo(rig, key);
  const events = await waitForEvents(rig.cp, id, (list) => list.some((e) => e.type === "worker.started"), "worker.started", 120_000);
  const started = events.find((e) => e.type === "worker.started");
  return { id, taskId: String(started?.payload.task_id), pgid: started?.payload.handle?.pgid ?? null };
}

/** `POST /v1/goals/{id}/kill` (operator) or `POST /v1/kill` (admin) through the real HTTP plane. */
export const killByHttp = (rig: ChaosRig, goalId: string | null, key: string): Promise<HttpResult> =>
  post(rig, goalId === null ? "/v1/kill" : `/v1/goals/${goalId}/kill`, key, goalId === null ? rig.tokens.admin : rig.tokens.operator);

export const exitedEvents = async (rig: ChaosRig, goalId: string): Promise<Any[]> => allOf(await eventsOf(rig.cp, goalId), "worker.exited");

/** The Goal view through the store port. */
export const goalState = async (rig: ChaosRig, goalId: string): Promise<Any> => rig.cp.store.getGoal(goalId);
