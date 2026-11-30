// R30-05: the read helper inherits a minimal environment, and the
// C2_OFFLOOP_READ_* fault switches are honored only in explicit test mode. A
// production host with a stale fault variable still reads the artifact and the
// helper never receives host secrets.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const BODY = new TextEncoder().encode("r30-05-body");

interface RefStore {
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
}

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

class RefDb {
  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }
  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    if (sql.includes("FROM artifact_refs")) return { rows: [{ ok: 1 }] };
    return { rows: [] };
  }
}

async function setup(root: string): Promise<RefStore> {
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string) => Disk>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  const disk = new DiskArtifacts(root, "host-a");
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const bindPostgres = await importOrFail<
    (store: RefStore, client: RefDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as RefStore;
  bindPostgres(store, new RefDb(), { tenant_id: "default", data_dir: root, host_id: "host-a" });
  return store;
}

function restoreEnv(saved: Map<string, string | undefined>): void {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const SWITCHES = [
  "C2_OFFLOOP_READ_AS_DIR",
  "C2_OFFLOOP_READ_FAIL_OPEN",
  "C2_OFFLOOP_READ_FAIL_READ",
  "C2_OFFLOOP_READ_FSTAT_FAIL",
  "C2_OFFLOOP_READ_LSTAT_FAIL",
  "C2_OFFLOOP_READ_SHORT",
  "C2_OFFLOOP_READ_STALL_MS",
  "C2_OFFLOOP_RD_FIXED",
];

it("R30-05 production ignores C2_OFFLOOP_READ_* and the helper inherits no host secret", async () => {
  const root = dataDir("r30-05-production");
  const store = await setup(root);
  const saved = new Map<string, string | undefined>();
  for (const key of [...SWITCHES, "NODE_ENV", "C2_R30_HOST_SECRET", "AWS_SECRET_ACCESS_KEY"]) {
    saved.set(key, process.env[key]);
  }
  const environment = await importAllOrFail<{ anchoredFsChildEnvironment: () => readonly string[] }>(
    "src/infra/store/postgres/anchored-fs.ts",
    ["anchoredFsChildEnvironment"],
  );
  try {
    process.env["NODE_ENV"] = "production";
    process.env["C2_OFFLOOP_READ_FAIL_OPEN"] = "ENOENT";
    process.env["C2_OFFLOOP_READ_AS_DIR"] = "1";
    process.env["C2_OFFLOOP_READ_FAIL_READ"] = "EIO";
    process.env["C2_OFFLOOP_READ_FSTAT_FAIL"] = "1";
    process.env["C2_OFFLOOP_READ_LSTAT_FAIL"] = "1";
    process.env["C2_OFFLOOP_READ_SHORT"] = "1";
    process.env["C2_OFFLOOP_READ_STALL_MS"] = "5000";
    process.env["C2_R30_HOST_SECRET"] = "top-secret";
    process.env["AWS_SECRET_ACCESS_KEY"] = "aws-secret";
    const sha = (await import("node:crypto")).createHash("sha256").update(BODY).digest("hex");
    const read = await store.getArtifact(GOAL, sha);
    expect(read, "a production read was changed by a stale fault switch").toEqual(BODY);
    const keys = environment.anchoredFsChildEnvironment();
    expect(keys).not.toContain("C2_R30_HOST_SECRET");
    expect(keys).not.toContain("AWS_SECRET_ACCESS_KEY");
    expect(keys).not.toContain("C2_OFFLOOP_READ_FAIL_OPEN");
    for (const key of keys) expect(["NODE_ENV"]).toContain(key);
  } finally {
    restoreEnv(saved);
  }
}, 20_000);

it("R30-05 explicit test mode still honors the read fault switch", async () => {
  const root = dataDir("r30-05-test");
  const store = await setup(root);
  const saved = new Map<string, string | undefined>();
  for (const key of ["NODE_ENV", "C2_OFFLOOP_READ_FAIL_OPEN"]) saved.set(key, process.env[key]);
  try {
    process.env["NODE_ENV"] = "test";
    process.env["C2_OFFLOOP_READ_FAIL_OPEN"] = "ENOENT";
    const sha = (await import("node:crypto")).createHash("sha256").update(BODY).digest("hex");
    expect(await store.getArtifact(GOAL, sha)).toBeNull();
  } finally {
    restoreEnv(saved);
  }
}, 20_000);
