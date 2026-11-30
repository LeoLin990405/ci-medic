// R17-01: the caller abort signal must reach every putBlob/upload transaction,
// the physical cleanup lock wait, and the fake upload entrypoints. Cancelling
// during the quota lock, after the atomic rename but before COMMIT, or while a
// COMMIT ack is lost must roll the lease, upload, and ref rows back and leave
// the connection able to serve the next call.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];

interface BlobStore {
  putBlob(bytes: Uint8Array, opts?: { signal?: AbortSignal }): Promise<{ sha256: string; bytes: number }>;
  putArtifact(
    goalId: string,
    kind: string,
    bytes: Uint8Array,
    opts?: { signal?: AbortSignal },
  ): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
}

const BYTES = new TextEncoder().encode("r17-01-body");

function shaOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

class Session {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  readonly connection = {
    stream: { destroy: (): void => undefined },
    socket: { destroy: (): void => undefined },
  };
  ended = 0;
  blockQuota = false;
  quotaBlocked = false;
  releaseQuota: (() => void) | undefined;
  blockCommitNumber = 0;
  commitCount = 0;
  commitBlocked = false;
  releaseCommit: (() => void) | undefined;

  on(): void { return undefined; }
  end(): Promise<void> { this.ended += 1; return Promise.resolve(); }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (this.blockQuota && sql.includes("pg_advisory_xact_lock") && params[0] === "blobs:quota") {
      this.quotaBlocked = true;
      await new Promise<void>((resolve) => { this.releaseQuota = resolve; });
    }
    if (sql === "COMMIT") {
      this.commitCount += 1;
      if (this.blockCommitNumber === this.commitCount) {
        this.commitBlocked = true;
        await new Promise<void>((resolve) => { this.releaseCommit = resolve; });
      }
    }
    return { rows: answer(sql, params) };
  }
}

function answer(sql: string, params: readonly unknown[]): Rows {
  // putArtifact's ref transaction must find a live goal.
  if (sql.includes("SELECT id FROM goals")) return [{ id: GOAL }];
  // Reclaim candidates: nothing is expired.
  if (sql.includes("sha256, byte_size FROM blob_leases")) return [];
  // Publish confirm: the lease is live.
  if (sql.includes("SELECT sha256 FROM blob_leases")) return [{ sha256: String(params[0] ?? "") }];
  if (sql.includes("SELECT reclaimed FROM blob_leases")) return [];
  if (sql.includes("SELECT byte_size FROM blob_leases")) return [];
  if (sql.includes("SELECT byte_size FROM artifacts")) return [];
  if (sql.includes("SELECT 1 FROM artifact_refs")) return [];
  return [];
}

function commits(session: Session): number {
  return session.calls.filter((call) => call.sql === "COMMIT").length;
}

function rollbacks(session: Session): number {
  return session.calls.filter((call) => call.sql === "ROLLBACK").length;
}

function indexOf(session: Session, needle: string): number {
  return session.calls.findIndex((call) => call.sql.includes(needle));
}

function settle<T>(pending: Promise<T>): Promise<T | unknown> {
  return pending.then((value) => value, (error: unknown) => error);
}

async function openPostgres(
  dataRoot: string,
  hooks?: { afterArtifactRename?: () => void },
): Promise<{ store: BlobStore; session: Session }> {
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: Session, config: unknown, hooks: { afterArtifactRename?: () => void } | undefined) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const session = new Session();
  const store = {} as BlobStore;
  bindPostgres(store, session, { tenant_id: "default", data_dir: dataRoot, host_id: "host-a" }, hooks);
  return { store, session };
}

it("R17-01 a pre-aborted putBlob rejects before touching the database", async () => {
  const { store, session } = await openPostgres(tmp("r17-01-pre"));
  const controller = new AbortController();
  controller.abort();
  await expect(store.putBlob(BYTES, { signal: controller.signal })).rejects.toMatchObject({ name: "Aborted" });
  expect(session.calls).toEqual([]);
});

