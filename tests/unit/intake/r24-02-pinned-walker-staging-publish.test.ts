// R24-02 Canon TDD (A1 #2 + A2 #4): kernel-pinned single-segment directory walk from `/` plus a
// controlled mode-0o700 staging publish. Fault injection sits at the node:fs boundary:
//  (a) an upper writable ancestor is swapped to a symlink RIGHT BEFORE the child `mkdirSync` ->
//      rejected with 0 bystander dirs/files created;
//  (b) the parent is swapped RIGHT BEFORE `renameSync` (at the pre-rename `payload` inode check)
//      when the output already exists -> rejected with the original output bytes & inode intact;
//  (c) an `EEXIST` collision on the staged payload preserves the pre-existing file untouched.
import {
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandRunnerFactory, runLocalCi } from "../../../src/intake/index.js";
import { writeStaticFixturesLock } from "../../../src/intake/application/fixtures-lock.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

const inject = vi.hoisted(() => ({
  mode: "none" as "none" | "mkdir_swap" | "payload_lstat_swap" | "payload_eexist",
  childLeaf: "",
  walkRoot: "",
  walkRootMoved: "",
  bystander: "",
  parentDir: "",
  movedDir: "",
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    default: actual,
    mkdirSync: ((path: Parameters<typeof actual.mkdirSync>[0], opts?: Parameters<typeof actual.mkdirSync>[1]) => {
      if (inject.mode === "mkdir_swap" && basename(String(path)) === inject.childLeaf) {
        inject.mode = "none";
        actual.renameSync(inject.walkRoot, inject.walkRootMoved);
        actual.symlinkSync(inject.bystander, inject.walkRoot);
      }
      return actual.mkdirSync(path, opts);
    }) as typeof actual.mkdirSync,
    lstatSync: ((target: Parameters<typeof actual.lstatSync>[0]) => {
      if (inject.mode === "payload_lstat_swap" && basename(String(target)) === "payload") {
        inject.mode = "none";
        actual.renameSync(inject.parentDir, inject.movedDir);
        actual.symlinkSync(inject.bystander, inject.parentDir);
      }
      return actual.lstatSync(target);
    }) as typeof actual.lstatSync,
    openSync: ((path: string, flags?: number, mode?: number) => {
      const excl = constants.O_CREAT | constants.O_EXCL;
      if (
        inject.mode === "payload_eexist" &&
        typeof flags === "number" &&
        (flags & excl) === excl &&
        basename(String(path)) === "payload"
      ) {
        inject.mode = "none";
        if (!actual.existsSync(path)) {
          actual.writeFileSync(path, "SENTINEL_BYTES_INTACT", { mode: 0o600 });
        }
        throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      }
      return actual.openSync(path, flags as number, mode as number);
    }) as typeof actual.openSync,
  };
});

function fakeRunner() {
  return CommandRunnerFactory.create("fake", {
    run: async () => ({ status: "exited", exitCode: 1, output: "# fail\n" }),
  }).port;
}

