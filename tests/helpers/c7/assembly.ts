// The C7a test assembly (specs/http-api.md, line 3): the real HTTP control plane on a random
// 127.0.0.1 port over a C2 store, with fake telemetry, optionally C4's Scheduler and Dispatcher
// with C4's fake executors and C5's scripted runtime.
//
// `createControlPlane(options)` is the assumed test-only composition entry of the Control context
// (recommended `src/control/testing.ts`, the C1/C6 pattern). Its options are exactly what the C7a
// scenarios need to inject or observe: the host environment, the store, hook functions, the
// constant-time compare function, which loops run, executor plans, ports and test-only settings.
// The complete contract is QUESTION Q-A1 in the tester T2 report.
import { afterEach } from "vitest";
import type { EnvTokens } from "../builders.js";
import { synth } from "../synth.js";
import { c7HostEnv, c7Tokens } from "./harness.js";
import { testing } from "./entries.js";
import { createTestDatabase, type PgClient, type TestDatabase } from "./pg.js";
import { createStore, type WrappedStore } from "./store.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export type CompareFn = (a: Uint8Array, b: Uint8Array) => boolean;

export interface WorkerContext {
  goalId: string;
  taskId: string;
  fixture: string;
  scenario: string;
  attempt: number;
}

export interface WorkerBehaviour {
  /**
   * `cooperative`: exits on SIGTERM; `stubborn`: ignores SIGTERM; `hang`: never exits on its own but
   * answers SIGTERM; `abandon_after_intent`: persists the spawn intent and then abandons its claim,
   * as an executor that crashed between `beginSpawn` and the launch would (C7-KILL-03a [intent-crashed]).
   */
  mode: "cooperative" | "stubborn" | "hang" | "abandon_after_intent";
  exitCode?: number;
  /** Lines the fake Worker emits, one `worker.output` event each. */
  output?: string[];
  /** `scenario-patch` (default): the Worker applies the scenario's mock patch, in scope; `none`: no change. */
  diff?: "scenario-patch" | "none";
}

export interface ReviewContext {
  goalId: string;
  taskId: string;
  targetTaskIds: string[];
}

export interface ReviewBehaviour {
  result: "passed" | "checks_failed" | "cancelled";
  failed?: string[];
  /** Stay claimed until stopped (a running review). */
  hold?: boolean;
}

export interface StopContext {
  taskId: string;
  reason: "kill" | "timeout" | "stop";
}

export interface StopBehaviour {
  /** `succeed`; `fail_once`: the first attempt fails with a retry; `permanent_error`: every attempt fails for good; `dead_once`: the first attempt ends `dead`, later ones succeed. */
  result: "succeed" | "fail_once" | "permanent_error" | "dead_once";
}

export interface ControlPlaneOptions {
  /** Host environment (C1-CFG-01 keys). `DATABASE_URL`, the three tokens and `CIMEDIC_DATA_DIR` are filled in when absent. */
  env: Record<string, string>;
  dataDir: string;
  tokens?: EnvTokens;
  /** A fresh database is created per control plane unless given. */
  db?: TestDatabase;
  /** No database at all: the store is a fake and `DATABASE_URL` is a syntactically valid placeholder. */
  noDatabase?: boolean;
  /** Use the owner-level URL as `DATABASE_URL` (C7-API-10a [append-only]); needs `startupChecks: "skip"`. */
  runAsOwner?: boolean;
  /** A C2 store, already started; the default is the `postgres` kind on `db`. */
  store?: WrappedStore;
  /** In-process C7 hook functions (HOOK names in hooks.ts). */
  hooks?: Record<string, Any>;
  /** The constant-time comparison used by authentication (C7-API-02a counts its calls). */
  compare?: CompareFn;
  /** C4 loops started with the control plane; `startScheduler()` / `startDispatcher()` start them later. */
  loops?: { scheduler?: boolean; dispatcher?: boolean };
  /** Executor plans for C4's fake executors; a plan returning `undefined` keeps the scenario's scripted behaviour. */
  workerPlan?: (ctx: WorkerContext) => WorkerBehaviour | undefined;
  reviewPlan?: (ctx: ReviewContext) => ReviewBehaviour | undefined;
  stopPlan?: (ctx: StopContext) => StopBehaviour | undefined;
  /** `skip` lets the control plane come up in a state production refuses at start-up (C7-API-10a). */
  startupChecks?: "enforce" | "skip";
  /** Injected ports (C7-API-10a, C7-API-12a [no-preflight]). */
  ports?: { sandbox?: unknown; flags?: unknown; preflight?: unknown; agentRuntime?: unknown };
  /** Hooks of C2's store factory (`options.hooks`), e.g. `afterKillMemberCommit`. */
  storeHooks?: Record<string, Any>;
  /** Applied as if read from the trusted manifest's `limits_override` (NODE_ENV=test only). */
  limitsOverride?: Record<string, number>;
  /**
   * The C6 mock Worker for every Goal (C7b): one fixed `mode` (`patch`, `hang_ignore_term`), or
   * `modes`, the mode of each successive Worker start in order. The default is C4's fake
   * executors following the scenario.
   */
  mockWorker?: { mode: string } | { modes: string[] };
  /** Use C6's production executor with its local supervised mock Worker process. */
  realMockWorker?: boolean;
  /** Blob lease and unreferenced-byte cap of the test assembly (C7-API-06a, C7-API-07a). */
  blob?: { leaseMs: number; unreferencedMaxBytes: number };
}

