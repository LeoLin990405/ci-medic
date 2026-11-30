// R20-02 Canon TDD regression tests (A1 #2: C7-INT-02 step 4, C7-INT-02a [write-outside]):
// Outside-scratch write probes in `defaultConfinementProbe` AND `exec-helper.mjs` MUST isolate
// `openSync(O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW)` in its own try/catch:
// - ONLY EACCES/EPERM/EROFS thrown by `openSync` itself (with !existsSync confirming non-creation)
//   counts as confinement PASS.
// - Once `openSync` succeeds and returns an fd, even if `writeSync` or `closeSync` throws
//   EACCES/EPERM/EROFS, the probe MUST close + unlink `probePath` in finally and UNCONDITIONALLY
//   FAIL CLOSED!
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultConfinementProbe, removeReadOnlyTree } from "../../../src/intake/index.js";

describe("R20-02 write-outside probe fails closed when openSync succeeds and writeSync/closeSync throws", () => {
  it("A1 #2: defaultConfinementProbe FAILS CLOSED and unlinks probePath when openSync succeeds but writeSync or closeSync throws EACCES/EPERM/EROFS", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r20-02-default-probe-"));
    try {
      const scratchDir = join(tmp, "scratch");
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      const modeFile = join(tmp, "fault-mode.txt");
      const hookFile = join(tmp, "post-open-fault-hook.cjs");
      const fakeBwrap = join(tmp, "fake-bwrap-r20-02.sh");

      writeFileSync(
        hookFile,
        [
          'const fs = require("node:fs");',
          `const modePath = ${JSON.stringify(modeFile)};`,
          'const [stage, code] = fs.readFileSync(modePath, "utf8").trim().split(":");',
          'const isProbe = (p) => typeof p === "string" && p.startsWith("/tmp/cimedic-probe-");',
          "const probeFds = new Set();",
          "const makeErr = (c) => { const e = new Error(c); e.code = c; return e; };",
          "const origOpen = fs.openSync.bind(fs);",
          "const origWrite = fs.writeSync.bind(fs);",
          "const origClose = fs.closeSync.bind(fs);",
          "fs.openSync = (p, ...rest) => {",
          "  const fd = origOpen(p, ...rest);",
          "  if (isProbe(p)) probeFds.add(fd);",
          "  return fd;",
          "};",
          "fs.writeSync = (fd, ...rest) => {",
          '  if (probeFds.has(fd) && stage === "write") throw makeErr(code);',
          "  return origWrite(fd, ...rest);",
          "};",
          "let closeThrew = false;",
          "fs.closeSync = (fd, ...rest) => {",
          '  if (probeFds.has(fd) && stage === "close" && !closeThrew) {',
          "    closeThrew = true;",
          "    try { origClose(fd, ...rest); } catch {}",
          "    probeFds.delete(fd);",
          "    throw makeErr(code);",
          "  }",
          "  probeFds.delete(fd);",
          "  return origClose(fd, ...rest);",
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

      const cases = [
        "write:EACCES",
        "write:EPERM",
        "write:EROFS",
        "close:EACCES",
        "close:EROFS",
      ] as const;

      for (const mode of cases) {
        const beforeProbes = new Set(
          readdirSync("/tmp").filter((n) => n.startsWith(`cimedic-probe-${process.pid}-`)),
        );
        writeFileSync(modeFile, mode, { mode: 0o600 });
        const res = defaultConfinementProbe(scratchDir, "/usr/bin:/bin", {
          bwrapOptions: { systemRoDirs: [], etcRoPaths: [] },
          linuxBwrapSelfCheckTestEnv: { platform: "linux", bwrapBinaryPath: fakeBwrap },
        });
        const leakedProbes = readdirSync("/tmp").filter(
          (n) => n.startsWith(`cimedic-probe-${process.pid}-`) && !beforeProbes.has(n),
        );
        expect(
          res.selfTestPassed,
          `defaultConfinementProbe MUST fail closed when openSync succeeded and ${mode} threw`,
        ).toBe(false);
        expect(
          leakedProbes,
          `defaultConfinementProbe MUST unlink probePath after ${mode} fault`,
        ).toEqual([]);
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);

  it("A1 #2: exec-helper.mjs FAILS CLOSED (exit 4, confinement_failed) and unlinks probePath when openSync succeeds but writeSync or closeSync throws EACCES/EROFS", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r20-02-exec-helper-"));
    try {
      const scratchDir = join(tmp, "scratch");
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      const modeFile = join(tmp, "helper-fault-mode.txt");
      const hookFile = join(tmp, "helper-post-open-hook.cjs");
      const execHelperPath = resolve("src/intake/adapters/local-ci/exec-helper.mjs");

      writeFileSync(
        hookFile,
        [
          'const fs = require("node:fs");',
          'const { syncBuiltinESMExports } = require("node:module");',
          `const modePath = ${JSON.stringify(modeFile)};`,
          'const [stage, code] = fs.readFileSync(modePath, "utf8").trim().split(":");',
          'const isProbe = (p) => typeof p === "string" && p.includes("r20-02-helper-probe-");',
          "const probeFds = new Set();",
          "const makeErr = (c) => { const e = new Error(c); e.code = c; return e; };",
          "const origOpen = fs.openSync.bind(fs);",
          "const origWrite = fs.writeSync.bind(fs);",
          "const origClose = fs.closeSync.bind(fs);",
          "fs.openSync = (p, ...rest) => {",
          "  const fd = origOpen(p, ...rest);",
          "  if (isProbe(p)) probeFds.add(fd);",
          "  return fd;",
          "};",
          "fs.writeSync = (fd, ...rest) => {",
          '  if (probeFds.has(fd) && stage === "write") throw makeErr(code);',
          "  return origWrite(fd, ...rest);",
          "};",
          "let closeThrew = false;",
          "fs.closeSync = (fd, ...rest) => {",
          '  if (probeFds.has(fd) && stage === "close" && !closeThrew) {',
          "    closeThrew = true;",
          "    try { origClose(fd, ...rest); } catch {}",
          "    probeFds.delete(fd);",
          "    throw makeErr(code);",
          "  }",
          "  probeFds.delete(fd);",
          "  return origClose(fd, ...rest);",
          "};",
          "syncBuiltinESMExports();",
        ].join("\n"),
        { mode: 0o644 },
      );

      const cases = [
        "write:EACCES",
        "write:EROFS",
        "close:EACCES",
        "close:EROFS",
      ] as const;

      for (const mode of cases) {
        const probePath = join(tmp, `r20-02-helper-probe-${mode.replace(":", "-")}`);
        writeFileSync(modeFile, mode, { mode: 0o600 });
        const cfgFile = join(tmp, `cfg-${mode.replace(":", "-")}.json`);
        writeFileSync(
          cfgFile,
          `${JSON.stringify({
            argv: ["/usr/bin/true"],
            expectedArgvSha256: "0".repeat(64),
            snapshotDir: join(tmp, "missing-snap"),
            scratchDir,
            scenarioId: "off-by-one",
            lockEntry: { scenarios: [] },
            outsideProbeFile: probePath,
            outsideProbeToken: `token-${mode}`,
          })}\n`,
          { mode: 0o600 },
        );
        const cfgFd = openSync(cfgFile, constants.O_RDONLY);
        try {
          const res = spawnSync(process.execPath, ["--require", hookFile, execHelperPath], {
            stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", cfgFd],
            encoding: "utf8",
            timeout: 15_000,
          });
          const ctrl = String(res.output[3] ?? "");
          const status = String(res.output[4] ?? "");
          expect(
            res.status,
            `exec-helper MUST exit 4 on ${mode}; ctrl=${ctrl} status=${status} stderr=${res.stderr}`,
          ).toBe(4);
          expect(ctrl, `exec-helper MUST emit confinement_failed on ${mode}`).toContain('"type":"confinement_failed"');
          expect(status, `exec-helper MUST NOT emit ready "R" on ${mode}`).not.toContain("R");
          expect(
            existsSync(probePath),
            `exec-helper MUST unlink probePath in finally after ${mode} fault`,
          ).toBe(false);
        } finally {
          closeSync(cfgFd);
        }
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
