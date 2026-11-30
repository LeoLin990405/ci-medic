// The release file is a regular file to lstat, but the opened descriptor is not.
// vi.mock is file-scoped so the other factory tests keep the real fstatSync.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../../helpers/importOrFail.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    fstatSync(fd: number) {
      const real = actual.fstatSync(fd);
      if (real.isDirectory()) return real;
      return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false };
    },
  };
});

it("does not accept a release file whose opened descriptor is not a regular file", async () => {
  const createFaultsFactory = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createFaultsFactory",
  );
  const dir = mkdtempSync(join(tmpdir(), "c4-fstat-"));
  const point = "disp.after_spawn";
  writeFileSync(join(dir, `${point}.release`), "");
  const warns: string[] = [];
  const faults = createFaultsFactory({ nodeEnv: "test" }).create("env", {
    pauseDir: dir,
    warn: (line: string) => warns.push(line),
  }).port;
  vi.useFakeTimers();
  try {
    let settled = false;
    const pending = faults.pause(point).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    await pending;
    expect(warns).toEqual([`pause.timeout ${point}`]);
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