export interface ControlPlane {
  baseUrl: string;
  /** The store the control plane uses (possibly wrapped). */
  store: Any;
  /** The counting wrapper around that store: `counts()`, `resetCounts()`, `setFault()`. */
  counter: WrappedStore;
  db: TestDatabase;
  dataDir: string;
  env: Record<string, string>;
  /** Flushed log lines in the C1-LOG-01 shape. */
  logs(): Promise<Any[]>;
  /** Ended spans of the fake telemetry. */
  spans(): Any[];
  startScheduler(): Promise<void>;
  stopScheduler(): Promise<void>;
  startDispatcher(): Promise<void>;
  stopDispatcher(): Promise<void>;
  /** Runs blob reclamation once (C7-API-06a, C7-API-07a: 「触发一次回收」). */
  reclaim(): Promise<void>;
  hostTicks(): { scheduler: number; dispatcher: number };
  /** A fresh owner-level connection for direct SQL. */
  admin(): Promise<PgClient>;
  close(): Promise<void>;
}

const open: ControlPlane[] = [];
afterEach(async () => {
  for (const cp of open.splice(0)) {
    try {
      await cp.close();
    } catch {
      // already closed by the case
    }
  }
});

/** Resolves the test-only composition entry; on a baseline without it every case fails here, before any database or process is touched. */
export const requireAssembly = (): Promise<Any> => testing("control", "createControlPlane");

/** A `TestDatabase` that touches no Postgres: for cases whose store is the in-memory fake. */
export function placeholderDatabase(): TestDatabase {
  // Assembled at run time like C1's builders, so no credential-shaped literal is ever committed.
  const url = `postgres://app:${synth.token("c7-placeholder-db", 16)}@127.0.0.1:1/cimedic`;
  return {
    name: "none",
    adminUrl: url,
    appUrl: url,
    admin: () => Promise.reject(new Error("no database in this case")),
    drop: () => Promise.resolve(),
  };
}

const missingFakeStore = (): never => {
  throw new Error("noDatabase needs an injected fake store (createStore(db, { kind: \"fake\" }))");
};

export async function startControlPlane(opts: ControlPlaneOptions): Promise<ControlPlane> {
  const createControlPlane = await requireAssembly();
  const db = opts.db ?? (opts.noDatabase ? placeholderDatabase() : await createTestDatabase("cp"));
  const env: Record<string, string> = {
    NODE_ENV: "test",
    ...c7HostEnv(opts.tokens ?? c7Tokens(), opts.runAsOwner ? db.adminUrl : db.appUrl),
    ...opts.env,
    CIMEDIC_DATA_DIR: opts.dataDir,
  };
  const store = opts.store ?? (opts.noDatabase ? missingFakeStore() : await createStore(db, {
    hooks: opts.storeHooks,
    dataDir: opts.dataDir,
    unreferencedMaxBytes: opts.blob?.unreferencedMaxBytes,
    leaseMs: opts.blob?.leaseMs,
  }));
  const handle: Any = await createControlPlane({
    env,
    dataDir: opts.dataDir,
    store: store.store,
    hooks: opts.hooks,
    compare: opts.compare,
    loops: { scheduler: opts.loops?.scheduler ?? false, dispatcher: opts.loops?.dispatcher ?? false },
    workerPlan: opts.workerPlan,
    reviewPlan: opts.reviewPlan,
    stopPlan: opts.stopPlan,
    startupChecks: opts.startupChecks ?? "enforce",
    ports: opts.ports,
    limitsOverride: opts.limitsOverride,
    mockWorker: opts.mockWorker,
    realMockWorker: opts.realMockWorker,
    blob: opts.blob,
  });
  if (!handle || typeof handle.baseUrl !== "string") throw new Error("createControlPlane returned no baseUrl");
  let closed = false;
  const cp: ControlPlane = {
    baseUrl: handle.baseUrl,
    store: store.store,
    counter: store,
    db,
    dataDir: opts.dataDir,
    env,
    logs: () => Promise.resolve(handle.logs()).then((lines: Any) => lines ?? []),
    spans: () => handle.spans() ?? [],
    startScheduler: async () => handle.startScheduler(),
    stopScheduler: async () => handle.stopScheduler(),
    startDispatcher: async () => handle.startDispatcher(),
    stopDispatcher: async () => handle.stopDispatcher(),
    reclaim: async () => handle.reclaim(),
    hostTicks: () => handle.ticks(),
    admin: () => db.admin(),
    close: async () => {
      if (closed) return;
      closed = true;
      const i = open.indexOf(cp);
      if (i >= 0) open.splice(i, 1);
      try {
        await handle.close();
      } finally {
        await store.dispose().catch(() => undefined);
        if (!opts.db) await db.drop().catch(() => undefined);
      }
    },
  };
  open.push(cp);
  return cp;
}
