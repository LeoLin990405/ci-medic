// R9-02: createGoal must abort while blocked on the admission lock, and the
// admission count hook runs only after the active-goal count.
import { expect, it } from "vitest";
import { receivedDraft } from "../../helpers/c2/builders.js";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

interface Held {
  client: TxClient;
  release(reason?: unknown): void;
}

type Kind = "general" | "bypass" | "stop" | "cancel";

interface PgStore {
  createGoal(
    input: { draft: Record<string, unknown> },
    limits: { max_active: number },
    opts?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

interface FakeStore {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(
    input: { draft: Record<string, unknown> },
    limits: { max_active: number },
    opts?: { signal?: { aborted: boolean } },
  ): Promise<{ created: boolean; goal: Record<string, unknown> }>;
}

class TxClient {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Rows | Promise<Rows | undefined> | undefined = () => undefined;
  private readonly listeners = new Map<string, () => void>();

  constructor(readonly name: string, readonly pid: number) {}

  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  async end(): Promise<void> {
    this.listeners.get("end")?.();
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: this.pid }] };
    if (sql.includes("clock_timestamp")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    return { rows: [] };
  }
}

function draft(ref: string): Record<string, unknown> {
  return receivedDraft({ externalRef: ref }) as Record<string, unknown>;
}

function blockedQuery(): { pending: Promise<Rows>; fail(): void } {
  let fail: (error: Error) => void = () => undefined;
  const pending = new Promise<Rows>((_resolve, reject) => {
    fail = reject;
  });
  void pending.catch(() => undefined);
  return {
    pending,
    fail() {
      fail(new Error("canceling statement due to user request"));
    },
  };
}

async function until(ready: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (ready()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error(label);
}

async function take(pending: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending.then(() => "committed", (error: unknown) => error),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("slow"), ms);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

async function openPg(
  clients: TxClient[],
  cancel: TxClient,
  hooks: { afterAdmissionCount?: () => Promise<void> | void },
): Promise<PgStore> {
  const createLeasePool = await importOrFail<
    (list: readonly TxClient[]) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const general = createLeasePool(clients);
  const cancelPool = createLeasePool([cancel]);
  const bindPostgres = await importOrFail<
    (
      store: PgStore,
      client: TxClient,
      config: unknown,
      hooks: typeof hooks,
      listen: undefined,
      lane: { lease: (kind: Kind) => Promise<Held> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  bindPostgres(store, new TxClient("main", 1), {
    tenant_id: "default", data_dir: tmp("r9-b02"), host_id: "host-a",
  }, hooks, undefined, {
    lease: (kind) => (kind === "cancel" || kind === "bypass" ? cancelPool() : general()),
  });
  return store;
}

async function openFake(hooks: {
  afterAdmissionCount?: () => Promise<void> | void;
  beforeCreateArtifactCheck?: () => Promise<void> | void;
}): Promise<FakeStore> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown, options?: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", {
    clock: { now: () => Date.parse("2026-11-28T00:00:00.000Z") },
  }, { hooks });
  await store.start();
  return store;
}

it("R9-02 createGoal aborted on the admission lock writes nothing within 500ms", async () => {
  const holder = new TxClient("holder", 11);
  const waiter = new TxClient("waiter", 22);
  const cancel = new TxClient("cancel", 7);
  const blocked = blockedQuery();
  let holderInside = false;
  let releaseHolder: (error?: Error) => void = () => undefined;
  const gate = new Promise<void>((resolve, reject) => {
    releaseHolder = (error) => {
      if (error === undefined) resolve();
      else reject(error);
    };
  });
  const arm = (client: TxClient): void => {
    client.handler = (sql) => {
      if (sql.includes("pg_advisory_xact_lock")) {
        if (holderInside) return blocked.pending;
        return [];
      }
      return undefined;
    };
  };
  arm(holder);
  arm(waiter);
  cancel.handler = (sql) => {
    if (!sql.includes("pg_cancel_backend")) return [];
    blocked.fail();
    return [{ cancelled: true }];
  };
  const store = await openPg([waiter, holder], cancel, {
    afterAdmissionCount() {
      holderInside = true;
      return gate;
    },
  });
  const held = store.createGoal({ draft: draft("hold-r9") }, { max_active: 4 });
  void held.catch(() => undefined);
  try {
    await until(() => holderInside, "holder did not reach the admission hook");
    const controller = new AbortController();
    const pending = store.createGoal({ draft: draft("wait-r9") }, { max_active: 4 }, { signal: controller.signal });
    await until(() => waiter.calls.some((call) => call.sql.includes("pg_advisory_xact_lock"))
      || holder.calls.filter((call) => call.sql.includes("pg_advisory_xact_lock")).length > 1, "waiter did not block on the admission lock");
    const mark = performance.now();
    controller.abort();
    const outcome = await take(pending, 490);
    expect(outcome).toMatchObject({ name: "Aborted" });
    expect(performance.now() - mark).toBeLessThan(500);
    const blockedClient = waiter.calls.some((call) => call.sql.includes("pg_advisory_xact_lock")) ? waiter : holder;
    expect(blockedClient.calls.some((call) => call.sql.includes("INSERT"))).toBe(false);
    expect(blockedClient.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
    expect(blockedClient.calls.some((call) => call.sql === "COMMIT")).toBe(false);
    expect(cancel.calls.some((call) => call.sql.includes("pg_cancel_backend") && call.params[0] === blockedClient.pid)).toBe(true);
  } finally {
    releaseHolder(new Error("stop holder"));
    await held.catch(() => undefined);
  }
});

it("R9-02 afterAdmissionCount runs after the active-goal count", async () => {
  const client = new TxClient("only", 11);
  const cancel = new TxClient("cancel", 7);
  let countSeen = false;
  client.handler = (sql) => {
    if (sql.includes("pg_advisory_xact_lock")) return [];
    if (sql.includes("count(*)")) return [{ n: 0 }];
    return undefined;
  };
  const store = await openPg([client], cancel, {
    afterAdmissionCount() {
      countSeen = client.calls.some((call) => call.sql.includes("count(*)"));
      throw new Error("stop after hook");
    },
  });
  await expect(store.createGoal({ draft: draft("count-r9") }, { max_active: 4 })).rejects.toThrow(/stop after hook/);
  expect(countSeen).toBe(true);
});

it("R9-02 fake createGoal honors an abort the admission mutex does not see", async () => {
  // Mutex.acquire already rejects a signal that is aborted while waiting.
  // This signal stays false for that check and is true only for a check
  // made by createGoal itself, after the admission hook has returned.
  const signal = {
    get aborted(): boolean {
      const stack = new Error().stack ?? "";
      if (/\b(?:acquire|afterAdmissionCount|beforeCreateArtifactCheck)\b/.test(stack)) return false;
      return /\bcreateGoal\b/.test(stack);
    },
  };
  const store = await openFake({});
  try {
    await expect(store.createGoal({ draft: draft("fake-abort") }, { max_active: 4 }, { signal }))
      .rejects.toMatchObject({ name: "Aborted" });
    const replay = await store.createGoal({ draft: draft("fake-abort") }, { max_active: 4 });
    expect(replay.created).toBe(true);
  } finally {
    await store.dispose();
  }
});
