// R13-05: putBlob and putArtifact must take locks in one order.
// blobs:quota, then blob:<sha>, then the lease row, the upload row, and the
// artifact rows. A dual-session barrier overlaps putBlob with putArtifact on
// the same sha. Any transaction that writes the lease before the per-sha lock
// is an inversion.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];
type Step = "quota" | "blob" | "lease" | "upload" | "artifact" | "ref";

const RANK: Record<Step, number> = {
  quota: 0,
  blob: 1,
  lease: 2,
  upload: 3,
  artifact: 4,
  ref: 5,
};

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
  readonly goals = new Set<string>([GOAL]);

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
      return this.goals.has(String(p[0])) ? [{ id: String(p[0]) }] : [];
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
  release(): void;
  hold(): Promise<void>;
}

function barrier(): Barrier {
  let arrive: () => void = () => undefined;
  let release: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return {
    reached,
    release: () => release(),
    hold: () => {
      arrive();
      return pending;
    },
  };
}

interface TxTrace {
  session: string;
  steps: Step[];
}

function classify(sql: string, params: readonly unknown[]): Step | undefined {
  if (sql.includes("pg_advisory_xact_lock")) {
    const key = String(params[0] ?? "");
    if (key === "blobs:quota") return "quota";
    if (key.startsWith("blob:")) return "blob";
  }
  if (sql.includes("INSERT INTO blob_leases")) return "lease";
  if (sql.includes("INSERT INTO blob_tenant_uploads")) return "upload";
  if (sql.includes("INSERT INTO artifacts")) return "artifact";
  if (sql.includes("INSERT INTO artifact_refs")) return "ref";
  return undefined;
}

class Session {
  readonly connection = {
    stream: { destroy: (): void => undefined },
    socket: { destroy: (): void => undefined },
  };
  private steps: Step[] = [];
  private blobLocks = 0;
  pauseAt: number | undefined;
  gate: Barrier | undefined;

  constructor(
    readonly name: string,
    readonly db: SharedLedger,
    readonly closed: TxTrace[],
  ) {}

  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    if (sql === "BEGIN" || sql.startsWith("BEGIN ")) this.steps = [];
    const step = classify(sql, params);
    if (step !== undefined) this.steps.push(step);
    if (step === "blob") {
      this.blobLocks += 1;
      if (this.pauseAt === this.blobLocks && this.gate !== undefined) {
        const gate = this.gate;
        this.pauseAt = undefined;
        await gate.hold();
      }
    }
    if (sql === "COMMIT" || sql === "ROLLBACK") {
      this.closed.push({ session: this.name, steps: [...this.steps] });
      this.steps = [];
    }
    return { rows: this.db.answer(sql, params) };
  }
}

interface BlobStore {
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  putArtifact(goalId: string, kind: string, bytes: Uint8Array): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
}

async function bind(session: Session, dir: string): Promise<BlobStore> {
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: Session, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  bindPostgres(store, session, { tenant_id: "default", data_dir: dir, host_id: "host-a" });
  return store;
}

function inversions(closed: readonly TxTrace[]): string[] {
  const found: string[] = [];
  for (const tx of closed) {
    let prev = -1;
    let inverted = false;
    for (const step of tx.steps) {
      const rank = RANK[step];
      if (rank < prev) inverted = true;
      prev = rank;
    }
    if (inverted) found.push(`${tx.session}:${tx.steps.join(">")}`);
  }
  return found;
}

const BYTES = new TextEncoder().encode("r13-05 blob bytes");

it("R13-05 concurrent putBlob and putArtifact on one sha take locks in one order and both keep the bytes", async () => {
  const dir = tmp("r13-05-lock");
  const db = new SharedLedger();
  const closed: TxTrace[] = [];
  const sessionA = new Session("A", db, closed);
  const sessionB = new Session("B", db, closed);
  const storeA = await bind(sessionA, dir);
  const storeB = await bind(sessionB, dir);
  const gate = barrier();
  // A's publish transaction is its second per-sha lock. Hold it there so B
  // can seal the same sha before A commits.
  sessionA.pauseAt = 2;
  sessionA.gate = gate;
  const writing = storeA.putBlob(BYTES);
  await gate.reached;
  const sealed = await storeB.putArtifact(GOAL, "ci_log", BYTES);
  gate.release();
  const uploaded = await writing;

  expect(inversions(closed)).toEqual([]);
  expect(uploaded.sha256).toBe(sealed.sha256);
  expect(db.leases.get(uploaded.sha256)?.reclaimed).toBe(false);
  expect(db.refs).toEqual([{ goal: GOAL, sha: uploaded.sha256, kind: "ci_log", tenant: "default" }]);
  expect(await storeA.getArtifact(GOAL, uploaded.sha256)).toEqual(BYTES);
  expect(await storeB.getArtifact(GOAL, uploaded.sha256)).toEqual(BYTES);
});
