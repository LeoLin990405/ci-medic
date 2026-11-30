// Another tenant must not seal a blob it did not upload, even when the file
// is already on the shared disk. A listener that dies while the previous
// listen socket is still closing must be replaced before notifications resume.
import { chmodSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { receivedDraft } from "../../helpers/c2/builders.js";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = "tenant-shared";
const GOAL = "g_01JD00000000000000000000C2";

interface Call {
  sql: string;
  params: readonly unknown[];
}

interface LeaseRow {
  tenant: string;
  sha: string;
  bytes: number;
  reclaimed: boolean;
}

interface ArtifactRow {
  tenant: string;
  sha: string;
  bytes: number;
}

interface RefRow {
  tenant: string;
  goal: string;
  sha: string;
  kind: string;
}

class SharedDb {
  readonly calls: Call[] = [];
  readonly leases = new Map<string, LeaseRow>();
  readonly artifacts = new Map<string, ArtifactRow>();
  readonly refs: RefRow[] = [];
  /** Active upload authorizations, `${tenant}\t${sha}` (R10-04). */
  readonly uploads = new Set<string>();

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    return { rows: this.answer(sql, params) };
  }

  private answer(sql: string, params: readonly unknown[]): Record<string, unknown>[] {
    if (sql.includes("INSERT INTO blob_tenant_uploads")) {
      this.uploads.add(`${text(params[0])}\t${text(params[1])}`);
      return [];
    }
    if (sql.includes("UPDATE blob_tenant_uploads")) {
      for (const key of this.uploads) {
        if (key.endsWith(`\t${text(params[0])}`)) this.uploads.delete(key);
      }
      return [];
    }
    if (isTenantAuth(sql)) return this.owns(sql, params) ? [{ ok: 1 }] : [];
    if (sql.includes("INSERT INTO blob_leases") && sql.includes("byte_size")) {
      this.upsertLease(sql, params);
      return [];
    }
    if (sql.includes("INSERT INTO artifacts")) {
      this.insertArtifact(params);
      return [];
    }
    if (sql.includes("INSERT INTO artifact_refs")) {
      this.refs.push({
        tenant: text(params[0]),
        goal: text(params[1]),
        sha: text(params[2]),
        kind: text(params[3]),
      });
      return [];
    }
    if (sql.includes("FROM artifact_refs") && sql.includes("tenant_id")) {
      const goal = text(params[0]);
      const sha = text(params[1]);
      const tenant = text(params[2]);
      const hit = this.refs.some((row) => row.goal === goal && row.sha === sha && row.tenant === tenant);
      return hit ? [{ ok: 1 }] : [];
    }
    if (sql.includes("FROM artifacts WHERE sha256")) {
      const row = this.artifacts.get(text(params[0]));
      return row === undefined ? [] : [{ byte_size: row.bytes }];
    }
    if (sql.includes("FROM blob_leases") && sql.includes("byte_size") && sql.includes("reclaimed = false") && !sql.includes("SUM")) {
      const row = this.leases.get(text(params[0]));
      return row === undefined || row.reclaimed ? [] : [{ byte_size: row.bytes }];
    }
    if (sql.includes("FROM blob_leases") && sql.includes("leased_until > clock_timestamp()")) {
      const row = this.leases.get(text(params[0]));
      return row === undefined || row.reclaimed ? [] : [{ sha256: row.sha }];
    }
    if (sql.includes("clock_timestamp() AS now")) return [{ now: "2026-11-28T00:00:00.000Z" }];
    if (sql.includes("count(*)") || sql.includes("SUM(byte_size)")) return [{ n: 0 }];
    return [];
  }

  private upsertLease(sql: string, params: readonly unknown[]): void {
    const tenant = text(params[0]);
    const sha = text(params[1]);
    const bytes = Number(params[2]);
    const existing = this.leases.get(sha);
    if (existing === undefined) {
      this.leases.set(sha, { tenant, sha, bytes, reclaimed: false });
      return;
    }
    existing.bytes = bytes;
    existing.reclaimed = false;
    if (sql.includes("EXCLUDED.tenant_id")) existing.tenant = tenant;
  }

  private insertArtifact(params: readonly unknown[]): void {
    const sha = text(params[1]);
    if (this.artifacts.has(sha)) return;
    this.artifacts.set(sha, { tenant: text(params[0]), sha, bytes: Number(params[2]) });
  }

  /** Answered by the rule the statement states, so the stub holds for the R9 and the R10 seal query. */
  private owns(sql: string, params: readonly unknown[]): boolean {
    const sha = params.find((item) => typeof item === "string" && /^[0-9a-f]{64}$/.test(item));
    const tenant = params.find((item) => typeof item === "string" && item !== sha);
    if (typeof sha !== "string" || typeof tenant !== "string") return false;
    const lease = this.leases.get(sha);
    const referenced = this.refs.some((row) => row.sha === sha && row.tenant === tenant);
    if (sql.startsWith("SELECT 1 FROM blob_tenant_uploads")) {
      return referenced || (this.uploads.has(`${tenant}\t${sha}`) && lease !== undefined && !lease.reclaimed);
    }
    if (lease !== undefined && !lease.reclaimed && lease.tenant === tenant) return true;
    const artifact = this.artifacts.get(sha);
    if (artifact !== undefined && artifact.tenant === tenant) return true;
    return referenced;
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isTenantAuth(sql: string): boolean {
  const text = sql.toLowerCase();
  return /^select 1 from (blob_tenant_uploads|blob_leases)/.test(text) && text.includes("artifact_refs") && text.includes("tenant_id");
}

interface Store {
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  createGoal(
    input: {
      draft: Record<string, unknown>;
      artifacts?: readonly { kind: "ci_log"; sha256: string }[];
    },
    limits: { max_active: number },
  ): Promise<{ created: boolean; goal: Record<string, unknown> }>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
  subscribe(channel: "goal_events" | "commands_ready", onSignal: (goalId?: string) => void): Promise<() => void>;
}

function goal(ref: string, sha: string): Record<string, unknown> {
  return receivedDraft({ externalRef: ref, evidence: [`artifact:${sha}`] }) as Record<string, unknown>;
}

async function openPg(db: SharedDb, root: string, tenant: string): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: SharedDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: tenant, data_dir: root, host_id: "host-a" });
  return store;
}

