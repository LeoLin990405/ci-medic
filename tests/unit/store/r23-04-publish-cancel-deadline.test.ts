// R23-04: one putBlob deadline and abort signal cover staging, the transaction,
// and the publish commit. Aborting before the rename, and aborting after the
// commit message but before the rename, leave the blob unpublished, roll the
// database back, and still allow a clean retry. Both finish inside 10s.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r23-04-body");

interface Store {
  putBlob(bytes: Uint8Array, opts?: { signal?: AbortSignal }): Promise<{ sha256: string; bytes: number }>;
}

class RecordingDb {
  readonly sql: string[] = [];
  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    if (sql.includes("SELECT 1 FROM artifact_refs")) return { rows: [{ ok: 1 }] };
    if (sql.includes("leased_until > clock_timestamp()")) return { rows: [{ sha256: "live" }] };
    return { rows: [] };
  }
}

async function openStore(dir: string, db: RecordingDb, hooks?: {
  beforeStagedCommit?: () => void | Promise<void>;
  beforeFinalRename?: () => void | Promise<void>;
}): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: RecordingDb, config: unknown, hooks?: {
      beforeStagedCommit?: () => void | Promise<void>;
      beforeFinalRename?: () => void | Promise<void>;
    }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: dir, host_id: "host-a" }, hooks);
  return store;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function published(dir: string): string[] {
  const blobs = join(dir, "blobs");
  const leaves: string[] = [];
  let prefixes: string[] = [];
  try {
    prefixes = readdirSync(blobs);
  } catch {
    return leaves;
  }
  for (const prefix of prefixes) {
    if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
    for (const name of readdirSync(join(blobs, prefix))) {
      if (/^[0-9a-f]{64}$/.test(name)) leaves.push(name);
    }
  }
  return leaves;
}

async function expectAborted(dir: string, db: RecordingDb, run: () => Promise<unknown>): Promise<void> {
  const started = Date.now();
  const mark = db.sql.length;
  let thrown: unknown;
  try {
    await run();
  } catch (error) {
    thrown = error;
  }
  const elapsed = Date.now() - started;
  expect((thrown as { name?: string } | undefined)?.name).toBe("Aborted");
  expect(elapsed).toBeLessThanOrEqual(10_000);
  expect(published(dir)).toEqual([]);
  expect(db.sql.slice(mark).some((sql) => sql.trim().toUpperCase() === "ROLLBACK")).toBe(true);
}

it("R23-04 abort before the commit message publishes nothing and the retry matches SHA-256", async () => {
  const dir = dataDir("r23-04-before");
  const db = new RecordingDb();
  const controller = new AbortController();
  let paused = false;
  const store = await openStore(dir, db, {
    beforeStagedCommit() {
      paused = true;
      controller.abort();
    },
  });
  await expectAborted(dir, db, () => store.putBlob(BODY, { signal: controller.signal }));
  expect(paused, "the commit was not paused before it was sent").toBe(true);
  const retry = await store.putBlob(BODY);
  const leaf = join(dir, "blobs", retry.sha256.slice(0, 2), retry.sha256);
  expect(createHash("sha256").update(readFileSync(leaf)).digest("hex")).toBe(retry.sha256);
}, 20_000);

it("R23-04 abort after the commit message and before the rename publishes nothing and the retry matches SHA-256", async () => {
  const dir = dataDir("r23-04-after");
  const db = new RecordingDb();
  const controller = new AbortController();
  let paused = false;
  const store = await openStore(dir, db, {
    beforeFinalRename() {
      paused = true;
      controller.abort();
    },
  });
  await expectAborted(dir, db, () => store.putBlob(BODY, { signal: controller.signal }));
  expect(paused, "the rename was not paused after the commit message").toBe(true);
  const retry = await store.putBlob(BODY);
  const leaf = join(dir, "blobs", retry.sha256.slice(0, 2), retry.sha256);
  expect(createHash("sha256").update(readFileSync(leaf)).digest("hex")).toBe(retry.sha256);
}, 20_000);
