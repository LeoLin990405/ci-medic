// LOCK-verified schema documents. workcopy may read files; contracts/ stays pure.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

const LOCK_KEY = /^contracts\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.schema\.json$/;

export type LockedLookup =
  | { state: "absent" }
  | { state: "mismatch" }
  | { state: "ok"; document: unknown };

function flags(): number {
  return constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
}

/** Read a regular non-symlink file. The byte cap uses fstat; lstat has no size. */
function readRegular(path: string, cap: number): string | undefined {
  let fd: number | undefined;
  try {
    const listed = lstatSync(path);
    if (listed.isSymbolicLink() || !listed.isFile()) return undefined;
    fd = openSync(path, flags());
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > cap || info.dev !== listed.dev || info.ino !== listed.ino) return undefined;
    return readFileSync(fd, "utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* the descriptor is already closed */ }
    }
  }
}

/** One schema named by `contracts/<rel>` whose bytes match `LOCK.json`. Re-hashed on every call. */
export function lookupLockedSchema(contractsDir: string, rel: string): LockedLookup {
  if (typeof contractsDir !== "string" || contractsDir.length === 0) return { state: "absent" };
  if (typeof rel !== "string" || rel.length === 0 || rel.startsWith("/") || rel.includes("..")) return { state: "absent" };
  const key = `contracts/${rel}`;
  if (!LOCK_KEY.test(key)) return { state: "absent" };
  return verify(join(contractsDir, "LOCK.json"), join(contractsDir, rel), key);
}

function verify(lockPath: string, filePath: string, key: string): LockedLookup {
  const lockText = readRegular(lockPath, 1024 * 1024);
  if (lockText === undefined) return { state: "absent" };
  let lock: unknown;
  try {
    lock = JSON.parse(lockText) as unknown;
  } catch {
    return { state: "absent" };
  }
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) return { state: "absent" };
  const table = lock as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(table, key)) return { state: "absent" };
  const digest = table[key];
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) return { state: "mismatch" };
  const text = readRegular(filePath, 2 * 1024 * 1024);
  if (text === undefined) return { state: "mismatch" };
  if (createHash("sha256").update(text).digest("hex") !== digest) return { state: "mismatch" };
  try {
    const document = JSON.parse(text) as unknown;
    if (!document || typeof document !== "object" || Array.isArray(document)) return { state: "mismatch" };
    return { state: "ok", document };
  } catch {
    return { state: "mismatch" };
  }
}