function finals(root: string, sha: string): string[] {
  return readdirSync(join(root, "blobs", sha.slice(0, 2))).filter((name) => !name.startsWith("."));
}

it("R9-04 another tenant cannot seal a shared blob until it uploads the bytes", async () => {
  const root = tmp("r9-tenant");
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o700);
  const db = new SharedDb();
  const bytes = new TextEncoder().encode(BODY);
  const tenantA = await openPg(db, root, "tenant-a");
  const tenantB = await openPg(db, root, "tenant-b");
  const stored = await tenantA.putBlob(bytes);
  const created = await tenantA.createGoal({
    draft: goal("ref-a", stored.sha256),
    artifacts: [{ kind: "ci_log", sha256: stored.sha256 }],
  }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  expect(created.created).toBe(true);
  expect(await tenantA.getArtifact(goalId, stored.sha256)).toEqual(bytes);
  expect(await tenantB.getArtifact(goalId, stored.sha256)).toBeNull();
  const mark = db.calls.length;
  await expect(tenantB.createGoal({
    draft: goal("ref-b", stored.sha256),
    artifacts: [{ kind: "ci_log", sha256: stored.sha256 }],
  }, { max_active: 4 })).rejects.toMatchObject({
    name: "InvalidEvent",
    errors: [{ path: "/artifacts", code: "artifact_missing" }],
  });
  expect(db.calls.slice(mark).some((call) => call.sql.includes("INSERT INTO goals"))).toBe(false);
  const again = await tenantB.putBlob(bytes);
  expect(again.sha256).toBe(stored.sha256);
  expect(finals(root, stored.sha256)).toEqual([stored.sha256]);
  const sealed = await tenantB.createGoal({
    draft: goal("ref-b-owned", stored.sha256),
    artifacts: [{ kind: "ci_log", sha256: stored.sha256 }],
  }, { max_active: 4 });
  expect(sealed.created).toBe(true);
});

interface SharedBackend {
  blobs: Map<string, { tenant_id: string }>;
  artifacts: { tenant_id: string; sha256: string }[];
}

interface FakeStore extends Store {
  start(): Promise<void>;
  dispose(): Promise<void>;
}

async function openFake(tenant: string, backend: SharedBackend): Promise<FakeStore> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", {
    tenant_id: tenant,
    clock: { now: () => Date.parse("2026-11-28T00:00:00.000Z") },
    blob_backend: backend,
  });
  await store.start();
  return store;
}

