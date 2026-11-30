// R15-03: revokeLease must honour the caller signal on postgres and fake backends.
import { expect, it } from "vitest";
import { receivedDraft } from "../../helpers/c2/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const BASE = 1_700_000_000_000;

interface TestSignal {
  aborted: boolean;
  addEventListener(type: "abort", listener: () => void): void;
  removeEventListener(type: "abort", listener: () => void): void;
  abort(): void;
}

function makeSignal(preAborted = false): TestSignal {
  const listeners = new Set<() => void>();
  return {
    aborted: preAborted,
    addEventListener(_type: "abort", listener: () => void): void { listeners.add(listener); },
    removeEventListener(_type: "abort", listener: () => void): void { listeners.delete(listener); },
    abort(): void {
      this.aborted = true;
      for (const listener of [...listeners]) listener();
    },
  };
}

type Held = { client: Session; release(): void };

class Session {
  readonly sql: string[] = [];
  constructor(readonly name: string) {}
  async connect(): Promise<void> {}
  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 7 }] };
    if (sql.includes("UPDATE goal_leases") && sql.includes("epoch = epoch + 1")) {
      return new Promise<{ rows: Record<string, unknown>[] }>(() => undefined);
    }
    if (sql.includes("INSERT INTO goals") || sql.includes("INSERT INTO goal_leases")) {
      return { rows: [{ id: GOAL, epoch: 1 }] };
    }
    return { rows: [{ epoch: 1 }] };
  }
  async end(): Promise<void> {}
}

interface PgStore {
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number }>;
  revokeLease(goalId: string, holder: string, epoch: number, opts?: { signal?: TestSignal }): Promise<{ epoch: number }>;
}

function leaseOf(bypass: Session[]): (kind: string) => Promise<Held> {
  const free = [...bypass];
  const waiters: Array<(client: Session) => void> = [];
  return () => new Promise((resolve) => {
    const give = (client: Session): void => {
      let released = false;
      resolve({
        client,
        release() {
          if (released) return;
          released = true;
          const next = waiters.shift();
          if (next !== undefined) next(client);
          else free.push(client);
        },
      });
    };
    const next = free.pop();
    if (next !== undefined) give(next);
    else waiters.push(give);
  });
}

async function openPostgres(): Promise<{ store: PgStore; bypass: Session[] }> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Session, config: unknown, hooks: undefined, listen: undefined, lane?: { lease: (kind: string) => Promise<Held> }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const bypass = [new Session("b0"), new Session("b1")];
  const store = {} as PgStore;
  bindPostgres(store, new Session("main"), { tenant_id: "default", data_dir: tmp("r15-03-pg"), host_id: "host-a" }, undefined, undefined, { lease: leaseOf(bypass) });
  return { store, bypass };
}

interface FakeStore {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: { id: string } }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number }>;
  revokeLease(goalId: string, holder: string, epoch: number, opts?: { signal?: TestSignal }): Promise<{ epoch: number }>;
}

async function openFake(): Promise<FakeStore> {
  const EventStoreFactory = await importOrFail<{ create(kind: string, config: unknown): FakeStore }>("src/infra/store/index.ts", "EventStoreFactory");
  const store = EventStoreFactory.create("fake", {
    clock: { now: () => BASE },
    host_id: "h1",
    tenant_id: "default",
    known_secrets: [],
    data_dir: tmp("r15-03-fake"),
  });
  await store.start();
  return store;
}

async function leasedFake(): Promise<{ store: FakeStore; goalId: string; epoch: number }> {
  const store = await openFake();
  const created = await store.createGoal({ draft: receivedDraft({ externalRef: "r15-03" }) }, { max_active: 4 });
  const goalId = created.goal.id;
  const { epoch } = await store.acquireLease(goalId, "holder", 60_000);
  return { store, goalId, epoch };
}

