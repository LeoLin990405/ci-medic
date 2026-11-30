// Dispose must stop reconnects before it ends the subscribed listener.
// A listener that fails more than three times must still come back.
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

interface Rows {
  rows: Record<string, unknown>[];
}

const pgState = vi.hoisted(() => {
  const files: Array<{ version: number; sha256: string }> = [];
  class Client {
    readonly handlers = new Map<string, () => void>();
    readonly sql: string[] = [];

    on(event: string, listener: () => void): void {
      this.handlers.set(event, listener);
    }

    async connect(): Promise<void> {
      return undefined;
    }

    async query(sql: string): Promise<Rows> {
      this.sql.push(sql);
      if (sql.includes("schema_migrations")) {
        return { rows: files.map((file) => ({ version: file.version, sha256: file.sha256 })) };
      }
      if (sql.includes("has_table_privilege")) return { rows: [{ can_mutate: false }] };
      return { rows: [] };
    }

    async end(): Promise<void> {
      this.handlers.get("end")?.();
    }
  }
  return { files, Client };
});

vi.mock("pg", () => ({
  default: { Client: pgState.Client },
}));

class ListenProbe {
  readonly sql: string[] = [];
  readonly handlers = new Map<string, () => unknown>();
  connects = 0;
  failConnects = 0;

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    return { rows: [] };
  }

  on(event: string, listener: () => unknown): void {
    this.handlers.set(event, listener);
  }

  async connect(): Promise<void> {
    if (this.connects > 0) throw new Error("Client has already been connected. You cannot reuse a client.");
    this.connects += 1;
    if (this.failConnects > 0) {
      this.failConnects -= 1;
      throw new Error("connect down");
    }
  }

  async end(): Promise<void> {
    return undefined;
  }
}

interface Bound {
  subscribe(channel: "goal_events" | "commands_ready", onSignal: () => void): Promise<() => void>;
}

async function bind(listen: ListenProbe, factory: () => ListenProbe): Promise<Bound> {
  const bindPostgres = await importOrFail<
    (store: Bound, client: { query(sql: string): Promise<{ rows: Record<string, unknown>[] }> }, config: unknown, hooks: undefined, listen: ListenProbe, lane: undefined, host: { factory: () => ListenProbe }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Bound;
  bindPostgres(store, { async query() { return { rows: [] }; } }, {
    tenant_id: "default", data_dir: tmp("r7-listen"), host_id: "host-a",
  }, undefined, listen, undefined, { factory });
  return store;
}

it("R7 a listener recovers after more than three failed reconnects", async () => {
  const created: ListenProbe[] = [];
  let failures = 4;
  const factory = (): ListenProbe => {
    const probe = new ListenProbe();
    if (failures > 0) {
      probe.failConnects = 1;
      failures -= 1;
    }
    created.push(probe);
    return probe;
  };
  const listen = new ListenProbe();
  const store = await bind(listen, factory);
  await store.subscribe("goal_events", () => undefined);
  const onEnd = listen.handlers.get("end");
  await onEnd?.();
  expect(created.length).toBe(5);
  expect(created[4]?.sql).toEqual(["LISTEN goal_events", "LISTEN commands_ready"]);
  expect(created[4]?.connects).toBe(1);
});

it("R7 disposing a subscribed postgres store does not reject in the background", async () => {
  const listMigrationFiles = await importOrFail<
    (dir: string) => Array<{ version: number; sha256: string }>
  >("src/infra/store/migrate.ts", "listMigrationFiles");
  pgState.files.splice(0, pgState.files.length, ...listMigrationFiles(repoPath("migrations")));
  const factory = await importOrFail<{
    create(kind: "postgres", config: Record<string, unknown>): {
      start(): Promise<void>;
      subscribe(channel: "goal_events", onSignal: () => void): Promise<() => void>;
      dispose(): Promise<void>;
    };
  }>("src/infra/store/index.ts", "EventStoreFactory");
  const unhandled: unknown[] = [];
  const capture = (error: unknown): void => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", capture);
  try {
    const store = factory.create("postgres", {
      database_url: "postgres://app@127.0.0.1:1/cimedic",
      tenant_id: "default",
      data_dir: tmp("r7-dispose"),
      host_id: "r7-host",
    });
    await store.start();
    await store.subscribe("goal_events", () => undefined);
    await store.dispose();
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", capture);
  }
});
