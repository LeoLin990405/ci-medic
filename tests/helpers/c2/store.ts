// Entry points and per-case context for the C2 acceptance tests. The system under test is
// reached only through `src/infra/store/index.ts` (EventStoreFactory) and
// `src/shared-kernel/index.ts` (verifyChain), via importOrFail, so a missing entry fails inside
// the case. Every context loads the entry BEFORE touching Postgres, so on the baseline each case
// fails as `missing module`, never on the environment.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { importOrFail } from "../importOrFail.js";
import { createTestDb, dropTestDbs, migratedDb, type TestDb } from "./db.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Any = any;

export const C2_ENTRY = {
  store: "src/infra/store/index.ts",
  sharedKernel: "src/shared-kernel/index.ts",
} as const;

export const loadFactory = (): Promise<Any> => importOrFail(C2_ENTRY.store, "EventStoreFactory");
export const loadVerifyChain = (): Promise<Any> => importOrFail(C2_ENTRY.sharedKernel, "verifyChain");

/** Default per-case timeout for cases that use Postgres. */
export const DB_CASE_MS = 60_000;

export interface OpenOpts {
  hooks?: Record<string, (ctx: Any) => unknown>;
  tenant?: string;
  hostId?: string;
  dataDir?: string;
  appName?: string;
  databaseUrl?: string;
  migrationsDir?: string;
  maxRunningStartWorker?: number;
  knownSecrets?: string[];
  /** Skip `start()` (factory-level cases). */
  noStart?: boolean;
}

export interface Ctx {
  F: Any;
  db: TestDb;
  dataDir: string;
  store: Any;
  hooks: Record<string, (ctx: Any) => unknown>;
  /** Another store instance (own pool) on the same database and data directory. */
  open(o?: OpenOpts): Promise<Any>;
  /** `dispose()` then a new instance with the same options, started. */
  restart(s: Any, o?: OpenOpts): Promise<Any>;
  tmp(label: string): string;
}

/**
 * Configuration keys are tester assumptions (report QUESTION Q-C2-T-03): `database_url`,
 * `tenant_id`, `data_dir` (= CIMEDIC_DATA_DIR), `host_id`, `application_name`.
 */
export function storeConfig(db: Pick<TestDb, "appUrl">, o: OpenOpts & { dataDir: string }): Any {
  return {
    database_url: o.databaseUrl ?? db.appUrl,
    tenant_id: o.tenant ?? "default",
    data_dir: o.dataDir,
    host_id: o.hostId ?? "host-a",
    application_name: o.appName ?? "c2-test-store",
    max_running_start_worker: o.maxRunningStartWorker ?? 64,
    known_secrets: o.knownSecrets ?? [],
  };
}

/**
 * Test hooks of `options.hooks` (concurrency.md, plus the ones named in individual scenarios).
 * `afterKillStepCommit({kill_id, step})` is a tester assumption for "interrupt after a given
 * kill commit" (report QUESTION Q-C2-T-05).
 */
export const HOOK_NAMES = [
  "afterSeqAllocated", "beforeFenceCheck", "afterBulkheadCount", "afterAdmissionCount", "beforeCommandDone",
  "afterKillMemberCommit", "inAdvanceFn", "beforeCommit", "afterBlockerIdentified", "beforeArtifactRename",
  "afterArtifactRename", "afterKillStepCommit", "afterGlobalMembersSelected", "beforeBlobReclaim", "beforeCreateArtifactCheck", "idGen", "goalIdGen", "clockOverride",
] as const;

/** Stable hook functions that call whatever the case installed in `table` at call time. */
function dispatchers(table: Record<string, (ctx: Any) => unknown>): Record<string, (ctx: Any) => unknown> {
  const out: Record<string, (ctx: Any) => unknown> = {};
  for (const name of HOOK_NAMES) out[name] = name === "idGen" || name === "goalIdGen" || name === "clockOverride" ? (c: Any) => table[name]?.(c) : async (c: Any) => table[name]?.(c);
  return out;
}

/** Registers afterEach cleanup (stores, temp dirs, databases) and returns the context factory. */
export function useC2() {
  const stores: Any[] = [];
  const dirs: string[] = [];
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      try {
        await fn();
      } catch {
        // best effort
      }
    }
    for (const s of stores.splice(0)) {
      try {
        await s.dispose();
      } catch {
        // already disposed or never started
      }
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    await dropTestDbs().catch(() => undefined);
  });
  const tmp = (label: string) => {
    const d = mkdtempSync(join(tmpdir(), `c2-${label}-`));
    dirs.push(d);
    return d;
  };
  const openWith = async (F: Any, db: TestDb, base: OpenOpts & { dataDir: string }, o: OpenOpts = {}) => {
    const merged = { ...base, ...o };
    const options: Any = { hooks: dispatchers(o.hooks ?? base.hooks ?? {}) };
    if (merged.migrationsDir) options.migrationsDir = merged.migrationsDir;
    const s = F.create("postgres", storeConfig(db, merged), options);
    stores.push(s);
    if (!merged.noStart) await s.start();
    return s;
  };
  return {
    tmp,
    onCleanup: (fn: () => unknown) => cleanups.push(fn),
    /** Loads the factory, creates and migrates a database, opens and starts one store. */
    async setup(o: OpenOpts & { migrated?: boolean } = {}): Promise<Ctx> {
      const F = await loadFactory();
      const db = o.migrated === false ? await createTestDb() : await migratedDb();
      const dataDir = o.dataDir ?? tmp("data");
      const hooks: Record<string, (ctx: Any) => unknown> = { ...(o.hooks ?? {}) };
      const base = { ...o, hooks, dataDir };
      const store = await openWith(F, db, base);
      return {
        F,
        db,
        dataDir,
        store,
        hooks,
        open: (x: OpenOpts = {}) => openWith(F, db, base, x),
        restart: async (s: Any, x: OpenOpts = {}) => {
          await s.dispose();
          return openWith(F, db, base, x);
        },
        tmp,
      };
    },
    track(s: Any) {
      stores.push(s);
      return s;
    },
  };
}
