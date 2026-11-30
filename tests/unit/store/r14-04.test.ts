// R14-04: a caller abort must reach BEGIN itself. The non-stop claim path
// (after reap) and assertCommandLive({lock:true}) enter tx() from the
// serialized lane; when BEGIN is half-open, aborting the signal must reject
// with Aborted immediately — not wait out the BEGIN budget for
// StoreUnavailable — and no write may be issued.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const OUTBOX = "o_01JD00000000000000000000B1";
const TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

type Rows = Record<string, unknown>[];

class Session {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  destroyed = 0;
  private readonly listeners = new Map<string, () => void>();

  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  end(): Promise<void> {
    this.listeners.get("end")?.();
    return Promise.resolve();
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    // Half-open BEGIN: the server never answers.
    if (sql === "BEGIN") return new Promise<{ rows: Rows }>(() => undefined);
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 7 }] };
    return { rows: [] };
  }
}

interface TestSignal {
  aborted: boolean;
  addEventListener(type: "abort", listener: () => void): void;
  removeEventListener(type: "abort", listener: () => void): void;
  abort(): void;
}

function makeSignal(): TestSignal {
  const listeners = new Set<() => void>();
  return {
    aborted: false,
    addEventListener(_type: "abort", listener: () => void): void { listeners.add(listener); },
    removeEventListener(_type: "abort", listener: () => void): void { listeners.delete(listener); },
    abort(): void {
      this.aborted = true;
      for (const listener of [...listeners]) listener();
    },
  };
}

interface PgStore {
  claimCommands(
    query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number },
    opts?: { signal?: TestSignal },
  ): Promise<unknown[]>;
  assertCommandLive(
    outboxId: string,
    token: string,
    opts?: { lock?: boolean; signal?: TestSignal },
  ): Promise<{ live: boolean }>;
}

async function open(): Promise<{ store: PgStore; session: Session }> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Session, config: unknown, hooks: undefined, listen: undefined, lane: undefined) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const session = new Session();
  const store = {} as PgStore;
  bindPostgres(store, session, {
    tenant_id: "default", data_dir: tmp("r14-04"), host_id: "host-a",
  }, undefined, undefined, undefined);
  return { store, session };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function until(check: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(5);
}

async function take(pending: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending.then((value: unknown) => value, (error: unknown) => error),
    new Promise<string>((resolve) => { timer = setTimeout(() => resolve("slow"), ms); }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

function writes(session: Session): Array<{ sql: string }> {
  return session.calls.filter((call) => /^(UPDATE|INSERT|DELETE)/.test(call.sql));
}

it("R14-04 aborting a non-stop claim whose BEGIN never answers is Aborted with no writes", async () => {
  const { store, session } = await open();
  const signal = makeSignal();
  const pending = store.claimCommands({
    holder: "host-a", kinds: ["start_worker"], limit: 1, lease_ms: 45_000,
  }, { signal });
  await until(() => session.calls.some((call) => call.sql === "BEGIN"), 1000);
  expect(session.calls.some((call) => call.sql === "BEGIN")).toBe(true);
  signal.abort();
  const outcome = await take(pending, 400);
  expect(outcome).not.toBe("slow");
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(writes(session)).toHaveLength(0);
});

it("R14-04 aborting assertCommandLive({lock:true}) whose BEGIN never answers is Aborted with no writes", async () => {
  const { store, session } = await open();
  const signal = makeSignal();
  const pending = store.assertCommandLive(OUTBOX, TOKEN, { lock: true, signal });
  await until(() => session.calls.some((call) => call.sql === "BEGIN"), 1000);
  expect(session.calls.some((call) => call.sql === "BEGIN")).toBe(true);
  signal.abort();
  const outcome = await take(pending, 400);
  expect(outcome).not.toBe("slow");
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(writes(session)).toHaveLength(0);
});
