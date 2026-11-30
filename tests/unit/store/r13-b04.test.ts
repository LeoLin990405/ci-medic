// R13-04: blob GC must not delete a generation published after its recheck.
// Session A is inside unlinkReclaimed when SQL_ARTIFACT_ROW returns empty.
// The connection then drops, releasing the per-sha lock. Session B publishes
// the same sha and commits a reference. A's stale answer must not unlink the
// inode B's reference now owns.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];

interface LeaseRow {
  reclaimed: boolean;
  expired: boolean;
  byte_size: number;
}

/** One shared database behind two sessions. Rows follow the real SQL semantics. */
class SharedLedger {
  readonly leases = new Map<string, LeaseRow>();
  readonly uploads = new Set<string>();
  readonly artifacts = new Map<string, number>();
  readonly refs: Array<{ goal: string; sha: string; kind: string; tenant: string }> = [];
  readonly goals = new Set<string>([GOAL]);

  expire(sha: string): void {
    const row = this.leases.get(sha);
    if (row !== undefined) row.expired = true;
  }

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

interface Barrier {
  reached: Promise<void>;
  release(rows?: Rows): void;
  hold(): Promise<Rows>;
}

function barrier(): Barrier {
  let arrive: () => void = () => undefined;
  let release: (rows?: Rows) => void = () => undefined;
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  const pending = new Promise<Rows>((resolve) => {
    release = (rows?: Rows) => resolve(rows ?? []);
  });
  return {
    reached,
    release: (rows?: Rows) => release(rows),
    hold: () => {
      arrive();
      return pending;
    },
  };
}

class Session {
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  destroyed = 0;
  dead = false;
  /** Pauses the unlink recheck's artifact read and returns the rows the caller supplies. */
  pauseArtifact: Barrier | undefined;

  constructor(readonly db: SharedLedger) {}

  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    if (this.dead) throw Object.assign(new Error("connection terminated"), { code: "ECONNRESET" });
    if (sql.includes("SELECT byte_size FROM artifacts") && this.pauseArtifact !== undefined) {
      const gate = this.pauseArtifact;
      this.pauseArtifact = undefined;
      return { rows: await gate.hold() };
    }
    return { rows: this.db.answer(sql, params) };
  }
}

interface BlobStore {
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  putArtifact(goalId: string, kind: string, bytes: Uint8Array): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
  reclaimBlobs(): Promise<void>;
}

async function bind(session: Session, dir: string): Promise<BlobStore> {
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: Session, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  bindPostgres(store, session, { tenant_id: "default", data_dir: dir, host_id: "host-a" });
  return store;
}

const BYTES = new TextEncoder().encode("r13-04 blob bytes");

it("R13-04 a disconnect after an empty artifact recheck does not unlink the generation a later publish committed", async () => {
  const dir = tmp("r13-04-gen");
  const db = new SharedLedger();
  const sessionA = new Session(db);
  const sessionB = new Session(db);
  const storeA = await bind(sessionA, dir);
  const storeB = await bind(sessionB, dir);

  const written = await storeA.putBlob(BYTES);
  const sha = written.sha256;
  db.expire(sha);

  // A is inside the unlink transaction, waiting on the artifact recheck.
  const gate = barrier();
  sessionA.pauseArtifact = gate;
  const reclaiming = storeA.reclaimBlobs();
  await gate.reached;

  // A is blocked in the artifact recheck, still holding the per-sha lock in
  // the ledger's fiction. Dropping the session releases that lock. B then
  // publishes the same bytes and commits a reference. The stale empty answer
  // is delivered afterwards, and A resumes into the unlink.
  sessionA.dead = true;
  await storeB.putBlob(BYTES);
  await storeB.putArtifact(GOAL, "ci_log", BYTES);
  gate.release([]);
  await reclaiming.catch(() => undefined);

  expect(await storeB.getArtifact(GOAL, sha)).toEqual(BYTES);
});
