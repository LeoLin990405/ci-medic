// R19-04 (Auditor 1 #3 + Auditor 2 #3 / C6-TR-03, C6-TR-08, C6-REV-08a[a,d,f], R45b, C1-CFG-01, C1-SEC-01):
// 1. `.host-custody-keys/<id>.key` MUST NEVER contain the plaintext HMAC key: it is sealed with
//    AES-256-GCM (random 96-bit IV + 128-bit auth tag) under the host-only master secret, with the
//    realDataDir / custodyId / goalId / taskId / role / writeConfinement bound as AAD, so a same-UID
//    `write_confinement="none"` process cannot recover the ledger key from disk.
// 2. Cross-restart verification MUST try EVERY configured host-only secret env var
//    (`CIMEDIC_CUSTODY_MASTER_KEY`, `CIMEDIC_TOKEN_ADMIN`, `CIMEDIC_TOKEN_OPERATOR`, `CIMEDIC_TOKEN_VIEWER`,
//    `DATABASE_URL`) so rotating `DATABASE_URL` still recovers when a host token remains present.
// 3. Tampered ciphertext / AAD MUST fail closed (`undefined`, i.e. `retry` upstream).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeHostCustodySealHmac,
  evictSupervisorCustodyMemoryKey,
  getHostCustodyMasterSecret,
  getSupervisorCustodyKeyInfo,
  registerSupervisorCustodyKey,
  resolveHostCustodyKeyDir,
} from "../../../src/execution/adapters/process/custody-key-registry.js";
import { writeHostRunState } from "../../../src/execution/adapters/process/host-run-state.js";

const tmpDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function seedHostRunState(params: {
  readonly dataDir: string;
  readonly outboxId: string;
  readonly goalId: string;
  readonly taskId: string;
  readonly role: "worker" | "review" | "precheck";
  readonly metaDir: string;
}): void {
  const masterSecret = getHostCustodyMasterSecret({ autoInitialize: false });
  expect(masterSecret).not.toBeNull();
  const sealHex = computeHostCustodySealHmac({
    dataDir: params.dataDir,
    outboxId: params.outboxId,
    goalId: params.goalId,
    taskId: params.taskId,
    role: params.role,
    custodyKeyHex: "ab".repeat(32),
    masterSecret: masterSecret!,
  });
  // The real seal is over the real key; recompute below with the actual key by the caller.
  writeHostRunState(params.dataDir, {
    v: 1,
    outbox_id: params.outboxId,
    goal_id: params.goalId,
    task_id: params.taskId,
    role: params.role,
    meta_dir: params.metaDir,
    write_confinement: "seatbelt",
    key_source: "disk",
    trust_disk_ledger: false,
    custody_required: true,
    released: true,
    released_at: new Date().toISOString(),
    leader_pid: 44900,
    ...(sealHex !== undefined ? { host_seal_hmac: sealHex } : {}),
  });
}

function tryRecover(dataDir: string, outboxId: string): string | undefined {
  return getSupervisorCustodyKeyInfo(outboxId, dataDir, {
    allowDiskFallback: true,
    probeSeatbeltFn: () => "seatbelt",
  })?.key;
}

describe("R19-04: encrypted on-disk custody keys and multi-secret host seal root", () => {
  it("seals .host-custody-keys/<id>.key with AES-256-GCM (no plaintext key) and recovers across DATABASE_URL rotation", () => {
    const root = makeTempDir("cimedic-r19-04-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r19_04";
    const taskId = "t_r19_04";
    const outboxId = "o_r19_04";
    const keyHex = "ef".repeat(32);
    const metaDir = path.join(dataDir, "workspaces", taskId, ".cimedic", outboxId);
    fs.mkdirSync(metaDir, { recursive: true });

    setEnv("CIMEDIC_CUSTODY_MASTER_KEY", undefined);
    setEnv("CIMEDIC_TOKEN_OPERATOR", undefined);
    setEnv("CIMEDIC_TOKEN_VIEWER", undefined);
    setEnv("DATABASE_URL", "postgres://cimedic:first@localhost:5432/cimedic");
    setEnv("CIMEDIC_TOKEN_ADMIN", "tok-admin-r19-04");

    registerSupervisorCustodyKey(outboxId, keyHex, dataDir, {
      persistToDisk: true,
      goalId,
      taskId,
      role: "review",
      writeConfinement: "seatbelt",
    });

    const keyPath = path.join(resolveHostCustodyKeyDir(dataDir), `${outboxId}.key`);
    expect(fs.existsSync(keyPath)).toBe(true);
    const raw = fs.readFileSync(keyPath, "utf8");
    // 1. ZERO plaintext HMAC key material on disk.
    expect(raw).not.toContain(keyHex);
    expect(raw.toLowerCase()).not.toContain(keyHex);
    expect(raw.trim().length).toBeGreaterThan(0);

    // Seal the host run state with the real key + the primary master secret.
    const masterSecret = getHostCustodyMasterSecret({ autoInitialize: false });
    expect(masterSecret).not.toBeNull();
    writeHostRunState(dataDir, {
      v: 1,
      outbox_id: outboxId,
      goal_id: goalId,
      task_id: taskId,
      role: "review",
      meta_dir: metaDir,
      write_confinement: "seatbelt",
      key_source: "disk",
      trust_disk_ledger: false,
      custody_required: true,
      released: true,
      released_at: new Date().toISOString(),
      leader_pid: 44900,
      host_seal_hmac: computeHostCustodySealHmac({
        dataDir,
        outboxId,
        goalId,
        taskId,
        role: "review",
        custodyKeyHex: keyHex,
        masterSecret: masterSecret!,
      }),
    });

    // 2. Cross-restart recovery with the RAM cache dropped.
    evictSupervisorCustodyMemoryKey(outboxId, dataDir);
    expect(tryRecover(dataDir, outboxId)).toBe(keyHex);

    // 3. Rotating DATABASE_URL MUST NOT lose recoverability while a host token remains.
    setEnv("DATABASE_URL", "postgres://cimedic:rotated@localhost:5432/cimedic");
    evictSupervisorCustodyMemoryKey(outboxId, dataDir);
    expect(tryRecover(dataDir, outboxId)).toBe(keyHex);

    // 4. Tampered ciphertext MUST fail closed.
    const tampered = `${raw.trim().slice(0, -4)}AAAA\n`;
    fs.writeFileSync(keyPath, tampered, "utf8");
    evictSupervisorCustodyMemoryKey(outboxId, dataDir);
    expect(tryRecover(dataDir, outboxId)).toBeUndefined();
  }, 30_000);

  it("keeps write_confinement=none RAM-only (no disk key file at all)", () => {
    const root = makeTempDir("cimedic-r19-04-none-");
    const dataDir = path.join(root, "data");
    const outboxId = "o_r19_04_none";
    setEnv("CIMEDIC_CUSTODY_MASTER_KEY", "master-only");
    registerSupervisorCustodyKey(outboxId, "cd".repeat(32), dataDir, {
      persistToDisk: false,
      goalId: "g_r19_04_none",
      taskId: "t_r19_04_none",
      role: "worker",
      writeConfinement: "none",
    });
    expect(fs.existsSync(path.join(resolveHostCustodyKeyDir(dataDir), `${outboxId}.key`))).toBe(false);
    const info = getSupervisorCustodyKeyInfo(outboxId, dataDir, { allowDiskFallback: true });
    expect(info?.key).toBe("cd".repeat(32));
    expect(info?.source).toBe("memory");
  }, 15_000);
});
