// Host-only per-outbox HMAC key registry for authenticating supervisor custody ledgers
// (`descendants.jsonl`). Under Seatbelt write confinement, keys persist in a host-private directory
// strictly OUTSIDE workspaces/, reviews/, and <metaDir> (`<dataDir>/.host-custody-keys/<outboxId>.key`,
// 0700/0600, denied read/write in Seatbelt) AND are cryptographically bound to `.host-run-state/<outboxId>.json`
// via `host_seal_hmac` keyed by a host-only master secret derived from `CIMEDIC_CUSTODY_MASTER_KEY || DATABASE_URL`
// (NEVER forwarded to launcher.js, Worker, or Review). Under write_confinement="none" (Linux or degraded macOS),
// keys stay STRICTLY in host RAM + private stdin pipe (NEVER written to disk, child env, or argv).
import * as nodeCrypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WriteConfinement } from "../../ports/sandbox.js";
import { atomicSafeWriteFile, readBoundedRegularFileWithin } from "../fs/safe-fs.js";
import { probeSeatbelt } from "../sandbox/seatbelt.js";
import { readHostRunState } from "./host-run-state.js";

const { randomBytes } = nodeCrypto;
const nodeCryptoSeal = nodeCrypto as unknown as {
  readonly createHmac: (
    algorithm: string,
    key: Uint8Array,
  ) => { update(data: string, encoding?: string): { digest(encoding: "hex"): string } };
  readonly hkdfSync: (
    digest: string,
    ikm: Uint8Array,
    salt: Uint8Array,
    info: Uint8Array,
    keylen: number,
  ) => ArrayBuffer;
  readonly timingSafeEqual: (a: Uint8Array, b: Uint8Array) => boolean;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly createCipheriv: (
    algorithm: string,
    key: Uint8Array,
    iv: Uint8Array,
    options?: { readonly authTagLength?: number },
  ) => {
    setAAD(aad: Uint8Array): void;
    update(data: Uint8Array): Uint8Array;
    final(): Uint8Array;
    getAuthTag(): Uint8Array;
  };
  readonly createDecipheriv: (
    algorithm: string,
    key: Uint8Array,
    iv: Uint8Array,
    options?: { readonly authTagLength?: number },
  ) => {
    setAAD(aad: Uint8Array): void;
    setAuthTag(tag: Uint8Array): void;
    update(data: Uint8Array): Uint8Array;
    final(): Uint8Array;
  };
};

// R19-04 (A1 #3 / A2 #3 / C6-TR-03, C6-TR-08, C6-REV-08a, R45b, C1-SEC-01): on-disk custody keys are sealed
// with AES-256-GCM under the host-only master secret. Random 96-bit IV + 128-bit auth tag, and the
// realDataDir / custodyId / goalId / taskId / role / writeConfinement are bound as AAD, so a same-UID
// `write_confinement="none"` process that can read the file still cannot recover the HMAC key.
const CUSTODY_KEY_ENVELOPE_PREFIX = "cimedic-host-custody-key-v1:";
const CUSTODY_KEY_IV_BYTES = 12;
const CUSTODY_KEY_TAG_BYTES = 16;
const CUSTODY_KEY_AAD_LABEL = "cimedic-host-custody-key-v1";

// Priority order for host-only master-key candidates. Host tokens come FIRST so a `DATABASE_URL`
// credential rotation never loses cross-restart recoverability while any token remains configured.
const HOST_CUSTODY_SECRET_ENV_KEYS = [
  "CIMEDIC_CUSTODY_MASTER_KEY",
  "CIMEDIC_TOKEN_ADMIN",
  "CIMEDIC_TOKEN_OPERATOR",
  "CIMEDIC_TOKEN_VIEWER",
  "DATABASE_URL",
] as const;

export interface HostCustodyMasterKeyCandidate {
  readonly envKey: string;
  readonly key: Uint8Array;
}

export interface CustodyKeyDiskBinding {
  readonly dataDir: string;
  readonly outboxId: string;
  readonly goalId?: string;
  readonly taskId?: string;
  readonly role?: "worker" | "review" | "precheck";
  readonly writeConfinement?: "seatbelt" | "none";
}

