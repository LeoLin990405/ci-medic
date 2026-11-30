// R12-03: physical blob GC must never delete bytes a committed reference
// owns. Two dual-connection barrier races against a shared ledger and a
// shared disk root:
//  (a) putBlob pauses before the ref commit, reclaim marks the lease, the
//      ref commit wins the per-sha lock first — GC must then skip the file.
//  (b) GC rechecks, its DB session dies, a concurrent putBlob+seal re-owns
//      the path, the stale GC answer arrives — the unlink must abort.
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
    if (sql.includes("SET reclaimed = true")) {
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
  blobLocks = 0;
  sawGoalExists = false;
  /** Pauses the ref-commit transaction's per-sha lock (the one after GOAL_EXISTS). */
  pauseRefLock: Barrier | undefined;
  /** Pauses the unlink transaction's per-sha lock (this session's second). */
  pauseUnlinkLock: Barrier | undefined;
  pauseLeasePresent: Barrier | undefined;

  constructor(readonly db: SharedLedger) {}

  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    if (this.dead) throw Object.assign(new Error("connection terminated"), { code: "ECONNRESET" });
    if (sql.includes("SELECT id FROM goals")) this.sawGoalExists = true;
    if (sql.includes("pg_advisory_xact_lock") && String(params[0]).startsWith("blob:")) {
      this.blobLocks += 1;
      if (this.pauseRefLock !== undefined && this.sawGoalExists) {
        const gate = this.pauseRefLock;
        this.pauseRefLock = undefined;
        this.sawGoalExists = false;
        return { rows: await gate.hold() };
      }
      if (this.pauseUnlinkLock !== undefined && this.blobLocks === 2) {
        const gate = this.pauseUnlinkLock;
        this.pauseUnlinkLock = undefined;
        return { rows: await gate.hold() };
      }
    }
    if (sql.includes("SELECT reclaimed FROM blob_leases") && this.pauseLeasePresent !== undefined) {
      const gate = this.pauseLeasePresent;
      this.pauseLeasePresent = undefined;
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

const BYTES = new TextEncoder().encode("r12-03 blob bytes");

it("R12-03 a ref commit that wins the per-sha lock after reclaim keeps its bytes", async () => {
  const dir = tmp("r12-03-a");
  const db = new SharedLedger();
  const sessionA = new Session(db);
  const sessionB = new Session(db);
  const storeA = await bind(sessionA, dir);
  const storeB = await bind(sessionB, dir);

  const written = await storeA.putBlob(BYTES);
  const sha = written.sha256;

  // A's putArtifact re-leases, then pauses inside the ref-commit transaction
  // at the per-sha lock (the lock that follows GOAL_EXISTS).
  const gateA = barrier();
  sessionA.pauseRefLock = gateA;
  const sealing = storeA.putArtifact(GOAL, "ci_log", BYTES);
  await gateA.reached;

  // The lease expires while A is paused; B reclaims and pauses at its own
  // unlink-transaction lock (its second blob lock; the first was the mark).
  db.expire(sha);
  const gateB = barrier();
  sessionB.pauseUnlinkLock = gateB;
  const reclaiming = storeB.reclaimBlobs();
  await gateB.reached;

  // A wins the lock first and commits the reference.
  gateA.release();
  await sealing;
  // B resumes afterwards. The file is referenced now; it must survive.
  gateB.release();
  await reclaiming;

  expect(await storeA.getArtifact(GOAL, sha)).toEqual(BYTES);
});

it("R12-03 a GC whose session dies after the recheck never unlinks a re-owned file", async () => {
  const dir = tmp("r12-03-b");
  const db = new SharedLedger();
  const sessionA = new Session(db);
  const sessionB = new Session(db);
  const storeA = await bind(sessionA, dir);
  const storeB = await bind(sessionB, dir);

  const written = await storeA.putBlob(BYTES);
  const sha = written.sha256;
  db.expire(sha);

  // B's reclaim marks the lease, then pauses inside the unlink transaction
  // at the lease recheck — after the mark committed, before any physical step.
  const gate = barrier();
  sessionB.pauseLeasePresent = gate;
  const reclaiming = storeB.reclaimBlobs();
  await gate.reached;

  // A re-uploads and seals on a healthy session while B is paused.
  await storeA.putBlob(BYTES);
  await storeA.putArtifact(GOAL, "ci_log", BYTES);

  // B's session dies; the stale recheck answer still arrives.
  sessionB.dead = true;
  gate.release([{ reclaimed: true }]);
  await reclaiming.catch(() => undefined);

  expect(await storeA.getArtifact(GOAL, sha)).toEqual(BYTES);
});

it("R12-03 a full reclaim before a re-upload still leaves the re-upload sealable", async () => {
  const dir = tmp("r12-03-c");
  const db = new SharedLedger();
  const sessionA = new Session(db);
  const sessionB = new Session(db);
  const storeA = await bind(sessionA, dir);
  const storeB = await bind(sessionB, dir);

  const written = await storeA.putBlob(BYTES);
  const sha = written.sha256;
  db.expire(sha);
  await storeB.reclaimBlobs();
  expect(await storeA.getArtifact(GOAL, sha)).toBeNull();

  await storeA.putArtifact(GOAL, "ci_log", BYTES);
  expect(await storeA.getArtifact(GOAL, sha)).toEqual(BYTES);
});
