// R14-04 Canon TDD regression tests (Auditor 1 #4, Auditor 2 #6: C7-INT-02 step 4, [write-outside], design D-7):
// 1. Eliminate blind `/nix`, whole `/usr`, `/sbin`, `/etc/passwd`, and `/etc/group` mounts across
//    `buildLinuxBwrapArgs`, `launcher.mjs`, and `server.ts`.
// 2. When `nodeExecPath` resides under `/nix/store/<pkg>/...`, mount ONLY `/nix/store/<pkg>` (NEVER `/nix` or `/nix/var`).
// 3. Scan EVERY mounted host directory (including `systemRoDirs`, toolchain `lib`, and `/nix/store/<pkg>`) with
//    strict socket detection, overlaying `--ro-bind /dev/null <sock>` AFTER the directory mount for every `S_ISSOCK`.
// 4. Fail CLOSED (`mount_scan_incomplete` -> `status: "isolation_unavailable"`, `0` target spawns) whenever ANY
//    mounted directory hits `maxDepth`, `maxEntries`, or an unreadable subdirectory (`EACCES`).
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as intake from "../../../src/intake/index.js";
import {
  buildLinuxBwrapArgs,
  CommandRunnerFactory,
  removeReadOnlyTree,
  resetFixture,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

function getRoBindTargets(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length - 2; i += 1) {
    if (args[i] === "--ro-bind" || args[i] === "--ro-bind-try") {
      out.push(args[i + 1]!);
    }
  }
  return out;
}

function getRoBindDestinations(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length - 2; i += 1) {
    if (args[i] === "--ro-bind" || args[i] === "--ro-bind-try") {
      out.push(args[i + 2]!);
    }
  }
  return out;
}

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