export const HOST_CUSTODY_KEYS_DIRNAME = ".host-custody-keys";

export interface CustodyKeyInfo {
  readonly key: string;
  readonly source: "memory" | "disk";
  readonly sealVerified?: boolean;
}

const MAX_RETAINED_KEYS = 2048;
const MAX_KEY_FILE_BYTES = 256;
const SAFE_CUSTODY_OUTBOX_ID_RE = /^[A-Za-z0-9._-]+$/;
const HOST_MASTER_KDF_SALT = Buffer.from("cimedic-host-custody-master-salt-v2", "utf8");
const HOST_MASTER_KDF_INFO = Buffer.from("cimedic-host-custody-master-key-v2", "utf8");
const keyByOutbox = new Map<string, CustodyKeyInfo>();
let cachedHostSeatbelt: WriteConfinement | null = null;

function hostSeatbeltAvailable(): boolean {
  if (process.platform !== "darwin") return false;
  if (cachedHostSeatbelt === null) {
    cachedHostSeatbelt = probeSeatbelt();
  }
  return cachedHostSeatbelt === "seatbelt";
}

function deriveHostCustodyMasterSecret(rawSecret: string): Uint8Array {
  return new Uint8Array(
    nodeCryptoSeal.hkdfSync(
      "sha256",
      Buffer.from(rawSecret, "utf8"),
      HOST_MASTER_KDF_SALT,
      HOST_MASTER_KDF_INFO,
      32,
    ),
  );
}

function getHostProcessEnv(): Record<string, string | undefined> {
  // eslint-disable-next-line no-restricted-properties -- R18-02 host-only custody master secret read/init strictly inside process adapter
  return process.env;
}

/**
 * R19-04 (A1 #3 / A2 #3): every configured host-only secret yields one master-key candidate, in a stable
 * priority order (host tokens before `DATABASE_URL`). Cross-restart decryption and seal verification try
 * ALL of them, so rotating `DATABASE_URL` preserves recoverability while any host token remains.
 */
export function getHostCustodyMasterKeyCandidates(): readonly HostCustodyMasterKeyCandidate[] {
  const hostEnv = getHostProcessEnv();
  const out: HostCustodyMasterKeyCandidate[] = [];
  const seen = new Set<string>();
  for (const envKey of HOST_CUSTODY_SECRET_ENV_KEYS) {
    const raw = hostEnv[envKey];
    if (typeof raw !== "string" || raw.length === 0 || seen.has(raw)) continue;
    seen.add(raw);
    out.push({ envKey, key: deriveHostCustodyMasterSecret(raw) });
  }
  return out;
}

/**
 * Primary host-only custody master secret (first configured candidate). When `autoInitialize` is true
 * (Seatbelt `startLauncher`), initializes a fresh random 32-byte hex key into
 * `process.env.CIMEDIC_CUSTODY_MASTER_KEY` in host RAM if no host secret is configured at all.
 * Verification callers MUST pass `autoInitialize: false` (default) so missing host secrets fail closed!
 */
export function getHostCustodyMasterSecret(opts?: { readonly autoInitialize?: boolean }): Uint8Array | null {
  const candidates = getHostCustodyMasterKeyCandidates();
  if (candidates.length > 0) {
    return candidates[0]!.key;
  }
  if (opts?.autoInitialize === true) {
    const generated = randomBytes(32).toString("hex");
    getHostProcessEnv()["CIMEDIC_CUSTODY_MASTER_KEY"] = generated;
    return deriveHostCustodyMasterSecret(generated);
  }
  return null;
}

function custodyKeyDiskAad(binding: CustodyKeyDiskBinding): Uint8Array {
  const realDataDir = resolveCanonicalDataDir(binding.dataDir);
  const payload = [
    CUSTODY_KEY_AAD_LABEL,
    realDataDir,
    binding.outboxId,
    binding.goalId ?? "",
    binding.taskId ?? "",
    binding.role ?? "",
    binding.writeConfinement ?? "",
  ].join("\u0000");
  return new Uint8Array(Buffer.from(payload, "utf8"));
}

