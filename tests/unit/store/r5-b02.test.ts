// Startup must stay cancellable after the first socket, and the primary connection must recover.
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

interface Applied {
  version: number;
  sha256: string;
}

const pgState = vi.hoisted(() => {
  const state: {
    created: Array<{
      readonly sql: string[];
      connects: number;
      ended: number;
      failCode: string | undefined;
    }>;
    connects: number;
    holdConnect: number;
    holdQuery: string;
    files: Array<{ version: number; sha256: string }>;
    releaseConnect: () => void;
    releaseQuery: () => void;
  } = {
    created: [],
    connects: 0,
    holdConnect: -1,
    holdQuery: "",
    files: [],
    releaseConnect: () => undefined,
    releaseQuery: () => undefined,
  };
  class Client {
    readonly sql: string[] = [];
    connects = 0;
    ended = 0;
    failCode: string | undefined;
    private cancel: ((error: unknown) => void) | undefined;

    constructor() {
      state.created.push(this);
    }

    on(): void {
      return undefined;
    }

    async connect(): Promise<void> {
      const index = state.connects;
      state.connects += 1;
      this.connects += 1;
      if (index !== state.holdConnect) return;
      await new Promise<void>((resolve, reject) => {
        state.releaseConnect = resolve;
        this.cancel = reject;
      });
    }

    async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
      this.sql.push(sql);
      if (state.holdQuery !== "" && sql.includes(state.holdQuery)) {
        await new Promise<void>((resolve, reject) => {
          state.releaseQuery = resolve;
          this.cancel = reject;
        });
      }
      if (this.failCode !== undefined) {
        const code = this.failCode;
        this.failCode = undefined;
        throw Object.assign(new Error(code), { code });
      }
      if (sql.includes("schema_migrations")) {
        return { rows: state.files.map((file) => ({ version: file.version, sha256: file.sha256 })) };
      }
      if (sql.includes("can_mutate")) return { rows: [{ can_mutate: false }] };
      return { rows: [] };
    }

    async end(): Promise<void> {
      this.ended += 1;
      this.cancel?.(Object.assign(new Error("ended"), { code: "ECONNRESET" }));
      this.cancel = undefined;
    }
  }
  return { state, Client };
});

vi.mock("pg", () => ({
  default: { Client: pgState.Client },
}));

function resetPg(): void {
  const state = pgState.state;
  state.created = [];
  state.connects = 0;
  state.holdConnect = -1;
  state.holdQuery = "";
  state.releaseConnect = () => undefined;
  state.releaseQuery = () => undefined;
}

function session(name: string): { kind: "postgres"; config: Record<string, unknown> } {
  return {
    kind: "postgres",
    config: {
      tenant_id: "default",
      data_dir: tmp(name),
      host_id: "host-a",
      database_url: "postgres://app@127.0.0.1:1/cimedic",
      application_name: "cimedic-host",
    },
  };
}

async function loadFiles(): Promise<void> {
  const listMigrationFiles = await importOrFail<
    (dir: string) => Applied[]
  >("src/infra/store/migrate.ts", "listMigrationFiles");
  pgState.state.files = listMigrationFiles("migrations");
}

async function waitUntil(ready: () => boolean): Promise<void> {
  const start = Date.now();
  while (!ready()) {
    if (Date.now() - start > 1000) throw new Error("startup barrier was not reached");
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

it("R5-02 dispose during migration check ends the socket and opens nothing afterwards", async () => {
  resetPg();
  await loadFiles();
  pgState.state.holdQuery = "schema_migrations";
  const startPostgres = await importOrFail<
    (store: object, session: { kind: "postgres"; config: Record<string, unknown> }) => Promise<void>
  >("src/infra/store/postgres.ts", "startPostgres");
  const disposePostgres = await importOrFail<(store: object) => Promise<void>>(
    "src/infra/store/postgres.ts",
    "disposePostgres",
  );
  const store = {};
  const started = startPostgres(store, session("r5-migrate-dispose"));
  void started.catch(() => undefined);
  await waitUntil(() => pgState.state.created.some((client) => client.sql.some((sql) => sql.includes("schema_migrations"))));
  const dispose = disposePostgres(store);
  await disposePostgres(store);
  await dispose;
  const opened = pgState.state.created.length;
  pgState.state.releaseQuery();
  await started.catch(() => undefined);
  await new Promise((resolve) => {
    setTimeout(resolve, 30);
  });
  expect(pgState.state.created[0]?.ended ?? 0).toBeGreaterThan(0);
  expect(pgState.state.created.length).toBe(opened);
  expect(pgState.state.connects).toBe(1);
});

it("R5-02 dispose during pool build cancels every connection opened so far", async () => {
  resetPg();
  await loadFiles();
  pgState.state.holdConnect = 4;
  const startPostgres = await importOrFail<
    (store: object, session: { kind: "postgres"; config: Record<string, unknown> }) => Promise<void>
  >("src/infra/store/postgres.ts", "startPostgres");
  const disposePostgres = await importOrFail<(store: object) => Promise<void>>(
    "src/infra/store/postgres.ts",
    "disposePostgres",
  );
  const store = {};
  const started = startPostgres(store, session("r5-pool-dispose"));
  void started.catch(() => undefined);
  await waitUntil(() => pgState.state.connects >= 5);
  await disposePostgres(store);
  const opened = pgState.state.connects;
  pgState.state.releaseConnect();
  await started.catch(() => undefined);
  await new Promise((resolve) => {
    setTimeout(resolve, 30);
  });
  expect(opened).toBeGreaterThan(1);
  expect(pgState.state.connects).toBe(opened);
  expect(pgState.state.created.slice(0, opened).every((client) => client.ended > 0)).toBe(true);
});

it("R5-02 a dropped primary connection recovers the next read", async () => {
  resetPg();
  await loadFiles();
  const startPostgres = await importOrFail<
    (store: object, session: { kind: "postgres"; config: Record<string, unknown> }) => Promise<void>
  >("src/infra/store/postgres.ts", "startPostgres");
  const disposePostgres = await importOrFail<(store: object) => Promise<void>>(
    "src/infra/store/postgres.ts",
    "disposePostgres",
  );
  // R11-01 moved kill polling onto the bypass lane, so the serialized read
  // that exercises primary recovery is getGoal.
  const store = {} as { getGoal(goalId: string): Promise<Record<string, unknown> | null> };
  await startPostgres(store, session("r5-primary"));
  const primary = pgState.state.created[0];
  if (primary === undefined) throw new Error("primary missing");
  const before = pgState.state.created.length;
  primary.failCode = "ECONNRESET";
  try {
    await expect(store.getGoal("g_01JD00000000000000000000C2")).resolves.toBeNull();
    expect(pgState.state.created.length).toBeGreaterThan(before);
    const replacement = pgState.state.created[pgState.state.created.length - 1];
    expect(replacement?.sql.some((sql) => sql.includes("FROM goals WHERE id"))).toBe(true);
  } finally {
    await disposePostgres(store);
  }
});