it("R9-04 a shared fake blob backend keeps the uploading tenant", async () => {
  const backend: SharedBackend = { blobs: new Map(), artifacts: [] };
  const bytes = new TextEncoder().encode(BODY);
  const tenantA = await openFake("tenant-a", backend);
  const tenantB = await openFake("tenant-b", backend);
  try {
    const stored = await tenantA.putBlob(bytes);
    expect(backend.blobs.size).toBe(1);
    expect(backend.blobs.get(stored.sha256)?.tenant_id).toBe("tenant-a");
    const created = await tenantA.createGoal({
      draft: goal("fake-a", stored.sha256),
      artifacts: [{ kind: "ci_log", sha256: stored.sha256 }],
    }, { max_active: 4 });
    const goalId = String(created.goal["goal_id"]);
    expect(await tenantB.getArtifact(goalId, stored.sha256)).toBeNull();
    await expect(tenantB.createGoal({
      draft: goal("fake-b", stored.sha256),
      artifacts: [{ kind: "ci_log", sha256: stored.sha256 }],
    }, { max_active: 4 })).rejects.toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/artifacts", code: "artifact_missing" }],
    });
    await tenantB.putBlob(bytes);
    expect(backend.blobs.size).toBe(1);
    expect(backend.blobs.get(stored.sha256)?.tenant_id).toBe("tenant-b");
    const sealed = await tenantB.createGoal({
      draft: goal("fake-b-owned", stored.sha256),
      artifacts: [{ kind: "ci_log", sha256: stored.sha256 }],
    }, { max_active: 4 });
    expect(sealed.created).toBe(true);
  } finally {
    await tenantA.dispose();
    await tenantB.dispose();
  }
});

class Probe {
  readonly sql: string[] = [];
  readonly handlers = new Map<string, (message?: { channel?: string; payload?: string }) => void>();
  connects = 0;
  ended = 0;
  blockEnd = false;
  private releaseEnd: (() => void) | undefined;

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    return { rows: [] };
  }

  on(event: string, listener: (message?: { channel?: string; payload?: string }) => void): void {
    this.handlers.set(event, listener);
  }

  removeAllListeners(): void {
    this.handlers.clear();
  }

  async connect(): Promise<void> {
    if (this.connects > 0) throw new Error("Client has already been connected. You cannot reuse a client.");
    this.connects += 1;
  }

  async end(): Promise<void> {
    this.ended += 1;
    if (!this.blockEnd) return;
    this.blockEnd = false;
    await new Promise<void>((resolve) => {
      this.releaseEnd = resolve;
    });
  }

  release(): void {
    this.releaseEnd?.();
  }

  fire(channel: string, payload: string): void {
    this.handlers.get("notification")?.({ channel, payload });
  }

  fireError(): void {
    this.handlers.get("error")?.();
  }

  fireEnd(): Promise<void> {
    const handler = this.handlers.get("end");
    return Promise.resolve(handler?.());
  }
}

async function until(ready: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (ready()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error("timed out");
}

it("R9-04 relisten replaces a listener that dies while the previous socket is closing", async () => {
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: { query(sql: string): Promise<{ rows: unknown[] }> },
      config: unknown,
      hooks: undefined,
      listen: Probe,
      lane: undefined,
      host: { factory: () => Probe; replace: (listen: Probe) => void },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const clients: Probe[] = [];
  const factory = (): Probe => {
    const probe = new Probe();
    clients.push(probe);
    return probe;
  };
  const first = factory();
  first.blockEnd = true;
  await first.connect();
  const store = {} as Store;
  bindPostgres(store, { async query() { return { rows: [] }; } }, {
    tenant_id: "default", data_dir: tmp("r9-listen"), host_id: "host-a",
  }, undefined, first, undefined, { factory, replace() { return undefined; } });
  const seen: Array<string | undefined> = [];
  await store.subscribe("goal_events", (goalId) => {
    seen.push(goalId);
  });
  const pending = first.fireEnd();
  void pending.catch(() => undefined);
  await until(() => {
    const created = clients[1];
    return created !== undefined && created.sql.includes("LISTEN commands_ready") && first.ended === 1;
  });
  clients[1]?.fireError();
  first.release();
  await pending;
  expect(clients.length).toBe(3);
  const fresh = clients[2];
  expect(fresh?.sql).toEqual(["LISTEN goal_events", "LISTEN commands_ready"]);
  fresh?.fire("goal_events", `default\t${GOAL}`);
  expect(seen).toEqual([GOAL]);
});