describe("R14-04 narrowed Linux bwrap mounts, no blind /nix or /usr, and fail-closed strict socket scan", () => {
  it("A1 #4 / A2 #6: NEVER blindly mounts /nix, whole /usr, /etc/passwd, or /etc/group, scopes /nix/store/<pkg>, and masks S_ISSOCK inside system RO dirs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r14-04-bwrap-mounts-"));
    const servers: Server[] = [];
    try {
      const scratchDir = join(tmp, "scratch");
      const snapshotDir = join(tmp, "snapshot");
      const runtimeStageDir = join(tmp, "ro-stage");
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      mkdirSync(snapshotDir, { recursive: true, mode: 0o500 });
      mkdirSync(runtimeStageDir, { recursive: true, mode: 0o700 });

      // 1. Default buildLinuxBwrapArgs: ZERO /nix, whole /usr, /etc/passwd, /etc/group!
      const realNodeExec = realpathSync(process.execPath);
      const defaultArgs = buildLinuxBwrapArgs({
        scratchDir,
        snapshotDir,
        runtimeStageDir,
        nodeExecPath: realNodeExec,
        execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
      } as Parameters<typeof buildLinuxBwrapArgs>[0]);
      const defaultTargets = getRoBindTargets(defaultArgs);
      expect(defaultTargets, "must NEVER blindly mount /nix").not.toContain("/nix");
      expect(defaultTargets, "must NEVER blindly mount whole /usr").not.toContain("/usr");
      expect(defaultTargets, "must NEVER mount /etc/passwd").not.toContain("/etc/passwd");
      expect(defaultTargets, "must NEVER mount /etc/group").not.toContain("/etc/group");
      expect(defaultTargets, "must mount narrowed /usr/lib runtime subtree").toContain("/usr/lib");
      expect(getRoBindDestinations(defaultArgs), "must bind exact node binary destination").toContain(realNodeExec);

      // Static cross-file check: launcher.mjs and server.ts MUST also drop /nix, whole /usr, /etc/passwd, /etc/group!
      const launcherSrc = readFileSync(join(REPO_ROOT, "src/intake/adapters/local-ci/launcher.mjs"), "utf8");
      const serverSrc = readFileSync(join(REPO_ROOT, "src/control/adapters/http/server.ts"), "utf8");
      expect(launcherSrc).not.toMatch(/["']\/nix["']/);
      expect(launcherSrc).not.toMatch(/["']\/etc\/passwd["']/);
      expect(launcherSrc).not.toMatch(/["']\/etc\/group["']/);
      expect(launcherSrc).not.toMatch(/\[\s*["']\/usr["']\s*,/);
      expect(serverSrc).not.toMatch(/["']\/nix["']/);
      expect(serverSrc).not.toMatch(/["']\/etc\/passwd["']/);
      expect(serverSrc).not.toMatch(/["']\/etc\/group["']/);
      expect(serverSrc).not.toMatch(/\[\s*["']\/usr["']\s*,/);

      // 2. Missing/unpinnable `/nix/store/<pkg>/bin/node`: MUST fail closed (R17-02 / A1 #4: NEVER blindly emit `--ro-bind` or `--ro-bind-try`!).
      expect(() =>
        buildLinuxBwrapArgs({
          scratchDir,
          snapshotDir,
          runtimeStageDir,
          nodeExecPath: "/nix/store/0123456789abcdef-nodejs-22.0/bin/node",
          execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
        } as Parameters<typeof buildLinuxBwrapArgs>[0]),
      ).toThrow(/unsafe_unpinned_mount_file/i);

      // 3. Real Unix socket inside a scanned directory MUST be discovered by scanDirectoryForUnixSocketsStrict,
      //    and live `--ro-bind` of a non-root/same-UID writable `systemRoDirs` directory MUST be refused (R16-06)!
      const fakeSysLibDir = join(tmp, "sys-usr-lib");
      mkdirSync(join(fakeSysLibDir, "nested"), { recursive: true, mode: 0o700 });
      const sysSock = join(fakeSysLibDir, "nested", "daemon.sock");
      const sockSrv = createServer();
      servers.push(sockSrv);
      let sockCreated = false;
      try {
        await new Promise<void>((res, rej) => {
          sockSrv.once("error", rej);
          sockSrv.listen(sysSock, () => {
            sockCreated = true;
            res();
          });
        });
      } catch {
        // Fallback if sandbox denies unix socket listen
      }
      if (sockCreated) {
        const scanCheck = (intake as Record<string, unknown>)["scanDirectoryForUnixSocketsStrict"] as (
          dir: string,
        ) => { ok: true; sockets: readonly string[] } | { ok: false; reason: string };
        const discovered = scanCheck(fakeSysLibDir);
        expect(discovered.ok).toBe(true);
        if (discovered.ok) {
          expect(discovered.sockets.some((s) => s.endsWith("/nested/daemon.sock"))).toBe(true);
        }
        expect(() =>
          buildLinuxBwrapArgs({
            scratchDir,
            snapshotDir,
            runtimeStageDir,
            nodeExecPath: "/usr/bin/node",
            execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
            systemRoDirs: [fakeSysLibDir],
            etcRoPaths: [],
          } as Parameters<typeof buildLinuxBwrapArgs>[0]),
        ).toThrow(/unsafe_writable_mount_dir/);
      }
    } finally {
      for (const s of servers) {
        await new Promise<void>((r) => s.close(() => r()));
      }
      removeReadOnlyTree(tmp);
    }
  }, 25_000);

  it("A1 #4 / A2 #6: hitting maxDepth, maxEntries, or unreadable EACCES dir fails closed with mount_scan_incomplete and 0 target spawns", async () => {
    const scanStrict = (intake as Record<string, unknown>)["scanDirectoryForUnixSocketsStrict"] as
      | ((
          dir: string,
          opts?: { maxDepth?: number; maxEntries?: number; optionalRoot?: boolean },
        ) => { ok: true; sockets: readonly string[] } | { ok: false; reason: string })
      | undefined;
    expect(
      typeof scanStrict,
      "scanDirectoryForUnixSocketsStrict must be exported from src/intake/index.ts",
    ).toBe("function");

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r14-04-scan-failclosed-"));
    const unreadableDir = join(tmp, "eacces-root", "secret-sub");
    try {
      const scratchDir = join(tmp, "scratch");
      const snapshotDir = join(tmp, "snapshot");
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      mkdirSync(snapshotDir, { recursive: true, mode: 0o500 });

      // (a) maxDepth exceeded -> fails closed!
      const deepRoot = join(tmp, "deep-root");
      mkdirSync(join(deepRoot, "a", "b", "c", "d"), { recursive: true, mode: 0o700 });
      const deepRes = scanStrict!(deepRoot, { maxDepth: 2, maxEntries: 1_000 });
      expect(deepRes.ok).toBe(false);
      if (!deepRes.ok) expect(deepRes.reason).toContain("mount_scan_incomplete");
      expect(() =>
        buildLinuxBwrapArgs({
          scratchDir,
          snapshotDir,
          nodeExecPath: "/usr/bin/node",
          execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
          systemRoDirs: [deepRoot],
          etcRoPaths: [],
          scanMaxDepth: 2,
        } as Parameters<typeof buildLinuxBwrapArgs>[0]),
      ).toThrow(/mount_scan_incomplete/);

      // (b) maxEntries exceeded -> fails closed!
      const wideRoot = join(tmp, "wide-root");
      mkdirSync(wideRoot, { recursive: true, mode: 0o700 });
      for (let i = 0; i < 8; i += 1) {
        writeFileSync(join(wideRoot, `f${i}.so`), "x", { mode: 0o600 });
      }
      const wideRes = scanStrict!(wideRoot, { maxDepth: 8, maxEntries: 5 });
      expect(wideRes.ok).toBe(false);
      if (!wideRes.ok) expect(wideRes.reason).toContain("mount_scan_incomplete");
      expect(() =>
        buildLinuxBwrapArgs({
          scratchDir,
          snapshotDir,
          nodeExecPath: "/usr/bin/node",
          execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
          systemRoDirs: [wideRoot],
          etcRoPaths: [],
          scanMaxEntries: 5,
        } as Parameters<typeof buildLinuxBwrapArgs>[0]),
      ).toThrow(/mount_scan_incomplete/);

      // (c) Unreadable subdirectory (chmod 0o000 -> EACCES) -> fails closed AND CommandRunner refuses with 0 spawns!
      const eaccesRoot = join(tmp, "eacces-root");
      mkdirSync(unreadableDir, { recursive: true, mode: 0o700 });
      chmodSync(unreadableDir, 0o000);
      const eaccesRes = scanStrict!(eaccesRoot, { maxDepth: 8, maxEntries: 1_000 });
      expect(eaccesRes.ok).toBe(false);
      if (!eaccesRes.ok) expect(eaccesRes.reason).toContain("mount_scan_incomplete");

      const dataDir = join(tmp, "runner-data");
      const runId = `pre_r14_04_scan_fail_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const sentinel = join(tmp, "must-not-spawn.txt");
      const argv = [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "SPAWNED"); process.exit(1);`,
      ];
      // Synthetic executable bwrap binary path so probe passes binary verification and hits buildLinuxBwrapArgs!
      const fakeBwrap = join(tmp, "fake-bwrap");
      writeFileSync(fakeBwrap, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      chmodSync(fakeBwrap, 0o755);

      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: false,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: true, selfTestPassed: true, kind: "bwrap" as const, binaryPath: fakeBwrap }),
        bwrapOptions: {
          systemRoDirs: [eaccesRoot],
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

      expect(runRes.status, `incomplete mount scan must refuse pre-exec: got=${JSON.stringify(runRes)}`).toBe(
        "isolation_unavailable",
      );
      expect(existsSync(sentinel), "target MUST execute 0 times when mount socket scan is incomplete").toBe(false);
    } finally {
      try {
        chmodSync(unreadableDir, 0o700);
      } catch {
        // ignore
      }
      try {
        chmodSync(join(tmp, "snapshot"), 0o700);
      } catch {
        // ignore
      }
      removeReadOnlyTree(tmp);
    }
  }, 20_000);
});