it("R17-01 putBlob aborted while blocked on the quota lock rejects and the connection keeps serving", async () => {
  const { store, session } = await openPostgres(tmp("r17-01-quota"));
  session.blockQuota = true;
  const controller = new AbortController();
  const pending = settle(store.putBlob(BYTES, { signal: controller.signal }));
  try {
    while (!session.quotaBlocked) await new Promise((resolve) => setTimeout(resolve, 1));
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({ name: "Aborted" });
  } finally {
    session.releaseQuota?.();
    await pending;
  }
  session.blockQuota = false;
  const again = await store.putBlob(BYTES);
  expect(again.sha256).toBe(shaOf(BYTES));
  expect(commits(session)).toBeGreaterThanOrEqual(1);
});

it("R17-01 putArtifact aborted after the rename and before COMMIT rolls back the lease, upload, and ref rows", async () => {
  let abort = false;
  const controller = new AbortController();
  const { store, session } = await openPostgres(tmp("r17-01-rename"), {
    afterArtifactRename: () => {
      if (abort) controller.abort();
    },
  });
  abort = true;
  await expect(store.putArtifact(GOAL, "ci_log", BYTES, { signal: controller.signal })).rejects.toMatchObject({ name: "Aborted" });
  expect(commits(session)).toBe(1);
  expect(rollbacks(session)).toBe(1);
  expect(indexOf(session, "ROLLBACK")).toBeGreaterThan(indexOf(session, "INSERT INTO blob_leases"));
  expect(indexOf(session, "ROLLBACK")).toBeGreaterThan(indexOf(session, "INSERT INTO blob_tenant_uploads"));
  expect(session.calls.some((call) => call.sql.includes("INSERT INTO artifact_refs"))).toBe(false);
  expect(session.calls.some((call) => call.sql.includes("INSERT INTO artifacts"))).toBe(false);

  abort = false;
  const again = await store.putArtifact(GOAL, "ci_log", BYTES);
  expect(again).toMatchObject({ sha256: shaOf(BYTES), duplicate: false });
  expect(session.calls.some((call) => call.sql.includes("INSERT INTO artifact_refs"))).toBe(true);
});

it("R17-01 a lost publish COMMIT ack reports commit_unknown and the store keeps serving", async () => {
  const { store, session } = await openPostgres(tmp("r17-01-commit"));
  session.blockCommitNumber = 2;
  const controller = new AbortController();
  const pending = settle(store.putBlob(BYTES, { signal: controller.signal }));
  try {
    while (!session.commitBlocked) await new Promise((resolve) => setTimeout(resolve, 1));
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({ name: "StoreUnavailable", commit_unknown: true });
  } finally {
    session.releaseCommit?.();
    await pending;
  }
  session.blockCommitNumber = 0;
  const again = await store.putBlob(BYTES);
  expect(again.sha256).toBe(shaOf(BYTES));
});

it("R17-01 the fake honors a pre-aborted signal on putBlob and putArtifact", async () => {
  const EventStoreFactory = await importOrFail<{
    create(kind: string, config: unknown): BlobStore & {
      getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
    };
  }>("src/infra/store/index.ts", "EventStoreFactory");
  const store = EventStoreFactory.create("fake", {});
  await store.start();
  try {
    const controller = new AbortController();
    controller.abort();
    await expect(store.putBlob(BYTES, { signal: controller.signal })).rejects.toMatchObject({ name: "Aborted" });
    await expect(store.putArtifact(GOAL, "ci_log", BYTES, { signal: controller.signal })).rejects.toMatchObject({ name: "Aborted" });
    // A subsequent write still works and the sha is stable.
    const written = await store.putBlob(BYTES);
    expect(written.sha256).toBe(shaOf(BYTES));
  } finally {
    await store.dispose();
  }
});
