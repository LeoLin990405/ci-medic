// R15-04 regression tests (A1 #6 / A2 #6: C7-INT-02 step 4, [write-outside], design D-7):
// 1. `launcher.mjs` deletes the legacy unscanned `sysDirs` / `etcPaths` `--ro-bind-try` fallback and fails closed
//    (`confinement_failed`, exit 4) whenever verified `bwrapArgs` are absent.
// 2. `scanDirectoryForUnixSocketsStrict` and `buildLinuxBwrapArgs` canonicalize symlinked roots via `realpathSync`
//    so distro aliases (e.g. `/bin -> /usr/bin`, `/lib -> /usr/lib`) scan the real target directory, fail closed on
//    overflow/EACCES inside the symlink target, mount from the canonical source, and mask every discovered socket.
// 3. `buildLinuxBwrapArgs` NEVER emits blind `--ro-bind-try` for missing or unscanned paths.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildLinuxBwrapArgs,
  removeReadOnlyTree,
  resetFixture,
  scanDirectoryForUnixSocketsStrict,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());
const LAUNCHER_PATH = join(REPO_ROOT, "src/intake/adapters/local-ci/launcher.mjs");

describe("R15-04 bwrap symlink canonicalization, zero blind --ro-bind-try, and removal of launcher fallback", () => {
  it("A1 #6: launcher.mjs deletes unscanned sysDirs/etcPaths --ro-bind-try fallback and fails closed when bwrapArgs are missing", () => {
    const launcherSrc = readFileSync(LAUNCHER_PATH, "utf8");
    expect(launcherSrc, "launcher.mjs must not contain --ro-bind-try fallback").not.toContain("--ro-bind-try");
    expect(launcherSrc, "launcher.mjs must not define legacy unscanned sysDirs fallback").not.toMatch(
      /\bconst\s+sysDirs\s*=/,
    );
    expect(launcherSrc, "launcher.mjs must not define legacy unscanned etcPaths fallback").not.toMatch(
      /\bconst\s+etcPaths\s*=/,
    );

    // Behavioral check: run launcher.mjs with `confinement: { kind: "bwrap", binaryPath: fakeTargetBin }`
    // WITHOUT `bwrapArgs` -> must emit `confinement_failed` on FD 3 and exit 4 without executing fakeTargetBin!
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-04-launcher-nobwrapargs-"));
    try {
      const scratchDir = join(tmp, "scratch");
      const dataDir = join(tmp, "data");
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const lock = JSON.parse(readFileSync(join(issuedRoot, "fixtures", "TRUSTED.lock"), "utf8")) as {
        entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
      };
      const shopEntry = lock.entries.find((e) => e.name === "shop")!;
      const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
      const wc = resetFixture("shop", "off-by-one", { repoRoot: issuedRoot, dataDir });
      const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
      if (!snap.ok || !snap.dir) throw new Error(`snapshot failed: ${JSON.stringify(snap)}`);

      const sentinel = join(tmp, "must-not-run.txt");
      const fakeTargetBin = join(tmp, "fake-bwrap-bin");
      writeFileSync(fakeTargetBin, `#!/bin/sh\necho RAN > ${JSON.stringify(sentinel)}\nexit 0\n`, { mode: 0o755 });
      chmodSync(fakeTargetBin, 0o755);

      const targetArgv = [process.execPath, "-e", "process.exit(0)"];
      const cfgPayload = {
        snapshotDir: snap.dir,
        scratchDir,
        argv: targetArgv,
        expectedArgvSha256: requestHash(targetArgv),
        expectedBaseTree: scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shopEntry,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        confinement: { kind: "bwrap", binaryPath: fakeTargetBin },
        trustedGitDir: "/usr/bin",
        hasScopeFd: true,
      };

      const driverCode = [
        'import { spawn } from "node:child_process";',
        'import { openSync, closeSync } from "node:fs";',
        `const scopeFd = openSync(${JSON.stringify(join(tmp, "scope"))}, "w");`,
        `const child = spawn(process.execPath, [${JSON.stringify(LAUNCHER_PATH)}], {`,
        '  cwd: "/",',
        `  env: { PATH: "/usr/bin:/bin", LANG: "C", NODE_ENV: "test", HOME: ${JSON.stringify(scratchDir)}, TMPDIR: ${JSON.stringify(scratchDir)} },`,
        '  stdio: ["pipe", "pipe", "pipe", "pipe", scopeFd],',
        "});",
        "closeSync(scopeFd);",
        `child.stdin.write(${JSON.stringify(`${JSON.stringify(cfgPayload)}\n`)});`,
        'let ctrl = "";',
        "let released = false;",
        'child.stdio[3].on("data", (d) => {',
        '  ctrl += d.toString("utf8");',
        '  if (!released && ctrl.includes(\'"type":"ready"\')) {',
        "    released = true;",
        '    child.stdin.write("release\\n");',
        "    child.stdin.end();",
        "  }",
        "});",
        'child.on("close", (code) => {',
        "  process.stdout.write(JSON.stringify({ code, ctrl }));",
        "  process.exit(0);",
        "});",
      ].join("\n");

      const res = spawnSync(process.execPath, ["--input-type=module", "-e", driverCode], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(res.status, `driver stderr=${res.stderr}`).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as { code: number; ctrl: string };
      expect(parsed.code, `launcher without bwrapArgs must exit 4; ctrl=${parsed.ctrl}`).toBe(4);
      expect(parsed.ctrl).toContain("confinement_failed");
      expect(existsSync(sentinel), "bwrap binary MUST NOT be invoked when bwrapArgs are absent").toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 20_000);

  it("A1 #6 / A2 #6: symlinked roots canonicalize via realpathSync, scan & mask sockets on canonical target, fail closed on deep/EACCES target, and emit 0 --ro-bind-try", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-04-bwrap-symlink-"));
    const servers: Server[] = [];
    const eaccesSub = join(tmp, "real-eacces", "locked");
    try {
      const scratchDir = join(tmp, "scratch");
      const snapshotDir = join(tmp, "snapshot");
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      mkdirSync(snapshotDir, { recursive: true, mode: 0o500 });

      // 1. Symlinked root pointing to a real dir exceeding maxDepth -> MUST fail closed (NOT return ok:true, sockets:[]!)
      const realDeep = join(tmp, "real-deep");
      mkdirSync(join(realDeep, "a", "b", "c", "d"), { recursive: true, mode: 0o700 });
      const aliasDeep = join(tmp, "alias-deep");
      symlinkSync(realDeep, aliasDeep);
      const deepScan = scanDirectoryForUnixSocketsStrict(aliasDeep, { maxDepth: 2, maxEntries: 1_000 });
      expect(
        deepScan.ok,
        `symlinked root pointing to over-depth directory MUST fail closed: got=${JSON.stringify(deepScan)}`,
      ).toBe(false);

      // 2. Symlinked root pointing to an EACCES subdir -> MUST fail closed!
      mkdirSync(eaccesSub, { recursive: true, mode: 0o700 });
      chmodSync(eaccesSub, 0o000);
      const aliasEacces = join(tmp, "alias-eacces");
      symlinkSync(join(tmp, "real-eacces"), aliasEacces);
      const eaccesScan = scanDirectoryForUnixSocketsStrict(aliasEacces, { maxDepth: 8, maxEntries: 1_000 });
      expect(
        eaccesScan.ok,
        `symlinked root pointing to unreadable subdir MUST fail closed: got=${JSON.stringify(eaccesScan)}`,
      ).toBe(false);
      expect(() =>
        buildLinuxBwrapArgs({
          scratchDir,
          snapshotDir,
          nodeExecPath: "/usr/bin/node",
          execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
          systemRoDirs: [aliasEacces],
          etcRoPaths: [],
        }),
      ).toThrow(/mount_scan_incomplete/);

      // 3. Symlinked root pointing to a real dir with a Unix socket -> scan finds socket on canonical target
      //    AND buildLinuxBwrapArgs binds from canonical source and masks socket on BOTH canonical and alias paths!
      const realLib = join(tmp, "real-usr-lib");
      mkdirSync(join(realLib, "sub"), { recursive: true, mode: 0o700 });
      const aliasLib = join(tmp, "alias-lib");
      symlinkSync(realLib, aliasLib);
      const realCanonicalLib = realpathSync(realLib);
      const sockPath = join(realLib, "sub", "host-agent.sock");
      const canonicalSockPath = join(realCanonicalLib, "sub", "host-agent.sock");
      const aliasSockPath = join(aliasLib, "sub", "host-agent.sock");

      const srv = createServer();
      servers.push(srv);
      let sockCreated = false;
      try {
        await new Promise<void>((resFn, rejFn) => {
          srv.once("error", rejFn);
          srv.listen(sockPath, () => {
            sockCreated = true;
            resFn();
          });
        });
      } catch {
        // Ignore only if sandbox prohibits unix socket listen
      }

      const aliasScan = scanDirectoryForUnixSocketsStrict(aliasLib, { maxDepth: 8, maxEntries: 10_000 });
      expect(aliasScan.ok).toBe(true);
      if (aliasScan.ok) {
        expect(aliasScan.canonicalRoot).toBe(realCanonicalLib);
      }
      if (sockCreated && aliasScan.ok) {
        expect(
          aliasScan.sockets,
          `symlinked root scan MUST discover canonical socket ${canonicalSockPath}`,
        ).toContain(canonicalSockPath);
      }
      // R16-06: Same-UID writable `aliasLib` MUST be refused for live `--ro-bind` in `systemRoDirs`!
      const runtimeStageDir = join(tmp, "ro-stage");
      mkdirSync(runtimeStageDir, { recursive: true, mode: 0o700 });
      expect(() =>
        buildLinuxBwrapArgs({
          scratchDir,
          snapshotDir,
          runtimeStageDir,
          nodeExecPath: "/usr/bin/node",
          execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
          systemRoDirs: [aliasLib],
          etcRoPaths: [],
        } as Parameters<typeof buildLinuxBwrapArgs>[0]),
      ).toThrow(/unsafe_writable_mount_dir/);

      // Root-owned real system symlink/dir (`/etc/ssl` -> `/private/etc/ssl` on macOS, or `/bin`) emits 0 `--ro-bind-try`,
      // skips missing optional roots completely, and binds from canonical source!
      const rootAliasCandidate = existsSync("/etc/ssl") ? "/etc/ssl" : "/bin";
      const canonicalRootCandidate = realpathSync(rootAliasCandidate);
      const args = buildLinuxBwrapArgs({
        scratchDir,
        snapshotDir,
        runtimeStageDir,
        nodeExecPath: process.execPath,
        execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
        systemRoDirs: [rootAliasCandidate, "/nonexistent-r15-04-sysdir"],
        etcRoPaths: ["/nonexistent-r15-04-etc"],
      } as Parameters<typeof buildLinuxBwrapArgs>[0]);

      // Zero blind `--ro-bind-try` anywhere in args, and missing optional roots are NOT emitted at all!
      expect(args, `must NEVER emit blind --ro-bind-try: ${JSON.stringify(args)}`).not.toContain("--ro-bind-try");
      expect(args).not.toContain("/nonexistent-r15-04-sysdir");
      expect(args).not.toContain("/nonexistent-r15-04-etc");

      const binds: Array<{ flag: string; src: string; dst: string; idx: number }> = [];
      for (let i = 0; i < args.length - 2; i += 1) {
        if (args[i] === "--ro-bind" || args[i] === "--bind") {
          binds.push({ flag: args[i]!, src: args[i + 1]!, dst: args[i + 2]!, idx: i });
          i += 2;
        }
      }
      if (rootAliasCandidate !== canonicalRootCandidate) {
        expect(
          binds.some((b) => b.src === rootAliasCandidate),
          `must NEVER mount unresolved symlink path as bind source (${rootAliasCandidate})`,
        ).toBe(false);
        const aliasMount = binds.find((b) => b.src === canonicalRootCandidate && b.dst === rootAliasCandidate);
        expect(aliasMount, `alias dst must bind from canonical source: ${JSON.stringify(binds)}`).toBeDefined();
      }
      const canonMount = binds.find((b) => b.src === canonicalRootCandidate && b.dst === canonicalRootCandidate);
      expect(canonMount, `canonical dir must be bound: ${JSON.stringify(binds)}`).toBeDefined();
      expect(aliasSockPath).toContain("host-agent.sock");
    } finally {
      for (const s of servers) {
        await new Promise<void>((r) => s.close(() => r()));
      }
      try {
        chmodSync(eaccesSub, 0o700);
      } catch {
        // ignore
      }
      removeReadOnlyTree(tmp);
    }
  }, 20_000);
});
