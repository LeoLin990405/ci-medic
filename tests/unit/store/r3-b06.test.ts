// LISTEN reconnect must use a new client. pg refuses a second connect on the same one.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const tmp = useTmpDirs();

class Probe {
  readonly sql: string[] = [];
  readonly handlers = new Map<string, (message?: { channel?: string; payload?: string }) => void>();
  connects = 0;
  ended = 0;

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    return { rows: [] };
  }

  on(event: string, listener: (message?: { channel?: string; payload?: string }) => void): void {
    this.handlers.set(event, listener);
  }

  async connect(): Promise<void> {
    if (this.connects > 0) throw new Error("Client has already been connected. You cannot reuse a client.");
    this.connects += 1;
  }

  async end(): Promise<void> {
    this.ended += 1;
  }

  async fire(channel: string, payload: string): Promise<void> {
    this.handlers.get("notification")?.({ channel, payload });
  }

  async fireEnd(): Promise<void> {
    await this.handlers.get("end")?.();
  }
}

interface Store {
  subscribe(channel: "goal_events" | "commands_ready", onSignal: (goalId?: string) => void): Promise<() => void>;
}

interface ListenHost {
  factory?: () => Probe;
  replace?: (listen: Probe) => void;
}

it("R3-06 a notification carries the goal id to the subscriber", async () => {
  const bindPostgres = await importOrFail<
    (store: Store, client: { query(sql: string): Promise<{ rows: unknown[] }> }, config: unknown, hooks?: undefined, listen?: Probe) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const first = new Probe();
  await first.connect();
  const store = {} as Store;
  bindPostgres(store, { async query() { return { rows: [] }; } }, {
    tenant_id: "default", data_dir: tmp("r3-listen"), host_id: "host-a",
  }, undefined, first);
  const seen: Array<string | undefined> = [];
  await store.subscribe("goal_events", (goalId) => {
    seen.push(goalId);
  });
  // R11-08: only a tenant-scoped payload carries a goal id across the shared channel.
  await first.fire("goal_events", `default\t${GOAL}`);
  expect(seen).toEqual([GOAL]);
});

it("R3-06 reconnect listens on a fresh client and dispose tracks that client", async () => {
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: { query(sql: string): Promise<{ rows: unknown[] }> },
      config: unknown,
      hooks: undefined,
      listen: Probe,
      lane: undefined,
      host?: ListenHost,
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const clients: Probe[] = [];
  const replaced: Probe[] = [];
  const factory = (): Probe => {
    const probe = new Probe();
    clients.push(probe);
    return probe;
  };
  const first = factory();
  await first.connect();
  const store = {} as Store;
  bindPostgres(store, { async query() { return { rows: [] }; } }, {
    tenant_id: "default", data_dir: tmp("r3-relisten"), host_id: "host-a",
  }, undefined, first, undefined, { factory, replace(next) { replaced.push(next); } });
  await store.subscribe("goal_events", () => undefined);
  await first.fireEnd();
  expect(clients.length).toBeGreaterThanOrEqual(2);
  const next = clients[1];
  expect(next).not.toBe(first);
  expect(next?.connects).toBe(1);
  expect(next?.sql).toEqual(["LISTEN goal_events", "LISTEN commands_ready"]);
  expect(next?.handlers.has("error")).toBe(true);
  expect(next?.handlers.has("end")).toBe(true);
  expect(replaced[0]).toBe(next);
  await expect(first.connect()).rejects.toThrow(/already been connected/);
  const source = readFileSync(repoPath("src/infra/store/postgres.ts"), "utf8");
  expect(source).toContain("listenFactory");
  expect(source).toContain("replaceListen");
});
