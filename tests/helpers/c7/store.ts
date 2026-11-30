// The C2 store for a case: created through `EventStoreFactory` (kinds `postgres`, `fake`) and
// wrapped by a counting proxy. The wrapper is the specs' 「计数存储」 (counts every call per method)
// and the place where store faults are injected (C7-API-11a: a store fake that throws, hangs or
// leaks; C7-AUD-02a: `recordOperatorAction` that throws; C7-KILL-02b: a member that fails).
import { existsSync } from "node:fs";
import { importOrFail } from "../importOrFail.js";
import { repoPath } from "../repo.js";
import { eventStoreFactory } from "./entries.js";
import type { TestDatabase } from "./pg.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Replaces a store method for one case: receives the bound original, the call arguments and the raw store. */
export type FaultFn = (original: (...args: Any[]) => Any, args: Any[], store: Any) => Any;

export interface WrappedStore {
  /** Hand this to the control plane. */
  store: Any;
  /** The untouched C2 store. */
  raw: Any;
  /** Calls per method name since creation or the last `resetCounts()`. */
  counts(): Record<string, number>;
  resetCounts(): void;
  setFault(method: string | "*", fault: FaultFn | null): void;
  clearFaults(): void;
  dispose(): Promise<void>;
}

/** Lifecycle methods that are not business-data access (excluded from 「业务数据」 counts). */
export const STORE_LIFECYCLE: ReadonlySet<string> = new Set(["start", "dispose"]);

export function wrapStore(raw: Any, faults: Record<string, FaultFn> = {}): WrappedStore {
  let counts: Record<string, number> = {};
  const store = new Proxy(raw, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      const name = String(prop);
      return function wrapped(this: unknown, ...args: Any[]): Any {
        counts[name] = (counts[name] ?? 0) + 1;
        const fault = faults[name] ?? faults["*"];
        if (fault) return fault(value.bind(target), args, target);
        return value.apply(target, args);
      };
    },
  });
  return {
    store,
    raw,
    counts: () => ({ ...counts }),
    resetCounts: () => {
      counts = {};
    },
    setFault: (method, fault) => {
      if (fault) faults[method] = fault;
      else delete faults[method];
    },
    clearFaults: () => {
      for (const key of Object.keys(faults)) delete faults[key];
    },
    dispose: async () => {
      const dispose = raw.dispose;
      if (typeof dispose === "function") await dispose.call(raw);
    },
  };
}

const withDatabase = (config: Any, url: string): Any =>
  JSON.parse(JSON.stringify(config), (_key, value) => (typeof value === "string" && /^postgres(ql)?:\/\//.test(value) ? url : value));

/** `EventStoreFactory.create(kind, config, {hooks})` with a valid config for `db`, then `start()`. */
export async function createStore(
  db: TestDatabase,
  opts: { kind?: "postgres" | "fake"; hooks?: Record<string, Any>; faults?: Record<string, FaultFn>; dataDir?: string; unreferencedMaxBytes?: number; leaseMs?: number } = {},
): Promise<WrappedStore> {
  const factory = await eventStoreFactory();
  const kind = opts.kind ?? "postgres";
  const example = typeof factory.exampleConfig === "function" ? factory.exampleConfig(kind) : undefined;
  const config = example ? withDatabase(example, db.appUrl) : { database_url: db.appUrl };
  if (opts.dataDir !== undefined) config.data_dir = opts.dataDir;
  if (opts.unreferencedMaxBytes !== undefined) config.unreferenced_limit_bytes = opts.unreferencedMaxBytes;
  const created = opts.hooks ? await factory.create(kind, config, { hooks: opts.hooks }) : await factory.create(kind, config);
  const wrapped = wrapStore(created, opts.faults ?? {});
  await wrapped.store.start();
  if (kind === "postgres" && opts.leaseMs !== undefined) {
    if (!Number.isSafeInteger(opts.leaseMs) || opts.leaseMs < 1 || opts.leaseMs > 60_000) {
      throw new Error("invalid test blob lease duration");
    }
    const admin = await db.admin();
    try {
      await admin.query(`CREATE OR REPLACE FUNCTION c7_test_bound_blob_lease() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.leased_until := clock_timestamp() + interval '${opts.leaseMs} milliseconds'; RETURN NEW; END $$; DROP TRIGGER IF EXISTS c7_test_short_blob_lease ON blob_leases; CREATE TRIGGER c7_test_short_blob_lease BEFORE INSERT OR UPDATE OF leased_until ON blob_leases FOR EACH ROW EXECUTE FUNCTION c7_test_bound_blob_lease()`);
    } finally {
      await admin.close();
    }
  }
  return wrapped;
}

/** A C2 store error instance (`StoreUnavailable`, `InvalidEvent`, `IdempotencyConflict`, …). */
export async function storeError(name: string, props: Record<string, unknown> = {}): Promise<Error> {
  for (const file of ["src/infra/index.ts", "src/infra/store/factory.ts", "src/orchestration/index.ts"]) {
    if (!existsSync(repoPath(file))) continue;
    try {
      const Cls = await importOrFail(file, name);
      return Object.assign(new Cls(name), props) as Error;
    } catch {
      // not exported from this module: try the next candidate
    }
  }
  return Object.assign(new Error(name), { name, ...props });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Fault: the method throws `name` on every call. */
export const throws = (name: string, props: Record<string, unknown> = {}): FaultFn => {
  let cached: Promise<Error> | null = null;
  return () => {
    cached ??= storeError(name, props);
    return cached.then((err) => {
      throw err;
    });
  };
};

/** Fault: the method hangs (never settles, or `ms` at most) before delegating. */
export const hangs = (ms = 3_600_000): FaultFn => async (original, args) => {
  await sleep(ms);
  return original(...args);
};

/** Fault: the method delegates only after `ms`. */
export const delays = (ms: number): FaultFn => async (original, args) => {
  await sleep(ms);
  return original(...args);
};

/** Fault: the method throws `err` (any value, e.g. a leaking Error with a stack). */
export const throwsValue = (err: unknown): FaultFn => () => {
  throw err;
};
