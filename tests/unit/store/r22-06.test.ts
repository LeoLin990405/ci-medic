// R22-06: a filesystem failure inside putBlob reaches the caller as
// StoreUnavailable, with the errno kept on a sanitized cause. A caller
// callback error is still that same object.
import { mkdirSync } from "node:fs";
import { inspect } from "node:util";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r22-06-body");

const control = vi.hoisted(() => ({
  kind: "" as "" | "dir" | "file",
  which: 0,
  seen: 0,
  reset(): void {
    control.kind = "";
    control.which = 0;
    control.seen = 0;
  },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs");
  return {
    ...actual,
    fstatSync: ((fd: number) => {
      const info = actual.fstatSync(fd);
      const kind = info.isDirectory() ? "dir" : info.isFile() ? "file" : "";
      if (control.kind !== "" && kind === control.kind) {
        control.seen += 1;
        if (control.seen === control.which) {
          const error = new Error(`EIO: fstat failed, fstat '${String(fd)}'`) as NodeJS.ErrnoException;
          error.code = "EIO";
          throw error;
        }
      }
      return info;
    }) as typeof actual.fstatSync,
    fstat: (fd: number, callback: (error: Error | null, info?: ReturnType<typeof actual.fstatSync>) => void) => {
      try {
        const info = actual.fstatSync(fd);
        const kind = info.isDirectory() ? "dir" : info.isFile() ? "file" : "";
        if (control.kind !== "" && kind === control.kind) {
          control.seen += 1;
          if (control.seen === control.which) {
            const error = new Error(`EIO: fstat failed, fstat '${String(fd)}'`) as NodeJS.ErrnoException;
            error.code = "EIO";
            callback(error);
            return;
          }
        }
        callback(null, info);
      } catch (error) {
        callback(error as Error);
      }
    },
  };
});

class UploadDb {
  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    if (sql.includes("SELECT 1 FROM artifact_refs")) return { rows: [{ ok: 1 }] };
    if (sql.includes("leased_until > clock_timestamp()")) return { rows: [{ sha256: "live" }] };
    return { rows: [] };
  }
}

interface Store {
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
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

async function putFailing(label: string, kind: "dir" | "file", which: number): Promise<unknown> {
  const dir = dataDir(label);
  const store = await openStore(dir);
  control.kind = kind;
  control.which = which;
  control.seen = 0;
  let thrown: unknown;
  try {
    await store.putBlob(BODY).catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect((thrown as { cause?: { code?: string } } | undefined)?.cause?.code).toBe("EIO");
  expect(errorText(thrown)).not.toContain(dir);
  expect(inspect(thrown)).not.toContain(dir);
  return thrown;
}

it("R22-06 openRoot fstat failure is a StoreUnavailable with its errno cause", async () => {
  await putFailing("r22-06-open-root", "dir", 1);
});

it("R22-06 pinned directory fstat failure is a StoreUnavailable with its errno cause", async () => {
  await putFailing("r22-06-pin", "dir", 4);
});

it("R22-06 the second publish readback fstat failure keeps its errno cause", async () => {
  await putFailing("r22-06-readback", "file", 2);
});

it("R22-06 a caller callback error is not rewritten on upload", async () => {
  const dir = dataDir("r22-06-callback");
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
