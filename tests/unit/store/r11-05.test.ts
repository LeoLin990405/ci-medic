// R11-05: detachListen must remove only C2's own registered callbacks, by
// exact reference. The base client error handler (registered by open() before
// bind) stays attached until close completes, so a late async driver 'error'
// during teardown never crashes the host as an unhandled EventEmitter error.
// A failed first LISTEN reaches the caller as StoreUnavailable, never as the
// raw driver error.
import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";

type Rows = Record<string, unknown>[];

class EmitterListen extends EventEmitter {
  readonly sql: string[] = [];
  refuseListen = false;

  async connect(): Promise<void> {
    return undefined;
  }

  async query(sql: string): Promise<{ rows: Rows }> {
    this.sql.push(sql);
    if (sql.startsWith("LISTEN") && this.refuseListen) {
      this.refuseListen = false;
      throw new Error("driver boom: connection terminated unexpectedly");
    }
    return { rows: [] };
  }

  async end(): Promise<void> {
    return undefined;
  }

  receive(channel: string, payload: string): void {
    this.emit("notification", { channel, payload });
  }
}

interface Store {
  subscribe(channel: "goal_events" | "commands_ready", onSignal: (goalId?: string) => void): Promise<() => void>;
}

async function bind(
  first: EmitterListen,
  factory: () => EmitterListen,
): Promise<Store> {
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: { query(sql: string): Promise<{ rows: Rows }> },
      config: unknown,
      hooks: undefined,
      listen: EmitterListen,
      lane: undefined,
      host: { factory: () => EmitterListen },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, { async query() { return { rows: [] }; } }, {
    tenant_id: "default", data_dir: tmp("r11-05"), host_id: "host-a",
  }, undefined, first, undefined, { factory });
  return store;
}

async function until(ready: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (ready()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error(label);
}

it("R11-05 detach removes only C2's callbacks and a late async error stays handled by the base handler", async () => {
  const created: EmitterListen[] = [];
  const factory = (): EmitterListen => {
    const probe = new EmitterListen();
    created.push(probe);
    return probe;
  };
  const first = new EmitterListen();
  // open() registers the base error handler before bindPostgres ever sees the
  // client. It must survive detachListen.
  const baseErrors: unknown[] = [];
  first.on("error", (error: unknown) => {
    baseErrors.push(error);
  });
  const store = await bind(first, factory);
  const seen: Array<string | undefined> = [];
  const unsubscribe = await store.subscribe("goal_events", (goalId) => {
    seen.push(goalId);
  });
  expect(first.listenerCount("notification")).toBe(1);
  expect(first.listenerCount("error")).toBe(2);

  // The listen socket dies; recovery hands over to a fresh client and detaches
  // the old one while its close is still in flight.
  first.emit("end");
  await until(() => created[0]?.sql.includes("LISTEN commands_ready") === true, "no replacement listened");
  await until(() => first.listenerCount("notification") === 0, "C2's notification callback was not removed");

  // Only C2's own callbacks are gone; the base error handler is still attached.
  expect(first.listenerCount("notification")).toBe(0);
  expect(first.listenerCount("end")).toBe(0);
  expect(first.listenerCount("error")).toBe(1);

  // A late async driver error during close must not crash the host.
  expect(() => first.emit("error", new Error("late driver error"))).not.toThrow();
  expect(baseErrors).toHaveLength(1);

  // The replacement still delivers this tenant's notifications.
  unsubscribe();
  const replacement = created[0];
  const seen2: Array<string | undefined> = [];
  await store.subscribe("goal_events", (goalId) => {
    seen2.push(goalId);
  });
  replacement?.receive("goal_events", `default\t${GOAL}`);
  expect(seen2).toEqual([GOAL]);
  expect(seen).toEqual([]);
});

it("R11-05 a failed first LISTEN rejects as StoreUnavailable without the raw driver text", async () => {
  const created: EmitterListen[] = [];
  const factory = (): EmitterListen => {
    const probe = new EmitterListen();
    created.push(probe);
    return probe;
  };
  const first = new EmitterListen();
  first.refuseListen = true;
  const store = await bind(first, factory);
  let caught: unknown;
  try {
    await store.subscribe("goal_events", () => undefined);
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ name: "StoreUnavailable", code: "StoreUnavailable" });
  expect(String(caught)).not.toContain("driver boom");
  // Recovery still starts: the replacement listens.
  await until(() => created[0]?.sql.includes("LISTEN commands_ready") === true, "a failed first LISTEN never started recovery");
});
