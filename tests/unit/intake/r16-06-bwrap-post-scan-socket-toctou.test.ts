// R16-06 Canon TDD regression tests (A2 #5 / A1 Imp #3: C7-INT-02/02a [write-outside], design D-7):
// 1. `buildLinuxBwrapArgs` MUST refuse live `--ro-bind` of any host system/config directory (`systemRoDirs` /
//    `etcRoPaths`) where non-root/same-UID processes hold write permissions (`unsafe_writable_mount_dir`),
//    and `CommandRunner` refuses pre-exec (`isolation_unavailable`, 0 target executions).
// 2. Non-root runtime directories (`shared-kernel`, `node_modules/<ajv-pkg>`, custom non-root node `lib`)
//    MUST NEVER be live `--ro-bind` mounted; when `runtimeStageDir` is supplied they are staged into a
//    runner-owned read-only snapshot (`0o500` dirs / `0o400` regular files, verified `0`-socket after staging)
//    so sockets/files created in the live host dir post-scan are completely invisible inside `bwrap`!
// 3. `scanDirectoryForUnixSocketsStrict` verifies directory `(dev, ino, mtimeMs, ctimeMs)` stability across
//    scan and fails closed (`mount_scan_unstable`) if a directory mutates mid-scan.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildLinuxBwrapArgs,
  CommandRunnerFactory,
  removeReadOnlyTree,
  resetFixture,
  scanDirectoryForUnixSocketsStrict,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