/** AES-256-GCM seal of a custody HMAC key for on-disk storage under `<dataDir>/.host-custody-keys/`. */
export function sealCustodyKeyForDisk(
  keyHex: string,
  masterSecret: Uint8Array,
  binding: CustodyKeyDiskBinding,
): string {
  if (!/^[0-9a-f]{64}$/i.test(keyHex)) {
    throw new Error("unsafe custody key material for disk seal");
  }
  const iv = new Uint8Array(nodeCryptoSeal.randomBytes(CUSTODY_KEY_IV_BYTES));
  const cipher = nodeCryptoSeal.createCipheriv("aes-256-gcm", masterSecret, iv, {
    authTagLength: CUSTODY_KEY_TAG_BYTES,
  });
  cipher.setAAD(custodyKeyDiskAad(binding));
  const body = Buffer.concat([
    Buffer.from(cipher.update(new Uint8Array(Buffer.from(keyHex.toLowerCase(), "utf8")))),
    Buffer.from(cipher.final()),
  ]);
  const tag = Buffer.from(cipher.getAuthTag());
  const envelope = Buffer.concat([Buffer.from(iv), tag, body]);
  return `${CUSTODY_KEY_ENVELOPE_PREFIX}${envelope.toString("base64")}\n`;
}

/** Open a sealed custody key with one candidate master secret. Returns null on ANY failure. */
export function openCustodyKeyFromDisk(
  envelope: string,
  masterSecret: Uint8Array,
  binding: CustodyKeyDiskBinding,
): string | null {
  const trimmed = envelope.trim();
  if (!trimmed.startsWith(CUSTODY_KEY_ENVELOPE_PREFIX)) return null;
  let raw: Uint8Array;
  try {
    raw = Buffer.from(trimmed.slice(CUSTODY_KEY_ENVELOPE_PREFIX.length), "base64");
  } catch {
    return null;
  }
  if (raw.byteLength < CUSTODY_KEY_IV_BYTES + CUSTODY_KEY_TAG_BYTES + 1) return null;
  const iv = new Uint8Array(raw.subarray(0, CUSTODY_KEY_IV_BYTES));
  const tag = new Uint8Array(raw.subarray(CUSTODY_KEY_IV_BYTES, CUSTODY_KEY_IV_BYTES + CUSTODY_KEY_TAG_BYTES));
  const body = new Uint8Array(raw.subarray(CUSTODY_KEY_IV_BYTES + CUSTODY_KEY_TAG_BYTES));
  try {
    const decipher = nodeCryptoSeal.createDecipheriv("aes-256-gcm", masterSecret, iv, {
      authTagLength: CUSTODY_KEY_TAG_BYTES,
    });
    decipher.setAAD(custodyKeyDiskAad(binding));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([
      Buffer.from(decipher.update(body)),
      Buffer.from(decipher.final()),
    ]).toString("utf8");
    return /^[0-9a-f]{64}$/.test(plain) ? plain : null;
  } catch {
    // Tampered ciphertext, wrong key, or AAD mismatch -> fail closed.
    return null;
  }
}

