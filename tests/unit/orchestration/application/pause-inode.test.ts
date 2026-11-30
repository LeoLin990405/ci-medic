// R4-06: a pause directory replaced after the ancestor check must not receive markers.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../../helpers/importOrFail.js";

const pauseState = globalThis as { __c4PauseDir?: string; __c4PauseSeen?: number };

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync(path: string) {
      const stat = actual.lstatSync(path);
      if (pauseState.__c4PauseDir !== undefined && String(path) === pauseState.__c4PauseDir) {
        const seen = (pauseState.__c4PauseSeen ?? 0) + 1;
        pauseState.__c4PauseSeen = seen;
        if (seen > 1) {
          return {
            dev: stat.dev,
            ino: stat.ino + 1,
            isSymbolicLink: () => false,
            isDirectory: () => true,
            isFile: () => false,
          };
        }
      }
      return stat;
    },
  };
});

it("refuses the pause marker when the directory inode changes after the ancestor check", async () => {
  const createFaultsFactory = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createFaultsFactory",
  );
  const dir = mkdtempSync(join(tmpdir(), "c4-pause-inode-"));
  pauseState.__c4PauseDir = dir;
  pauseState.__c4PauseSeen = 0;
  const point = "disp.after_claim";
  const faults = createFaultsFactory({ nodeEnv: "test" }).create("env", { pauseDir: dir }).port;
  try {
    const outcome = await Promise.race([
      faults.pause(point).then(() => "resolved", (error: { code?: string }) => error.code ?? "error"),
      new Promise<string>((resolve) => {
        setTimeout(() => resolve("hung"), 200);
      }),
    ]);
    expect(outcome).toBe("ELOOP");
    expect(existsSync(join(dir, `${point}.waiting`))).toBe(false);
  } finally {
    pauseState.__c4PauseDir = undefined;
    rmSync(dir, { recursive: true, force: true });
  }
});