it("R15-03 postgres pre-aborted revokeLease rejects Aborted and issues no UPDATE", async () => {
  const { store, bypass } = await openPostgres();
  const signal = makeSignal(true);
  await expect(store.revokeLease(GOAL, "holder", 1, { signal })).rejects.toMatchObject({ name: "Aborted" });
  expect(bypass.every((client) => !client.sql.some((sql) => sql.includes("UPDATE goal_leases")))).toBe(true);
});

it("R15-03 postgres abort while bypass UPDATE is queued rejects Aborted without a second UPDATE", async () => {
  const bindPostgres = await importOrFail<
    (
      store: PgStore,
      client: Session,
      config: unknown,
      hooks: undefined,
      listen: undefined,
      lane?: { checkout: () => Promise<GatedSession> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  let releaseUpdate!: () => void;
  const firstUpdate = new Promise<void>((resolve) => { releaseUpdate = resolve; });
  const updates = { n: 0 };
  const sql: string[] = [];
  const client = new GatedSession(sql, updates, firstUpdate);
  let busy = false;
  const waiters: Array<() => void> = [];
  const checkout = (): Promise<GatedSession> => new Promise((resolve) => {
    const give = (): void => {
      busy = true;
      resolve(client);
    };
    if (!busy) give();
    else waiters.push(give);
  });
  const releaseCheckout = (): void => {
    busy = false;
    const next = waiters.shift();
    if (next !== undefined) next();
  };
  const store = {} as PgStore;
  bindPostgres(store, new Session("main"), { tenant_id: "default", data_dir: tmp("r15-03-queue"), host_id: "host-a" }, undefined, undefined, { checkout });
  const first = store.revokeLease(GOAL, "holder", 1);
  const firstSeen = first.then(() => "done" as const, (error: unknown) => error);
  let secondSeen: Promise<unknown> = Promise.resolve();
  try {
    for (let attempt = 0; attempt < 200 && updates.n < 1; attempt += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    expect(updates.n).toBe(1);
    const signal = makeSignal();
    const second = store.revokeLease(GOAL, "holder", 1, { signal });
    secondSeen = second.then(() => "resolved" as const, (error: unknown) => error);
    for (let attempt = 0; attempt < 200 && waiters.length < 1; attempt += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    expect(waiters.length).toBe(1);
    const started = performance.now();
    signal.abort();
    const outcome = await Promise.race([
      secondSeen,
      new Promise<string>((resolve) => { setTimeout(() => { resolve("slow"); }, 250); }),
    ]);
    expect(outcome).toMatchObject({ name: "Aborted" });
    expect(performance.now() - started).toBeLessThan(200);
    const revokes = sql.filter((line) => line.includes("UPDATE goal_leases"));
    expect(revokes).toHaveLength(1);
    releaseUpdate();
    await first;
    releaseCheckout();
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    expect(updates.n).toBe(1);
    expect(sql.filter((line) => line.includes("UPDATE goal_leases"))).toHaveLength(1);
  } finally {
    releaseUpdate();
    releaseCheckout();
    await firstSeen;
    await secondSeen;
  }
});

class GatedSession {
  constructor(
    private readonly sql: string[],
    private readonly updates: { n: number },
    private readonly firstUpdate: Promise<void>,
  ) {}

  async connect(): Promise<void> {}

  async query(text: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(text);
    if (text.includes("pg_backend_pid")) return { rows: [{ pid: 7 }] };
    if (text.includes("UPDATE goal_leases") && text.includes("epoch = epoch + 1")) {
      this.updates.n += 1;
      if (this.updates.n === 1) await this.firstUpdate;
      return { rows: [{ epoch: 2 }] };
    }
    return { rows: [{ epoch: 1 }] };
  }

  async end(): Promise<void> {}
}

it("R15-03 fake pre-aborted revokeLease rejects Aborted without bumping epoch", async () => {
  const { store, goalId, epoch } = await leasedFake();
  const signal = makeSignal(true);
  await expect(store.revokeLease(goalId, "holder", epoch, { signal })).rejects.toMatchObject({ name: "Aborted" });
  const next = await store.revokeLease(goalId, "holder", epoch);
  expect(next.epoch).toBe(epoch + 1);
});