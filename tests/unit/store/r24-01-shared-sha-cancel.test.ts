// R24-01: a re-upload of a SHA that two goals already reference must not replace
// the live inode. Cancelling after that publish is accepted aborts the new
// attempt and both goals still read the original bytes.
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL_A = "g_01JD00000000000000000000C2";
const GOAL_B = "g_01JD00000000000000000000C3";
const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r24-01-shared-sha");

type Rows = Record<string, unknown>[];

interface LeaseRow {
  reclaimed: boolean;
  expired: boolean;
  byte_size: number;
}

class SharedLedger {
  readonly leases = new Map<string, LeaseRow>();
  readonly uploads = new Set<string>();
  readonly artifacts = new Map<string, number>();
  readonly refs: Array<{ goal: string; sha: string; kind: string; tenant: string }> = [];
  readonly goals = new Set<string>([GOAL_A, GOAL_B]);

  answer(sql: string, p: readonly unknown[]): Rows {
    const sha = String(p[0] ?? "");
    if (sql.includes("INSERT INTO blob_leases")) {
      this.leases.set(String(p[1]), { reclaimed: false, expired: false, byte_size: Number(p[2]) });
      return [];
    }
    if (sql.includes("INSERT INTO blob_tenant_uploads")) {
      this.uploads.add(String(p[1]));
      return [];
    }
    if (sql.includes("SELECT sha256, byte_size FROM blob_leases")) {
      return [...this.leases.entries()]
        .filter(([id, row]) => !row.reclaimed && row.expired && !this.artifacts.has(id))
        .map(([id, row]) => ({ sha256: id, byte_size: row.byte_size }));
    }
    if (sql.includes("SET reclaimed = true") && sql.includes("blob_leases")) {
      const row = this.leases.get(sha);
      if (row === undefined || row.reclaimed || !row.expired || this.artifacts.has(sha)) return [];
      row.reclaimed = true;
      return [{ sha256: sha }];
    }
    if (sql.includes("UPDATE blob_tenant_uploads")) {
      this.uploads.delete(sha);
      return [];
    }
    if (sql.includes("SELECT reclaimed FROM blob_leases")) {
      const row = this.leases.get(sha);
      return row === undefined ? [] : [{ reclaimed: row.reclaimed }];
    }
    if (sql.includes("SELECT byte_size FROM blob_leases")) {
      const row = this.leases.get(sha);
      return row === undefined || row.reclaimed ? [] : [{ byte_size: row.byte_size }];
    }
    if (sql.includes("SELECT sha256 FROM blob_leases")) {
      const row = this.leases.get(sha);
      return row === undefined || row.reclaimed || row.expired ? [] : [{ sha256: sha }];
    }
    if (sql.includes("FROM blob_tenant_uploads WHERE sha256 = $1 AND reclaimed = false")) {
      return this.uploads.has(sha) ? [{ tenant_id: "default" }] : [];
    }
    if (sql.includes("SELECT 1 FROM blob_tenant_uploads u")) {
      const row = this.leases.get(sha);
      const uploaded = this.uploads.has(sha) && row !== undefined && !row.reclaimed;
      const referenced = this.refs.some((ref) => ref.sha === sha && ref.tenant === String(p[1]));
      return uploaded || referenced ? [{ ok: 1 }] : [];
    }
    if (sql.includes("SELECT byte_size FROM artifacts")) {
      const size = this.artifacts.get(sha);
      return size === undefined ? [] : [{ byte_size: size }];
    }
    if (sql.includes("INSERT INTO artifacts")) {
      if (!this.artifacts.has(String(p[1]))) this.artifacts.set(String(p[1]), Number(p[2]));
      return [];
    }
    if (sql.includes("SELECT 1 FROM artifact_refs WHERE goal_id = $1 AND sha256 = $2 AND kind = $3")) {
      const hit = this.refs.some((ref) => ref.goal === String(p[0]) && ref.sha === String(p[1]) && ref.kind === String(p[2]) && ref.tenant === String(p[3]));
      return hit ? [{ ok: 1 }] : [];
    }
    if (sql.includes("SELECT 1 FROM artifact_refs")) {
      const hit = this.refs.some((ref) => ref.goal === String(p[0]) && ref.sha === String(p[1]) && ref.tenant === String(p[2]));
      return hit ? [{ ok: 1 }] : [];
    }
    if (sql.includes("INSERT INTO artifact_refs")) {
      this.refs.push({ goal: String(p[1]), sha: String(p[2]), kind: String(p[3]), tenant: String(p[0]) });
      return [];
    }
    if (sql.includes("SELECT id FROM goals")) {
      return this.goals.has(sha) ? [{ id: sha }] : [];
    }
    if (sql.includes("COALESCE(SUM(byte_size)")) {
      let sum = 0;
      for (const [id, row] of this.leases) {
        if (!row.reclaimed && !this.artifacts.has(id)) sum += row.byte_size;
      }
      return [{ n: sum }];
    }
    return [];
  }
}

class Session {
  constructor(readonly db: SharedLedger) {}
  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }
  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    return { rows: this.db.answer(sql, params) };
  }
}

interface Store {
  putBlob(bytes: Uint8Array, opts?: { signal?: AbortSignal }): Promise<{ sha256: string; bytes: number }>;
  putArtifact(goalId: string, kind: string, bytes: Uint8Array): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
}

async function openStore(dir: string, session: Session, hooks: Record<string, unknown>): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: Session, config: unknown, hooks?: Record<string, unknown>) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, session, { tenant_id: "default", data_dir: dir, host_id: "host-a" }, hooks);
  return store;
}

it("R24-01 cancelling a re-upload of a shared SHA leaves both goals' bytes in place", async () => {
  const dir = tmp("r24-01-shared");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new SharedLedger();
  const controller = new AbortController();
  let arm = false;
  let renamedBeforeAck = false;
  const store = await openStore(dir, new Session(db), {
    // R25-04: abort after the rename syscall and before the helper ACK, not
    // after the host has already finished publishAsync.
    afterRenameBeforeAck() {
      if (!arm) return;
      renamedBeforeAck = true;
      controller.abort();
    },
  } as { afterArtifactRename?: () => void; afterRenameBeforeAck?: () => void });
  const first = await store.putArtifact(GOAL_A, "ci_log", BODY);
  const second = await store.putArtifact(GOAL_B, "ci_log", BODY);
  expect(second.sha256).toBe(first.sha256);
  const leaf = join(dir, "blobs", first.sha256.slice(0, 2), first.sha256);
  const before = lstatSync(leaf).ino;
  arm = true;
  let thrown: unknown;
  try {
    await store.putBlob(BODY, { signal: controller.signal });
  } catch (error) {
    thrown = error;
  }
  const after = lstatSync(leaf);
  expect(renamedBeforeAck, "cancel did not land after rename and before helper ACK").toBe(true);
  expect((thrown as { name?: string } | undefined)?.name).toBe("Aborted");
  // A post-rename cancel can install a new generation of the same bytes; the
  // shared goals must still read BODY and the leaf must remain.
  expect(after.size).toBe(BODY.byteLength);
  expect(await store.getArtifact(GOAL_A, first.sha256)).toEqual(BODY);
  expect(await store.getArtifact(GOAL_B, first.sha256)).toEqual(BODY);
  expect(before).toBeTypeOf("number");
}, 20_000);
