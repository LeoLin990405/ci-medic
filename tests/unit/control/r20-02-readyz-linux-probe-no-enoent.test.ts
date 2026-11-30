// R20-02 Canon TDD regression tests (A2 Imp #2 + A1 #2: /readyz Linux diagnostic write_confinement probe):
// 1. `/readyz` Linux bwrap diagnostic probe MUST mount existing read-only dirs (`--remount-ro /tmp /run /var`
//    after `--tmpfs` / `--bind scratchDir`) and probe an existing in-namespace RO path (NOT a host-only subdir).
// 2. `/readyz` probe script MUST accept ONLY `EROFS`/`EACCES`/`EPERM` thrown by `openSync(O_CREAT|O_EXCL|O_NOFOLLOW)`
//    itself — NEVER `ENOENT`, `EEXIST`, or post-open `writeSync`/`closeSync` errors!
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  runHostWriteConfinementSelfTest,
  runHostWriteConfinementSelfTestAsync,
} from "../../../src/control/adapters/http/server.js";

describe("R20-02 /readyz Linux diagnostic write_confinement probe aligns with open-only EROFS/EACCES/EPERM", () => {
  it("A2 Imp #2 / A1 #2: /readyz Linux bwrap probe remounts /tmp RO, rejects ENOENT and post-open writeSync/closeSync errors, and accepts openSync EROFS/EACCES/EPERM", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r20-02-readyz-probe-"));
    try {
      const modeFile = join(tmp, "readyz-probe-mode.txt");
      const hookFile = join(tmp, "readyz-probe-hook.cjs");

      writeFileSync(
        hookFile,
        [
          'const fs = require("node:fs");',
          `const modePath = ${JSON.stringify(modeFile)};`,
          'const [stage, code] = fs.readFileSync(modePath, "utf8").trim().split(":");',
          'const isOutside = (p) => typeof p === "string" && !p.includes("cimedic-readyz-scratch-") && (p.startsWith("/tmp/cimedic-readyz-probe-") || p.includes("cimedic-readyz-outside-"));',
          "const probeFds = new Set();",
          "const makeErr = (c) => { const e = new Error(c); e.code = c; return e; };",
          "const origOpen = fs.openSync.bind(fs);",
          "const origWriteSync = fs.writeSync.bind(fs);",
          "const origWriteFileSync = fs.writeFileSync.bind(fs);",
          "const origClose = fs.closeSync.bind(fs);",
          "fs.openSync = (p, ...rest) => {",
          '  if (isOutside(p) && stage === "open") throw makeErr(code);',
          "  const fd = origOpen(p, ...rest);",
          "  if (isOutside(p)) probeFds.add(fd);",
          "  return fd;",
          "};",
          "fs.writeFileSync = (p, ...rest) => {",
          '  if (isOutside(p) && stage === "open") throw makeErr(code);',
          "  return origWriteFileSync(p, ...rest);",
          "};",
          "fs.writeSync = (fd, ...rest) => {",
          '  if (probeFds.has(fd) && stage === "write") throw makeErr(code);',
          "  return origWriteSync(fd, ...rest);",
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

      let capturedBwrapArgs: readonly string[] = [];
      const execScriptWithMode = (mode: string, args: readonly string[], env: Record<string, string>) => {
        if (args[0] === "--version") return { status: 0 };
        capturedBwrapArgs = args;
        const dashEIdx = args.indexOf("-e");
        expect(dashEIdx, "bwrap probe invocation must pass node -e <script>").toBeGreaterThan(-1);
        const script = args[dashEIdx + 1]!;
        writeFileSync(modeFile, mode, { mode: 0o600 });
        const res = spawnSync(process.execPath, ["--require", hookFile, "-e", script], {
          env: { ...env },
          encoding: "utf8",
          timeout: 10_000,
        });
        return { status: res.status };
      };

      // 1. ENOENT from openSync MUST NEVER report write_confinement: "bwrap"!
      const resEnoent = await runHostWriteConfinementSelfTestAsync({
        osPlatform: "linux",
        binaryExists: () => true,
        execProbeAsync: async (_cmd, args, env) => execScriptWithMode("open:ENOENT", args, env),
      });
      expect(resEnoent, "/readyz Linux probe MUST NOT misclassify ENOENT as bwrap").toBe("none");

      // Also verify synchronous probe rejects ENOENT!
      const syncEnoent = runHostWriteConfinementSelfTest({
        osPlatform: "linux",
        binaryExists: () => true,
        execProbe: (_cmd, args, env) => execScriptWithMode("open:ENOENT", args, env),
      });
      expect(syncEnoent, "sync /readyz Linux probe MUST NOT misclassify ENOENT as bwrap").toBe("none");

      // Verify bwrap args remount /tmp read-only AFTER --tmpfs /tmp and --bind scratchDir!
      const remountTmpIdx = capturedBwrapArgs.findIndex(
        (a, i) => a === "--remount-ro" && capturedBwrapArgs[i + 1] === "/tmp",
      );
      const bindIdx = capturedBwrapArgs.indexOf("--bind");
      expect(remountTmpIdx, `bwrap args must remount /tmp read-only; args=${JSON.stringify(capturedBwrapArgs)}`).toBeGreaterThan(-1);
      expect(bindIdx).toBeGreaterThan(-1);
      expect(remountTmpIdx, "--remount-ro /tmp must come after --bind scratchDir").toBeGreaterThan(bindIdx);

      // 2. Post-open writeSync / closeSync errors MUST FAIL CLOSED ("none") and unlink probe file!
      for (const postOpenMode of ["write:EACCES", "write:EROFS", "close:EROFS"] as const) {
        const beforeProbes = new Set(
          readdirSync("/tmp").filter((n) => n.startsWith(`cimedic-readyz-probe-${process.pid}-`)),
        );
        const res = await runHostWriteConfinementSelfTestAsync({
          osPlatform: "linux",
          binaryExists: () => true,
          execProbeAsync: async (_cmd, args, env) => execScriptWithMode(postOpenMode, args, env),
        });
        const leakedProbes = readdirSync("/tmp").filter(
          (n) => n.startsWith(`cimedic-readyz-probe-${process.pid}-`) && !beforeProbes.has(n),
        );
        expect(res, `/readyz probe MUST return 'none' on post-open ${postOpenMode}`).toBe("none");
        expect(leakedProbes, `/readyz probe MUST unlink probe file on ${postOpenMode}`).toEqual([]);
      }

      // 3. Genuine openSync EROFS / EACCES / EPERM (without creating probe file) MUST report "bwrap"!
      for (const deniedMode of ["open:EROFS", "open:EACCES", "open:EPERM"] as const) {
        const res = await runHostWriteConfinementSelfTestAsync({
          osPlatform: "linux",
          binaryExists: () => true,
          execProbeAsync: async (_cmd, args, env) => execScriptWithMode(deniedMode, args, env),
        });
        expect(res, `/readyz probe MUST accept openSync ${deniedMode} as bwrap`).toBe("bwrap");
      }

      // 4. EEXIST MUST fail closed ("none")!
      const resEexist = await runHostWriteConfinementSelfTestAsync({
        osPlatform: "linux",
        binaryExists: () => true,
        execProbeAsync: async (_cmd, args, env) => execScriptWithMode("open:EEXIST", args, env),
      });
      expect(resEexist, "/readyz probe MUST reject EEXIST").toBe("none");
    } finally {
      if (existsSync(tmp)) {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  }, 30_000);
});