function resolveCanonicalDataDir(dataDir: string): string {
  const abs = path.resolve(dataDir);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function computeHostCustodySealHmac(params: {
  readonly dataDir: string;
  readonly outboxId: string;
  readonly goalId: string;
  readonly taskId: string;
  readonly role: "worker" | "review" | "precheck";
  readonly custodyKeyHex: string;
  readonly masterSecret: Uint8Array;
}): string {
  const realDataDir = resolveCanonicalDataDir(params.dataDir);
  const payload = `cimedic-host-custody-v2:${realDataDir}:${params.outboxId}:${params.goalId}:${params.taskId}:${params.role}:seatbelt:${params.custodyKeyHex.toLowerCase()}`;
  return nodeCryptoSeal.createHmac("sha256", params.masterSecret).update(payload, "utf8").digest("hex");
}

export function verifyHostCustodySealHmac(params: {
  readonly dataDir: string;
  readonly outboxId: string;
  readonly goalId: string;
  readonly taskId: string;
  readonly role: "worker" | "review" | "precheck";
  readonly custodyKeyHex: string;
  readonly sealHex: string;
  readonly masterSecret: Uint8Array;
}): boolean {
  if (!/^[0-9a-f]{64}$/i.test(params.sealHex) || !/^[0-9a-f]{64}$/i.test(params.custodyKeyHex)) {
    return false;
  }
  try {
    const expectedHex = computeHostCustodySealHmac(params);
    const expectedBuf = Buffer.from(expectedHex, "hex");
    const actualBuf = Buffer.from(params.sealHex.toLowerCase(), "hex");
    return expectedBuf.length === actualBuf.length && nodeCryptoSeal.timingSafeEqual(expectedBuf, actualBuf);
  } catch {
    return false;
  }
}

function isSafeCustodyKeyId(outboxId: string): boolean {
  return (
    outboxId.length > 0 &&
    outboxId.length <= 160 &&
    outboxId !== "." &&
    outboxId !== ".." &&
    !outboxId.includes("..") &&
    SAFE_CUSTODY_OUTBOX_ID_RE.test(outboxId)
  );
}

function setBoundedCache(cacheKey: string, entry: CustodyKeyInfo): void {
  if (keyByOutbox.has(cacheKey)) {
    keyByOutbox.delete(cacheKey);
  }
  keyByOutbox.set(cacheKey, entry);
  while (keyByOutbox.size > MAX_RETAINED_KEYS) {
    const oldest = keyByOutbox.keys().next().value;
    if (oldest === undefined) break;
    keyByOutbox.delete(oldest);
  }
}

export function resolveHostCustodyKeyDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), HOST_CUSTODY_KEYS_DIRNAME);
}

export function registerSupervisorCustodyKey(
  outboxId: string,
  keyHex: string,
  dataDir?: string,
  opts?: {
    readonly persistToDisk?: boolean;
    readonly goalId?: string;
    readonly taskId?: string;
    readonly role?: "worker" | "review" | "precheck";
    readonly writeConfinement?: "seatbelt" | "none";
  },
): void {
  if (!outboxId || !/^[0-9a-f]{64}$/i.test(keyHex)) return;
  const normalized = keyHex.toLowerCase();
  if (typeof dataDir === "string" && dataDir.length > 0) {
    if (opts?.persistToDisk === true) {
      if (!isSafeCustodyKeyId(outboxId)) {
        throw new Error(`unsafe custody key outboxId: ${outboxId}`);
      }
      // R19-04 (A1 #3 / A2 #3): NEVER persist the plaintext HMAC key. Seal it with AES-256-GCM under the
      // host-only master secret with the run identity bound as AAD.
      const masterSecret = getHostCustodyMasterSecret({ autoInitialize: true });
      if (masterSecret === null) {
        throw new Error("host custody master secret unavailable for disk key seal");
      }
      const sealed = sealCustodyKeyForDisk(normalized, masterSecret, {
        dataDir,
        outboxId,
        ...(opts.goalId !== undefined ? { goalId: opts.goalId } : {}),
        ...(opts.taskId !== undefined ? { taskId: opts.taskId } : {}),
        ...(opts.role !== undefined ? { role: opts.role } : {}),
        ...(opts.writeConfinement !== undefined ? { writeConfinement: opts.writeConfinement } : {}),
      });
      const keyPath = path.join(resolveHostCustodyKeyDir(dataDir), `${outboxId}.key`);
      atomicSafeWriteFile(dataDir, keyPath, sealed, 0o600);
    }
    const scopedKey = `${path.resolve(dataDir)}\0${outboxId}`;
    setBoundedCache(scopedKey, { key: normalized, source: "memory" });
    return;
  }
  setBoundedCache(outboxId, { key: normalized, source: "memory" });
}

export function evictSupervisorCustodyMemoryKey(outboxId: string, dataDir?: string): void {
  if (!outboxId) return;
  if (typeof dataDir === "string" && dataDir.length > 0) {
    keyByOutbox.delete(`${path.resolve(dataDir)}\0${outboxId}`);
  }
  keyByOutbox.delete(outboxId);
}