function prepareBoundSnapshot(dataDir: string, runId: string) {
  const issuedRoot = getSharedIssuedFixtureRepoRoot();
  const lock = JSON.parse(readFileSync(join(issuedRoot, "fixtures", "TRUSTED.lock"), "utf8")) as {
    entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
  };
  const shopEntry = lock.entries.find((e) => e.name === "shop")!;
  const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
  const wc = resetFixture("shop", "off-by-one", { repoRoot: issuedRoot, dataDir });
  const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
  if (!snap.ok || !snap.dir) throw new Error(`snapshot failed: ${JSON.stringify(snap)}`);

  const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
  mkdirSync(snapParent, { recursive: true, mode: 0o700 });
  const boundCopy = join(snapParent, "work");
  chmodSync(snap.dir, 0o700);
  renameSync(snap.dir, boundCopy);
  chmodSync(boundCopy, 0o500);
  writeFileSync(
    join(snapParent, ".cimedic-snapshot.json"),
    JSON.stringify({ run_id: runId, pgid: null, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
    { mode: 0o600 },
  );
  return { shopEntry, scEntry, snapParent, boundCopy };
}

describe("R16-06 bwrap post-scan Unix socket TOCTOU protection", () => {
  it("A2 #5 / A1 Imp #3: refuses live --ro-bind of writable/same-UID host system/config dirs and fails closed pre-exec (0 execs)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r16-06-writable-sysdir-"));
    try {
      const scratchDir = join(tmp, "scratch");
      const snapshotDir = join(tmp, "snapshot");
      const stageDir = join(tmp, "ro-stage");
      const writableSysDir = join(tmp, "same-uid-sys-lib");
      const writableEtcDir = join(tmp, "same-uid-etc-ssl");
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      mkdirSync(snapshotDir, { recursive: true, mode: 0o500 });
      mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      mkdirSync(writableSysDir, { recursive: true, mode: 0o700 });
      mkdirSync(writableEtcDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(writableSysDir, "libfake.so"), "elf", { mode: 0o644 });
      writeFileSync(join(writableEtcDir, "cert.pem"), "pem", { mode: 0o644 });

      // 1. Same-UID writable `systemRoDirs` MUST be refused (NEVER live `--ro-bind`!)
      expect(
        () =>
          buildLinuxBwrapArgs({
            scratchDir,
            snapshotDir,
            runtimeStageDir: stageDir,
            nodeExecPath: "/usr/bin/node",
            execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
            systemRoDirs: [writableSysDir],
            etcRoPaths: [],
          } as Parameters<typeof buildLinuxBwrapArgs>[0]),
        "writable same-UID systemRoDirs MUST refuse live --ro-bind",
      ).toThrow(/unsafe_writable_mount_dir/i);

      // 2. Same-UID writable `etcRoPaths` directory MUST also be refused!
      expect(
        () =>
          buildLinuxBwrapArgs({
            scratchDir,
            snapshotDir,
            runtimeStageDir: stageDir,
            nodeExecPath: "/usr/bin/node",
            execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
            systemRoDirs: [],
            etcRoPaths: [writableEtcDir],
          } as Parameters<typeof buildLinuxBwrapArgs>[0]),
        "writable same-UID etcRoPaths directory MUST refuse live --ro-bind",
      ).toThrow(/unsafe_writable_mount_dir/i);

      // 3. End-to-end CommandRunner with writable systemRoDirs refuses pre-exec (0 target execs)
      const dataDir = join(tmp, "data");
      const runId = `pre_r16_06_writable_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const sentinel = join(tmp, "must-not-exec.txt");
      const fakeBwrap = join(tmp, "fake-bwrap");
      writeFileSync(fakeBwrap, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      chmodSync(fakeBwrap, 0o755);
      const argv = [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN"); process.exit(1);`,
      ];
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: false,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: true, selfTestPassed: true, kind: "bwrap" as const, binaryPath: fakeBwrap }),
        bwrapOptions: {
          systemRoDirs: [writableSysDir],
          etcRoPaths: [],
        },
      } as Record<string, unknown>).port;
      const runRes = await runner.run({
        snapshotDir: prep.boundCopy,
        snapshotParent: prep.snapParent,
        precheckRunId: runId,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: prep.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prep.shopEntry,
        timeoutMs: 10_000,
        dataDir,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
      });
      expect(runRes.status).toBe("isolation_unavailable");
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  });

  it("A2 #5: non-root runtime dirs stage into 0o500/0o400 0-socket snapshot (never live --ro-bind), isolating post-scan host mutations, and mid-scan mutations fail closed", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r16-06-stage-and-stability-"));
    try {
      const scratchDir = join(tmp, "scratch");
      const snapshotDir = join(tmp, "snapshot");
      const stageDir = join(tmp, "ro-stage");
      const customNodePrefix = join(tmp, "user-node");
      const customNodeBinDir = join(customNodePrefix, "bin");
      const customNodeLibDir = join(customNodePrefix, "lib");
      const customNodeBin = join(customNodeBinDir, "node");
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      mkdirSync(snapshotDir, { recursive: true, mode: 0o500 });
      mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      mkdirSync(customNodeBinDir, { recursive: true, mode: 0o700 });
      mkdirSync(customNodeLibDir, { recursive: true, mode: 0o700 });
      writeFileSync(customNodeBin, "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(join(customNodeLibDir, "libnode.so"), "elf-bytes", { mode: 0o644 });

      // 1. Without `runtimeStageDir`, non-root runtime dir MUST NOT fall back to live `--ro-bind`!
      expect(
        () =>
          buildLinuxBwrapArgs({
            scratchDir,
            snapshotDir,
            nodeExecPath: customNodeBin,
            execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
            systemRoDirs: [],
            etcRoPaths: [],
          }),
        "non-root runtime dir without runtimeStageDir MUST refuse live --ro-bind",
      ).toThrow(/unsafe_writable_mount_dir/i);

      // 2. With `runtimeStageDir`, non-root `customNodeLibDir` is staged into read-only 0o500/0o400 snapshot!
      const args = buildLinuxBwrapArgs({
        scratchDir,
        snapshotDir,
        runtimeStageDir: stageDir,
        nodeExecPath: customNodeBin,
        execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
        systemRoDirs: [],
        etcRoPaths: [],
      } as Parameters<typeof buildLinuxBwrapArgs>[0]);

      const canonicalLib = realpathSync(customNodeLibDir);
      const canonicalStage = realpathSync(stageDir);
      const binds: Array<{ src: string; dst: string }> = [];
      for (let i = 0; i < args.length - 2; i += 1) {
        if (args[i] === "--ro-bind") {
          binds.push({ src: args[i + 1]!, dst: args[i + 2]! });
          i += 2;
        }
      }
      // Live writable host directory MUST NOT appear as a `--ro-bind` source!
      expect(
        binds.some((b) => b.src === canonicalLib || b.src === customNodeLibDir),
        `writable host runtime dir MUST NOT be live-mounted as --ro-bind src; binds=${JSON.stringify(binds)}`,
      ).toBe(false);

      const stagedBind = binds.find((b) => b.dst === canonicalLib || b.dst === customNodeLibDir);
      expect(stagedBind, `staged mount for ${canonicalLib} must exist; binds=${JSON.stringify(binds)}`).toBeDefined();
      expect(stagedBind!.src.startsWith(`${canonicalStage}/`)).toBe(true);
      expect(lstatSync(stagedBind!.src).mode & 0o777, "staged dir must be chmod 0o500").toBe(0o500);
      expect(lstatSync(join(stagedBind!.src, "libnode.so")).mode & 0o777, "staged file must be chmod 0o400").toBe(
        0o400,
      );

      // Simulate post-scan host write into `customNodeLibDir` -> staged mount is completely unaffected!
      writeFileSync(join(customNodeLibDir, "post-scan-race.sock"), "late-entry", { mode: 0o600 });
      expect(existsSync(join(stagedBind!.src, "post-scan-race.sock"))).toBe(false);

      // 3. Directory mutation mid-scan (`ctime`/`mtime`/inode shift) MUST fail closed with `mount_scan_unstable`!
      const raceDir = join(tmp, "race-dir");
      mkdirSync(raceDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(raceDir, "a.txt"), "1", { mode: 0o600 });
      // Backdate mtime so a mid-scan file creation guarantees distinct mtimeMs/ctimeMs even on coarse filesystems
      utimesSync(raceDir, new Date(Date.now() - 5_000), new Date(Date.now() - 5_000));
      let mutated = false;
      const unstableRes = scanDirectoryForUnixSocketsStrict(raceDir, {
        maxDepth: 4,
        maxEntries: 100,
        onAfterDirRead: (dir: string) => {
          if (!mutated && dir === realpathSync(raceDir)) {
            mutated = true;
            writeFileSync(join(dir, "mid-scan-injected"), "race", { mode: 0o600 });
          }
        },
      } as Parameters<typeof scanDirectoryForUnixSocketsStrict>[1]);
      expect(unstableRes.ok, `mid-scan directory mutation MUST fail closed: got=${JSON.stringify(unstableRes)}`).toBe(
        false,
      );
      if (!unstableRes.ok) {
        expect(unstableRes.reason).toContain("mount_scan_unstable");
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 20_000);
});
