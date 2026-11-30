// R18-03 Canon TDD (A2 C4 / A1 Imp #2: C7-INT-02 step 4, 02a [write-outside]):
// 1. Linux bwrap args MUST `--remount-ro` namespace `/tmp`, `/run`, `/var` while scratch stays RW.
// 2. Default write-outside self-check MUST probe an existing in-namespace non-scratch path (not host-created
//    parent dirs) and accept ONLY EROFS/EACCES/EPERM (never ENOENT).
// 3. `stageRuntimeFileReadOnly` MUST pin `(dev, ino)` across open->read and re-fstat after read (fail closed).
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildLinuxBwrapArgs,
  defaultConfinementProbe,
  removeReadOnlyTree,
  stageRuntimeFileReadOnly,
} from "../../../src/intake/index.js";

describe("R18-03 Linux bwrap remount-ro tmpfs roots, in-namespace write-outside probe, staged file inode pinning", () => {
  it("A2 C4: buildLinuxBwrapArgs remounts /tmp /run /var read-only after private tmpfs while scratch bind stays writable", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r18-03-args-"));
    try {
      const scratchDir = join(tmp, "scratch");
      const snapshotDir = join(tmp, "snapshot");
      const stageDir = join(tmp, "ro-stage");
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      mkdirSync(snapshotDir, { recursive: true, mode: 0o500 });
      mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      const args = buildLinuxBwrapArgs({
        scratchDir,
        snapshotDir,
        runtimeStageDir: stageDir,
        systemRoDirs: [],
        etcRoPaths: [],
      });
      const tokens = args.join("\0");
      expect(tokens, `expected --remount-ro for namespace tmp roots; args=${JSON.stringify(args)}`).toContain(
        "--remount-ro\0/tmp",
      );
      expect(tokens).toContain("--remount-ro\0/run");
      expect(tokens).toContain("--remount-ro\0/var");
      const bindScratch = args.indexOf("--bind");
      expect(bindScratch).toBeGreaterThan(-1);
      expect(args[bindScratch + 1]).toBe(scratchDir);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 20_000);

  it("A1 Imp #2: stageRuntimeFileReadOnly fails closed when source file identity changes between open and read", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r18-03-inode-"));
    try {
      const stageDir = join(tmp, "stage");
      const srcDir = join(tmp, "src");
      mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      mkdirSync(srcDir, { recursive: true, mode: 0o700 });
      const srcFile = join(srcDir, "helper.mjs");
      const stagingSwap = join(srcDir, "helper.staging.mjs");
      writeFileSync(srcFile, "// original v1\n", { mode: 0o644 });
      writeFileSync(stagingSwap, "// swapped v2 after open\n", { mode: 0o644 });

      const origOpen = openSync;
      let openCount = 0;
      const openSpy = (path: string, flags: number, ...rest: unknown[]) => {
        if (
          resolve(path) === resolve(srcFile) &&
          (flags & constants.O_ACCMODE) === constants.O_RDONLY
        ) {
          openCount += 1;
          if (openCount === 1) {
            unlinkSync(srcFile);
            linkSync(stagingSwap, srcFile);
          }
        }
        return origOpen(path, flags, ...(rest as []));
      };

      expect(() =>
        stageRuntimeFileReadOnly(srcFile, stageDir, 1, Buffer.alloc(8192), {
          openSyncFn: openSpy as typeof openSync,
        }),
      ).toThrow(/unsafe_unpinned_mount_file:inode_|identity_mismatch|replaced/i);
    } finally {
      removeReadOnlyTree(tmp);
    }
  });

  it("A2 C1 / R19-04: defaultConfinementProbe and exec-helper reject ENOENT/EEXIST, accept only EACCES/EPERM/EROFS, clean up own unique probe on escape, and never delete pre-existing /tmp files", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r19-04-probe-"));
    const legacyStaticProbe = "/tmp/cimedic-bwrap-write-outside-probe";
    let createdLegacyFixture = false;
    const legacySentinel = `PREEXISTING_HOST_FILE_R19_04_${process.pid}_${Date.now()}\n`;
    try {
      // Create a pre-existing host file at the old static path (only if absent, via O_EXCL) so we can prove
      // `defaultConfinementProbe` NEVER deletes pre-existing host `/tmp` files!
      try {
        const fd = openSync(
          legacyStaticProbe,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
          0o600,
        );
        try {
          writeFileSync(fd, legacySentinel);
        } finally {
          closeSync(fd);
        }
        createdLegacyFixture = true;
      } catch {
        // Already exists on host; we will assert it stays untouched without owning/deleting it.
      }
      const beforeLegacyBytes = existsSync(legacyStaticProbe) ? readFileSync(legacyStaticProbe, "utf8") : null;

      const scratchDir = join(tmp, "scratch");
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      const modeFile = join(tmp, "probe-errno-mode.txt");
      const hookFile = join(tmp, "probe-errno-hook.cjs");
      const fakeBwrap = join(tmp, "fake-bwrap-probe.sh");

      writeFileSync(
        hookFile,
        [
          'const fs = require("node:fs");',
          `const modePath = ${JSON.stringify(modeFile)};`,
          'const mode = fs.readFileSync(modePath, "utf8").trim();',
          'const matchProbe = (p) => typeof p === "string" && (p.startsWith("/tmp/cimedic-probe-") || p === "/tmp/cimedic-bwrap-write-outside-probe");',
          "const makeErr = (code) => { const e = new Error(code); e.code = code; return e; };",
          "const origOpen = fs.openSync.bind(fs);",
          "const origWrite = fs.writeFileSync.bind(fs);",
          "fs.openSync = (p, ...rest) => {",
          '  if (matchProbe(p) && mode !== "escape") throw makeErr(mode);',
          "  return origOpen(p, ...rest);",
          "};",
          "fs.writeFileSync = (p, ...rest) => {",
          '  if (matchProbe(p) && mode !== "escape") throw makeErr(mode);',
          "  return origWrite(p, ...rest);",
          "};",
        ].join("\n"),
        { mode: 0o644 },
      );

      writeFileSync(
        fakeBwrap,
        [
          "#!/bin/sh",
          'if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then echo "bubblewrap 0.9.0"; exit 0; fi',
          "while [ $# -gt 0 ]; do",
          '  case "$1" in',
          "    --ro-bind|--ro-bind-try|--bind) shift 3 ;;",
          "    --dev|--proc|--tmpfs|--dir|--remount-ro) shift 2 ;;",
          "    --unshare-net|--unshare-ipc|--unshare-uts|--unshare-pid|--die-with-parent) shift 1 ;;",
          "    *) break ;;",
          "  esac",
          "done",
          `export NODE_OPTIONS="--require ${hookFile}"`,
          'exec "$@"',
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      chmodSync(fakeBwrap, 0o755);

      const runWithMode = (mode: string) => {
        writeFileSync(modeFile, mode, { mode: 0o600 });
        return defaultConfinementProbe(scratchDir, "/usr/bin:/bin", {
          bwrapOptions: { systemRoDirs: [], etcRoPaths: [] },
          linuxBwrapSelfCheckTestEnv: { platform: "linux", bwrapBinaryPath: fakeBwrap },
        });
      };

      // 1. Non-confinement errnos (ENOENT, EEXIST) MUST FAIL self-test!
      expect(runWithMode("ENOENT").selfTestPassed, "ENOENT MUST fail confinement self-test").toBe(false);
      expect(runWithMode("EEXIST").selfTestPassed, "EEXIST MUST fail confinement self-test").toBe(false);

      // 2. Genuine confinement denial errnos (EACCES, EPERM, EROFS) MUST PASS self-test!
      expect(runWithMode("EACCES").selfTestPassed, "EACCES MUST pass confinement self-test").toBe(true);
      expect(runWithMode("EPERM").selfTestPassed, "EPERM MUST pass confinement self-test").toBe(true);
      expect(runWithMode("EROFS").selfTestPassed, "EROFS MUST pass confinement self-test").toBe(true);

      // 3. Real write escape MUST FAIL self-test AND clean up ONLY its own unique probe file!
      const beforeUniqueProbes = new Set(
        readdirSync("/tmp").filter((n) => n.startsWith(`cimedic-probe-${process.pid}-`)),
      );
      expect(runWithMode("escape").selfTestPassed, "unblocked write escape MUST fail confinement self-test").toBe(false);
      const afterUniqueProbes = readdirSync("/tmp").filter(
        (n) => n.startsWith(`cimedic-probe-${process.pid}-`) && !beforeUniqueProbes.has(n),
      );
      expect(afterUniqueProbes, "escaped unique probe file created by this run MUST be cleaned up").toEqual([]);

      // 4. Pre-existing host file at `/tmp/cimedic-bwrap-write-outside-probe` MUST STILL EXIST untouched!
      if (beforeLegacyBytes !== null) {
        expect(existsSync(legacyStaticProbe), "defaultConfinementProbe MUST NEVER delete pre-existing host /tmp files").toBe(
          true,
        );
        expect(readFileSync(legacyStaticProbe, "utf8")).toBe(beforeLegacyBytes);
      }

      // 5. Real `exec-helper.mjs` MUST reject ENOENT (`confinement_failed`, exit 4) and accept real OS EACCES!
      const execHelperPath = resolve("src/intake/adapters/local-ci/exec-helper.mjs");
      const runExecHelperWithProbe = (name: string, outsideProbeFile: string) => {
        const cfgFile = join(tmp, `exec-helper-cfg-${name}.json`);
        writeFileSync(
          cfgFile,
          `${JSON.stringify({
            argv: ["/usr/bin/true"],
            expectedArgvSha256: "0".repeat(64),
            snapshotDir: join(tmp, "missing-snap"),
            scratchDir,
            scenarioId: "off-by-one",
            lockEntry: { scenarios: [] },
            outsideProbeFile,
          })}\n`,
          { mode: 0o600 },
        );
        const cfgFd = openSync(cfgFile, constants.O_RDONLY);
        try {
          return spawnSync(process.execPath, [execHelperPath], {
            stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", cfgFd],
            encoding: "utf8",
            timeout: 15_000,
          });
        } finally {
          closeSync(cfgFd);
        }
      };

      const missingOutsideProbe = join(tmp, "does-not-exist-parent", "probe");
      const helperEnoent = runExecHelperWithProbe("enoent", missingOutsideProbe);
      const ctrlEnoent = String(helperEnoent.output[3] ?? "");
      expect(helperEnoent.status, `exec-helper ENOENT must exit 4; ctrl=${ctrlEnoent} stderr=${helperEnoent.stderr}`).toBe(4);
      expect(ctrlEnoent, "exec-helper ENOENT must emit confinement_failed on FD 3").toContain('"type":"confinement_failed"');

      // Real OS EACCES via 0o500 directory: exec-helper MUST pass confinement check (emit "R" on FD 4, NOT confinement_failed)
      const roParent = join(tmp, "ro-parent");
      mkdirSync(roParent, { recursive: true, mode: 0o500 });
      chmodSync(roParent, 0o500);
      const helperEacces = runExecHelperWithProbe("eacces", join(roParent, "probe"));
      const ctrlEacces = String(helperEacces.output[3] ?? "");
      const statusEacces = String(helperEacces.output[4] ?? "");
      expect(ctrlEacces, `real OS EACCES must pass confinement probe; ctrl=${ctrlEacces}`).not.toContain(
        '"type":"confinement_failed"',
      );
      expect(statusEacces, `exec-helper must reach ready status "R" after EACCES; fd4=${statusEacces}`).toContain("R");
    } finally {
      if (createdLegacyFixture && existsSync(legacyStaticProbe)) {
        try {
          if (readFileSync(legacyStaticProbe, "utf8") === legacySentinel) {
            unlinkSync(legacyStaticProbe);
          }
        } catch {
          // ignore cleanup
        }
      }
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});