export function getSupervisorCustodyKeyInfo(
  outboxId: string,
  dataDir?: string,
  opts?: {
    readonly allowDiskFallback?: boolean;
    readonly kernelCustodyVerified?: boolean;
    readonly probeSeatbeltFn?: () => WriteConfinement;
  },
): CustodyKeyInfo | undefined {
  if (!outboxId) return undefined;
  if (typeof dataDir === "string" && dataDir.length > 0) {
    const scopedKey = `${path.resolve(dataDir)}\0${outboxId}`;
    const cached = keyByOutbox.get(scopedKey);
    if (cached !== undefined) {
      if (cached.source === "memory") {
        return cached;
      }
      keyByOutbox.delete(scopedKey);
    }
    // R18-02 (A1 #2, A2 #3): Authorize cross-process disk custody key loading on Darwin Seatbelt
    // IF AND ONLY IF `.host-run-state/<outboxId>.json` records `write_confinement === "seatbelt"`,
    // `key_source === "disk"`, AND `timingSafeEqual` verifies `host_seal_hmac` against the host-only
    // master secret (`CIMEDIC_CUSTODY_MASTER_KEY || DATABASE_URL`) over the loaded key + bound metadata!
    // Forged same-UID disk files lacking a valid host-secret seal ALWAYS fail closed (`undefined`).
    const seatbeltOk =
      opts?.allowDiskFallback === true &&
      process.platform === "darwin" &&
      (opts.probeSeatbeltFn ? opts.probeSeatbeltFn() === "seatbelt" : hostSeatbeltAvailable());
    if (seatbeltOk && isSafeCustodyKeyId(outboxId)) {
      const hostState = readHostRunState(dataDir, outboxId);
      const hostRecord = hostState.status === "ok" ? hostState.record : null;
      const sealHex = hostRecord?.host_seal_hmac;
      if (
        hostRecord !== null &&
        hostRecord.write_confinement === "seatbelt" &&
        hostRecord.key_source === "disk" &&
        typeof sealHex === "string" &&
        getHostCustodyMasterKeyCandidates().length > 0
      ) {
        const keyPath = path.join(resolveHostCustodyKeyDir(dataDir), `${outboxId}.key`);
        const read = readBoundedRegularFileWithin(dataDir, keyPath, MAX_KEY_FILE_BYTES);
        if (read.ok) {
          const envelope = Buffer.from(read.bytes).toString("utf8");
          // R19-04 (A1 #3 / A2 #3): try EVERY configured host-only master-key candidate for BOTH the
          // AES-256-GCM open and the `host_seal_hmac` verification, so a rotated `DATABASE_URL` keeps
          // cross-restart recoverability while any host token remains. ANY mismatch fails closed.
          const binding: CustodyKeyDiskBinding = {
            dataDir,
            outboxId,
            goalId: hostRecord.goal_id,
            taskId: hostRecord.task_id,
            role: hostRecord.role,
            writeConfinement: "seatbelt",
          };
          for (const candidate of getHostCustodyMasterKeyCandidates()) {
            const opened = openCustodyKeyFromDisk(envelope, candidate.key, binding);
            if (opened === null) continue;
            if (
              verifyHostCustodySealHmac({
                dataDir,
                outboxId,
                goalId: hostRecord.goal_id,
                taskId: hostRecord.task_id,
                role: hostRecord.role,
                custodyKeyHex: opened,
                sealHex,
                masterSecret: candidate.key,
              })
            ) {
              return { key: opened, source: "disk", sealVerified: true };
            }
            return undefined;
          }
          return undefined;
        }
        if (read.code !== "ENOENT") {
          // Corrupt/symlink/non-regular/oversized custody key file -> fail closed!
          return undefined;
        }
      }
    }
  }
  const unscoped = keyByOutbox.get(outboxId);
  if (unscoped && unscoped.source === "memory") {
    return unscoped;
  }
  return undefined;
}

export function getSupervisorCustodyKey(
  outboxId: string,
  dataDir?: string,
  opts?: {
    readonly allowDiskFallback?: boolean;
    readonly kernelCustodyVerified?: boolean;
    readonly probeSeatbeltFn?: () => WriteConfinement;
  },
): string | undefined {
  return getSupervisorCustodyKeyInfo(outboxId, dataDir, opts)?.key;
}