describe("R24-02 kernel-pinned directory walk and controlled staging publish", () => {
  afterEach(() => {
    inject.mode = "none";
  });

  it("A1 #2: --prepare-only --out upper ancestor swapped right before child mkdirSync creates 0 bystander entries", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r24-02-mkdir-"));
    try {
      const walkRoot = join(tmp, "walk-root");
      const walkRootMoved = join(tmp, "walk-root-moved");
      const bystander = join(tmp, "bystander");
      mkdirSync(walkRoot);
      mkdirSync(bystander);
      const childLeaf = "r24-02-out-parent";
      const outFile = join(walkRoot, childLeaf, "prepared.json");
      inject.mode = "mkdir_swap";
      inject.childLeaf = childLeaf;
      inject.walkRoot = walkRoot;
      inject.walkRootMoved = walkRootMoved;
      inject.bystander = bystander;
      let stderr = "";
      const exit = await runLocalCi(
        ["--fixture", "shop", "--scenario", "off-by-one", "--prepare-only", "--out", outFile],
        {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          env: { CIMEDIC_DATA_DIR: join(tmp, "data") },
          cwd: tmp,
          runner: fakeRunner(),
          submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
          stdout: () => {},
          stderr: (s) => {
            stderr += s;
          },
        },
      );
      expect(exit, `stderr=${stderr}`).not.toBe(0);
      expect(readdirSync(bystander), "swapped ancestor must create 0 dirs/files in the bystander").toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A2 #4: writeStaticFixturesLock upper ancestor swapped right before child mkdirSync creates 0 bystander entries", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r24-02-lockmkdir-"));
    try {
      const walkRoot = join(tmp, "walk-root");
      const walkRootMoved = join(tmp, "walk-root-moved");
      const bystander = join(tmp, "bystander");
      mkdirSync(walkRoot);
      mkdirSync(bystander);
      const childLeaf = "r24-02-lock-parent";
      const outPath = join(walkRoot, childLeaf, "TRUSTED.lock.candidate");
      inject.mode = "mkdir_swap";
      inject.childLeaf = childLeaf;
      inject.walkRoot = walkRoot;
      inject.walkRootMoved = walkRootMoved;
      inject.bystander = bystander;
      expect(() =>
        writeStaticFixturesLock({
          repoRoot: REPO_ROOT,
          fixturesRoot: join(REPO_ROOT, "fixtures"),
          outPath,
        }),
      ).toThrow();
      expect(readdirSync(bystander), "swapped ancestor must create 0 dirs/files in the bystander").toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("A1 #2: --prepare-only --out parent swapped right before rename preserves existing output bytes & inode", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r24-02-rename-"));
    try {
      const outParent = join(tmp, "out-parent");
      const movedDir = join(tmp, "out-parent-moved");
      const bystander = join(tmp, "bystander");
      mkdirSync(outParent);
      mkdirSync(bystander);
      const outFile = join(outParent, "prepared.json");
      writeFileSync(outFile, "ORIGINAL_BYTES", { mode: 0o600 });
      const origIno = lstatSync(outFile).ino;
      inject.mode = "payload_lstat_swap";
      inject.parentDir = outParent;
      inject.movedDir = movedDir;
      inject.bystander = bystander;
      let stderr = "";
      const exit = await runLocalCi(
        ["--fixture", "shop", "--scenario", "off-by-one", "--prepare-only", "--out", outFile],
        {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          env: { CIMEDIC_DATA_DIR: join(tmp, "data") },
          cwd: tmp,
          runner: fakeRunner(),
          submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
          stdout: () => {},
          stderr: (s) => {
            stderr += s;
          },
        },
      );
      expect(exit, `stderr=${stderr}`).not.toBe(0);
      expect(readFileSync(join(movedDir, "prepared.json"), "utf8")).toBe("ORIGINAL_BYTES");
      expect(lstatSync(join(movedDir, "prepared.json")).ino).toBe(origIno);
      expect(existsSync(join(bystander, "prepared.json"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A2 #4: writeStaticFixturesLock parent swapped right before rename preserves existing candidate bytes & inode", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r24-02-lockrename-"));
    try {
      const outParent = join(tmp, "out-parent");
      const movedDir = join(tmp, "out-parent-moved");
      const bystander = join(tmp, "bystander");
      mkdirSync(outParent);
      mkdirSync(bystander);
      const outPath = join(outParent, "TRUSTED.lock.candidate");
      writeFileSync(outPath, "ORIGINAL_BYTES", { mode: 0o644 });
      const origIno = lstatSync(outPath).ino;
      inject.mode = "payload_lstat_swap";
      inject.parentDir = outParent;
      inject.movedDir = movedDir;
      inject.bystander = bystander;
      expect(() =>
        writeStaticFixturesLock({
          repoRoot: REPO_ROOT,
          fixturesRoot: join(REPO_ROOT, "fixtures"),
          outPath,
        }),
      ).toThrow();
      expect(readFileSync(join(movedDir, "TRUSTED.lock.candidate"), "utf8")).toBe("ORIGINAL_BYTES");
      expect(lstatSync(join(movedDir, "TRUSTED.lock.candidate")).ino).toBe(origIno);
      expect(existsSync(join(bystander, "TRUSTED.lock.candidate"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("A2 #4: writeStaticFixturesLock EEXIST on staged payload preserves the pre-existing collision file untouched", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r24-02-lockeexist-"));
    try {
      const outParent = join(tmp, "out-parent");
      mkdirSync(outParent);
      const outPath = join(outParent, "TRUSTED.lock.candidate");
      inject.mode = "payload_eexist";
      expect(() =>
        writeStaticFixturesLock({
          repoRoot: REPO_ROOT,
          fixturesRoot: join(REPO_ROOT, "fixtures"),
          outPath,
        }),
      ).toThrow();
      expect(existsSync(outPath)).toBe(false);
      const staging = readdirSync(outParent).find((n) => n.startsWith(".trusted-lock-cand-"));
      expect(staging, "staging dir holding the collision payload must survive").toBeDefined();
      expect(readFileSync(join(outParent, staging!, "payload"), "utf8")).toBe("SENTINEL_BYTES_INTACT");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});