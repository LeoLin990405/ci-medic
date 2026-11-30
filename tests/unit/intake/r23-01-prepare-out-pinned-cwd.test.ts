// R23-01 Canon TDD: kernel-cwd vnode-pinned single-segment --prepare-only --out publish.
import { constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandRunnerFactory, runLocalCi } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const inject = vi.hoisted(() => ({
  mode: "none" as "none" | "pre_rename" | "eexist",
  parentDir: "",
  movedDir: "",
  outLeaf: "prepared.json",
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (target: Parameters<typeof actual.lstatSync>[0]) => {
      if (inject.mode === "pre_rename" && basename(String(target)) === inject.outLeaf) {
        try {
          actual.renameSync(inject.parentDir, inject.movedDir);
          actual.symlinkSync(inject.movedDir, inject.parentDir);
        } catch {
          // best effort
        }
        inject.mode = "none";
      }
      return actual.lstatSync(target);
    },
    openSync: ((path: string, flags?: number, mode?: number) => {
      const excl = constants.O_CREAT | constants.O_EXCL;
      if (
        inject.mode === "eexist" &&
        typeof flags === "number" &&
        (flags & excl) === excl &&
        (String(path).includes(".cimedic-prepare-") || basename(String(path)) === "payload")
      ) {
        if (!actual.existsSync(path)) {
          actual.writeFileSync(path, "SENTINEL_BYTES_INTACT", { mode: 0o600 });
        }
        throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      }
      return actual.openSync(path, flags as number, mode as number);
    }) as typeof actual.openSync,
  };
});

describe("R23-01 --prepare-only --out pinned cwd vnode single-segment publish", () => {
  afterEach(() => {
    inject.mode = "none";
  });

  it("A1 #2: parentDir swapped after final pre-rename check aborts with 0 published bytes in bystander", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r23-01-rename-"));
    try {
      const outParent = join(tmp, "out-parent");
      const movedDir = join(tmp, "out-parent-moved");
      mkdirSync(outParent, { recursive: true });
      const outFile = join(outParent, "prepared.json");
      inject.parentDir = outParent;
      inject.movedDir = movedDir;
      inject.mode = "pre_rename";
      let stderr = "";
      const exit = await runLocalCi(
        ["--fixture", "shop", "--scenario", "off-by-one", "--prepare-only", "--out", outFile],
        {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          env: { CIMEDIC_DATA_DIR: join(tmp, "data") },
          cwd: tmp,
          runner: CommandRunnerFactory.create("fake", {
            run: async () => ({ status: "exited", exitCode: 1, output: "# fail\n" }),
          }).port,
          submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
          stdout: () => {},
          stderr: (s) => {
            stderr += s;
          },
        },
      );
      expect(exit).not.toBe(0);
      expect(stderr.toLowerCase()).toMatch(/symlink|safely|parent/);
      expect(existsSync(join(movedDir, "prepared.json"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A2 #1: EEXIST on tmp leaf leaves pre-existing collision file 100% intact", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r23-01-eexist-"));
    try {
      const outParent = join(tmp, "out-parent");
      mkdirSync(outParent, { recursive: true });
      const outFile = join(outParent, "prepared.json");
      inject.mode = "eexist";
      let stderr = "";
      const exit = await runLocalCi(
        ["--fixture", "shop", "--scenario", "off-by-one", "--prepare-only", "--out", outFile],
        {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          env: { CIMEDIC_DATA_DIR: join(tmp, "data") },
          cwd: tmp,
          runner: CommandRunnerFactory.create("fake", {
            run: async () => ({ status: "exited", exitCode: 1, output: "# fail\n" }),
          }).port,
          submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
          stdout: () => {},
          stderr: (s) => {
            stderr += s;
          },
        },
      );
      expect(exit).not.toBe(0);
      expect(stderr.toLowerCase()).toContain("safely");
      const sentinel = readdirSync(outParent).find((n) => n.startsWith(".cimedic-prepare-"));
      expect(sentinel, "pre-existing tmp collision file must survive failed prepare").toBeDefined();
      // R24-02: the collision file may sit directly in outParent (legacy) or inside a private staging dir.
      const sentinelDirEntry = join(outParent, sentinel!);
      const sentinelPath = existsSync(join(sentinelDirEntry, "payload"))
        ? join(sentinelDirEntry, "payload")
        : sentinelDirEntry;
      expect(readFileSync(sentinelPath, "utf8")).toBe("SENTINEL_BYTES_INTACT");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});