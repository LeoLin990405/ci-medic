// R21-05: an internal filesystem failure on upload must reach the caller as
// StoreUnavailable with no host path and no cause. A leaf that disappears
// before realpath is missing evidence. A caller callback is not rewritten.
import { mkdirSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const BODY = new TextEncoder().encode("r21-05-body");

const control = vi.hoisted(() => ({
  hostPath: "",
  failLstat: false,
  lstatSeen: 0,
  failLstatAfter: 0,
  failFileFstat: false,
  fileFstats: 0,
  failFileFstatAfter: 0,
  failRealpath: "",
  failRealpathCode: "ENOENT",
  reset(): void {
    control.hostPath = "";
    control.failLstat = false;
    control.lstatSeen = 0;
    control.failLstatAfter = 0;
    control.failFileFstat = false;
    control.fileFstats = 0;
    control.failFileFstatAfter = 0;
    control.failRealpath = "";
    control.failRealpathCode = "ENOENT";
  },
}));

const osError = vi.hoisted(() => {
  return (code: string, syscall: string, path: string): Error => {
    const error = new Error(`${code}: ${syscall} failed, ${syscall} '${path}'`) as Error & { code?: string };
    error.code = code;
    return error;
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs");
  return {
    ...actual,
    lstatSync: (path: actual.PathLike): ReturnType<typeof actual.lstatSync> => {
      const name = String(path);
      if (control.failLstat) {
        control.lstatSeen += 1;
        if (control.lstatSeen > control.failLstatAfter) throw osError("EIO", "lstat", name);
      }
      return actual.lstatSync(path);
    },
    fstatSync: (fd: number): ReturnType<typeof actual.fstatSync> => {
      const info = actual.fstatSync(fd);
      if (control.failFileFstat && info.isFile()) {
        control.fileFstats += 1;
        if (control.fileFstats > control.failFileFstatAfter) throw osError("EIO", "fstat", control.hostPath);
      }
      return info;
    },
    lstat: (path: actual.PathLike, callback: (error: Error | null, info?: ReturnType<typeof actual.lstatSync>) => void) => {
      try {
        const name = String(path);
        if (control.failLstat) {
          control.lstatSeen += 1;
          if (control.lstatSeen > control.failLstatAfter) {
            callback(osError("EIO", "lstat", name));
            return;
          }
        }
        callback(null, actual.lstatSync(path));
      } catch (error) {
        callback(error as Error);
      }
    },
    fstat: (fd: number, callback: (error: Error | null, info?: ReturnType<typeof actual.fstatSync>) => void) => {
      try {
        const info = actual.fstatSync(fd);
        if (control.failFileFstat && info.isFile()) {
          control.fileFstats += 1;
          if (control.fileFstats > control.failFileFstatAfter) {
            callback(osError("EIO", "fstat", control.hostPath));
            return;
          }
        }
        callback(null, info);
      } catch (error) {
        callback(error as Error);
      }
    },
    realpathSync: (path: actual.PathLike): string => {
      const name = String(path);
      if (control.failRealpath !== "" && name.includes(control.failRealpath)) {
        throw osError(control.failRealpathCode, "realpath", name);
      }
      return actual.realpathSync(name);
    },
    realpath: (path: actual.PathLike, options: unknown, cb?: (error: Error | null, resolved: string) => void) => {
      const done = typeof options === "function"
        ? options as (error: Error | null, resolved: string) => void
        : cb!;
      const name = String(path);
      if (control.failRealpath !== "" && name.includes(control.failRealpath)) {
        done(osError(control.failRealpathCode, "realpath", name), "");
        return;
      }
      try {
        done(null, actual.realpathSync(name));
      } catch (error) {
        done(error as Error, "");
      }
    },
  };
});

interface Store {
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
}

class UploadDb {
  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    if (sql.includes("SELECT 1 FROM artifact_refs")) return { rows: [{ ok: 1 }] };
    if (sql.includes("leased_until > clock_timestamp()")) return { rows: [{ sha256: "live" }] };
    return { rows: [] };
  }
}

async function openStore(dir: string, hooks?: { beforeArtifactRename?: () => void }): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: UploadDb, config: unknown, hooks?: { beforeArtifactRename?: () => void }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, new UploadDb(), { tenant_id: "default", data_dir: dir, host_id: "host-a" }, hooks);
  return store;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Message text walking a cause chain, the way a caller can read it. */
function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === "object") {
      const message = (current as { message?: unknown }).message;
      if (typeof message === "string") parts.push(message);
      current = (current as { cause?: unknown }).cause;
    } else {
      parts.push(String(current));
      current = undefined;
    }
  }
  return parts.join("\n");
}

it("R21-05 an lstat failure on upload is a sanitized StoreUnavailable", async () => {
  const dir = dataDir("r21-05-lstat");
  const store = await openStore(dir);
  control.hostPath = dir;
  control.failLstat = true;
  // exists() lstats the data directory once. The ancestor check lstats it again.
  control.failLstatAfter = 1;
  let thrown: unknown;
  try {
    await store.putBlob(BODY).catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(errorText(thrown)).not.toContain(dir);
  expect((thrown as { cause?: { code?: string } } | undefined)?.cause?.code).toBe("EIO");
});

it("R21-05 an fstat failure on the publish readback is a sanitized StoreUnavailable", async () => {
  const dir = dataDir("r21-05-fstat");
  const store = await openStore(dir);
  control.hostPath = dir;
  control.failFileFstat = true;
  // The stage write fstats the temp once. The publish readback fstats it again.
  control.failFileFstatAfter = 1;
  let thrown: unknown;
  try {
    await store.putBlob(BODY).catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(errorText(thrown)).not.toContain(dir);
  expect((thrown as { cause?: { code?: string } } | undefined)?.cause?.code).toBe("EIO");
});

it("R21-05 getArtifact answers null when the leaf vanishes before realpath", async () => {
  const dir = dataDir("r21-05-vanish");
  const store = await openStore(dir);
  const saved = await store.putBlob(BODY);
  control.failRealpath = saved.sha256;
  control.failRealpathCode = "ENOENT";
  let outcome: Uint8Array | null | undefined;
  let thrown: unknown;
  try {
    outcome = await store.getArtifact(GOAL, saved.sha256).catch((error: unknown) => {
      thrown = error;
      return undefined;
    });
  } finally {
    control.reset();
  }
  expect(thrown).toBeUndefined();
  expect(outcome).toBeNull();
});

it("R21-05 a caller callback error is not rewritten on upload", async () => {
  const dir = dataDir("r21-05-callback");
  const raised = new Error("keep-user-callback");
  const store = await openStore(dir, {
    beforeArtifactRename() {
      throw raised;
    },
  });
  let thrown: unknown;
  try {
    await store.putBlob(BODY).catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expect(thrown).toBe(raised);
});
