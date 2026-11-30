// A replacement stop connection that answers connect() and then never answers
// set_config must fail inside the stop deadline. spawning has to fall back to
// zero so the next replacement can serve the stop claim.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const OUTBOX = "o_01JD00000000000000000000B1";

const pgState = vi.hoisted(() => {
  const clients: Probe[] = [];
  const migrations: Array<{ version: number; sha256: string }> = [];
  let hangNextSettings = false;

  class Probe {
    readonly sql: string[] = [];
    readonly listeners = new Map<string, Array<() => void>>();
    readonly pending: Array<{ reject(error: Error): void }> = [];
    ended = 0;
    readonly hangSettings: boolean;

    constructor() {
      this.hangSettings = hangNextSettings;
      if (hangNextSettings) hangNextSettings = false;
      clients.push(this);
    }

    on(event: string, listener: () => void): void {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    }

    emit(event: string): void {
      for (const listener of this.listeners.get(event) ?? []) listener();
    }

    async connect(): Promise<void> {
      return undefined;
    }

    async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
      this.sql.push(sql);
      if (this.hangSettings && sql.includes("set_config")) {
        return new Promise((_resolve, reject) => {
          this.pending.push({ reject });
        });
      }
      if (sql.includes("schema_migrations")) return { rows: migrations };
      if (sql.includes("can_mutate")) return { rows: [{ can_mutate: false }] };
      if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 7 }] };
      if (sql.includes("SKIP LOCKED")) {
        return {
          rows: [{
            id: "o_01JD00000000000000000000B1",
            goal_id: "g_01JD00000000000000000000C2",
            kind: "stop_worker",
            task_id: "t_01JD00000000000000000000T1",
            attempts: 0,
            slot_held: false,
            payload: { task_id: "t_01JD00000000000000000000T1", reason: "stop", grace_ms: 5000 },
            idem_key: "stop_worker:t_01JD00000000000000000000T1",
            rearm_count: 0,
            spawn_intent_at: null,
            spawn_host: null,
            kill_requested: false,
          }],
        };
      }
      return { rows: [] };
    }

    async end(): Promise<void> {
      this.ended += 1;
      const waiting = this.pending.splice(0);
      for (const item of waiting) item.reject(Object.assign(new Error("socket_closed"), { code: "ECONNRESET" }));
    }
  }

  return {
    clients,
    migrations,
    Probe,
    armHang(): void {
      hangNextSettings = true;
    },
  };
});

vi.mock("pg", () => ({
  default: { Client: pgState.Probe },
}));

interface Claimed {
  outbox_id: string;
  claim_token: string;
}

interface Store {
  claimCommands(query: {
    holder: string;
    kinds: readonly string[];
    limit: number;
    lease_ms: number;
  }): Promise<Claimed[]>;
}

function blobs(root: string): void {
  mkdirSync(join(root, "blobs"), { recursive: true });
  chmodSync(join(root, "blobs"), 0o700);
}

async function take(pending: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending.then((value: unknown) => value, (error: unknown) => error),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("slow"), ms);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

it("R13-01 a replacement that hangs on set_config yields the stop claim to the next connection", async () => {
  const listMigrationFiles = await importOrFail<
    (dir: string) => Array<{ version: number; sha256: string }>
  >("src/infra/store/migrate.ts", "listMigrationFiles");
  const startPostgres = await importOrFail<
    (store: object, session: { kind: "postgres"; config: unknown; options?: { migrationsDir?: string } }) => Promise<void>
  >("src/infra/store/postgres.ts", "startPostgres");
  const disposePostgres = await importOrFail<(store: object) => Promise<void>>(
    "src/infra/store/postgres.ts",
    "disposePostgres",
  );
  pgState.migrations.splice(0, pgState.migrations.length, ...listMigrationFiles(repoPath("migrations")));
  const root = tmp("r13-01");
  blobs(root);
  const store = {} as Store;
  try {
    await startPostgres(store, {
      kind: "postgres",
      config: {
        database_url: "postgres://store@127.0.0.1:1/cimedic",
        tenant_id: "default",
        data_dir: root,
        host_id: "host-a",
      },
      options: { migrationsDir: repoPath("migrations") },
    });
    expect(pgState.clients.length).toBe(9);
    const stop = pgState.clients[7];
    expect(stop).toBeDefined();
    const born = pgState.clients.length;
    pgState.armHang();
    stop?.emit("error");
    const started = performance.now();
    const outcome = await take(store.claimCommands({
      holder: "host-a",
      kinds: ["stop_worker"],
      limit: 1,
      lease_ms: 45_000,
    }), 1800);
    const elapsed = performance.now() - started;
    expect(outcome).not.toBe("slow");
    expect(elapsed).toBeLessThan(1500);
    expect(Array.isArray(outcome)).toBe(true);
    expect((outcome as Claimed[]).map((row) => row.outbox_id)).toEqual([OUTBOX]);
    const replacements = pgState.clients.slice(born);
    expect(replacements.length).toBeGreaterThanOrEqual(2);
    expect(replacements[0]?.hangSettings).toBe(true);
    expect(replacements[0]?.ended).toBeGreaterThan(0);
    expect(replacements[1]?.sql.some((sql) => sql.includes("SKIP LOCKED"))).toBe(true);
    expect(replacements[1]?.hangSettings).toBe(false);
  } finally {
    await disposePostgres(store);
  }
});
