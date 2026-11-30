// R11-03 TDD regression tests (Auditor 1 C4, Auditor 2 #4: C7-INT-02 steps 4-5, C7-INT-02b):
// 1. `DARWIN_SUPERVISED_SEATBELT_PROBE_PY` reuses `DARWIN_SEATBELT_CUSTODY_HELPERS_PY` (exact 9-arg ARM64
//    variadic `sandbox_check` ABI, `_SB_FLAGS = 2 | 0x40000000`, control tag `com.cimedic.custody.__control__`),
//    captures `expected_start` immediately after `Popen` (before readiness wait), and unconditionally reaps
//    its direct `Popen` handle in `finally:`.
// 2. Exercising the REAL production `runLiveSeatbeltPositiveAttributionProbe` + `DARWIN_SUPERVISED_SEATBELT_PROBE_PY`
//    with real spawned child processes on:
//    (a) never-ready probe child (never writes "R"),
//    (b) identity lookup failure (`sysctl` fails -> `expected_start` is `None`),
//    (c) outer probe timeout (`SIGTERM` mid-wait)
//    returns `false` AND leaves ZERO surviving probe processes before returning.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as intake from "../../../src/intake/index.js";
import {
  buildSeatbeltCustodyOnlyProfile,
  buildSeatbeltCustodyTag,
  MINIMAL_SCANNER_ENV,
  TRUSTED_DARWIN_PYTHON,
} from "../../../src/intake/index.js";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readAtomicPid(pidFile: string): number {
  if (!existsSync(pidFile)) return -1;
  const raw = readFileSync(pidFile, "utf8").trim();
  const n = Number(raw);
  return Number.isInteger(n) && n > 1 ? n : -1;
}

function writeFakeSandboxExecShim(dir: string, pidFile: string): string {
  // Simulates `/usr/bin/sandbox-exec -p <profile> <cmd> <args...>` by recording its own PID atomically
  // (preserved across `exec`) and execing <cmd> directly so child.pid is the real target even under heavy CPU load.
  const shimPath = join(dir, `fake-sandbox-exec-${Math.random().toString(36).slice(2, 8)}.sh`);
  writeFileSync(
    shimPath,
    [
      "#!/bin/sh",
      `printf '%s' "$$" > ${JSON.stringify(pidFile + ".tmp")}`,
      `mv ${JSON.stringify(pidFile + ".tmp")} ${JSON.stringify(pidFile)}`,
      'if [ "$1" = "-p" ]; then shift 2; fi',
      'exec "$@"',
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  chmodSync(shimPath, 0o755);
  return shimPath;
}

function makePidWritingHoldJs(pidFile: string, emitReady: boolean): string {
  return [
    'const fs = require("node:fs");',
    `const pf = ${JSON.stringify(pidFile)};`,
    'fs.writeFileSync(pf + ".tmp", String(process.pid));',
    'fs.renameSync(pf + ".tmp", pf);',
    emitReady ? 'process.stdout.write("R");' : "",
    "setTimeout(() => process.exit(0), 25000);",
  ]
    .filter(Boolean)
    .join(" ");
}

describe("R11-03 DARWIN_SUPERVISED_SEATBELT_PROBE_PY ABI parity, immediate expected_start, and unconditional direct-handle reap", () => {
  it("A1 C4 / A2 #4: DARWIN_SUPERVISED_SEATBELT_PROBE_PY reuses DARWIN_SEATBELT_CUSTODY_HELPERS_PY (9-arg arm64 ABI, _SB_FLAGS=2|0x40000000, control tag) and captures expected_start before ready wait", () => {
    const probePy = (intake as Record<string, unknown>)["DARWIN_SUPERVISED_SEATBELT_PROBE_PY"] as string | undefined;
    const helpersPy = (intake as Record<string, unknown>)["DARWIN_SEATBELT_CUSTODY_HELPERS_PY"] as string | undefined;

    expect(typeof helpersPy, "DARWIN_SEATBELT_CUSTODY_HELPERS_PY must be exported").toBe("string");
    expect(typeof probePy, "DARWIN_SUPERVISED_SEATBELT_PROBE_PY must be exported").toBe("string");
    expect(probePy!).toContain(helpersPy!);
    expect(probePy!).toContain("_SB_FLAGS = 2 | 0x40000000");
    expect(probePy!).toContain("com.cimedic.custody.__control__");
    expect(probePy!).toContain("query_seatbelt_custody(");
    expect(probePy!).not.toContain("sandbox_check(child.pid, b'mach-lookup', 1,");
  });

  it("A1 C4 / A2 #4: real production Python probe unconditionally terminates & reaps direct child on never-ready, identity lookup failure, and outer timeout (0 surviving probes)", () => {
    const runLiveProbe = (intake as Record<string, unknown>)["runLiveSeatbeltPositiveAttributionProbe"] as
      | ((
          scratchDir: string,
          probeEnv: Record<string, string>,
          profileBuilder?: (scratch: string, runId: string) => string,
          opts?: {
            readonly sandboxExecBin?: string;
            readonly holdJs?: string;
            readonly readyTimeoutMs?: number;
            readonly outerTimeoutMs?: number;
          },
        ) => boolean)
      | undefined;
    const probePy = (intake as Record<string, unknown>)["DARWIN_SUPERVISED_SEATBELT_PROBE_PY"] as string | undefined;

    expect(typeof runLiveProbe, "runLiveSeatbeltPositiveAttributionProbe must be exported").toBe("function");
    expect(typeof probePy, "DARWIN_SUPERVISED_SEATBELT_PROBE_PY must be exported").toBe("string");

    if (process.platform !== "darwin" || !existsSync(TRUSTED_DARWIN_PYTHON)) {
      return;
    }

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-03-probe-reap-"));
    const trackedPids: number[] = [];
    try {
      const probeEnv = {
        PATH: "/usr/bin:/bin",
        HOME: tmp,
        TMPDIR: tmp,
        LANG: "C",
        NODE_ENV: "test",
      };

      // Case (a): Never-ready probe child (never writes "R" to stdout) -> probe returns false AND child is ALREADY dead & reaped!
      const pidFileNeverReady = join(tmp, "never-ready.pid");
      const shimNeverReady = writeFakeSandboxExecShim(tmp, pidFileNeverReady);
      const okNeverReady = runLiveProbe!(tmp, probeEnv, (_s, rid) => buildSeatbeltCustodyOnlyProfile(rid), {
        sandboxExecBin: shimNeverReady,
        holdJs: makePidWritingHoldJs(pidFileNeverReady, false),
        readyTimeoutMs: 1_500,
        outerTimeoutMs: 8_000,
      });
      const pidNeverReady = readAtomicPid(pidFileNeverReady);
      if (pidNeverReady > 1) trackedPids.push(pidNeverReady);
      expect(okNeverReady).toBe(false);
      expect(pidNeverReady, "never-ready probe child must have actually started").toBeGreaterThan(1);
      expect(isPidAlive(pidNeverReady), `never-ready probe child pid=${pidNeverReady} MUST be dead before return`).toBe(
        false,
      );

      // Case (b): Outer timeout (`SIGTERM` arrives mid-probe while child is still sleeping) -> Python SIGTERM handler unwinds into finally and reaps child BEFORE returning!
      const pidFileTimeout = join(tmp, "outer-timeout.pid");
      const shimTimeout = writeFakeSandboxExecShim(tmp, pidFileTimeout);
      const okTimeout = runLiveProbe!(tmp, probeEnv, (_s, rid) => buildSeatbeltCustodyOnlyProfile(rid), {
        sandboxExecBin: shimTimeout,
        holdJs: makePidWritingHoldJs(pidFileTimeout, false),
        readyTimeoutMs: 10_000,
        outerTimeoutMs: 1_800,
      });
      const pidTimeout = readAtomicPid(pidFileTimeout);
      if (pidTimeout > 1) trackedPids.push(pidTimeout);
      expect(okTimeout).toBe(false);
      expect(pidTimeout, "outer-timeout probe child must have actually started").toBeGreaterThan(1);
      expect(isPidAlive(pidTimeout), `outer-timeout probe child pid=${pidTimeout} MUST be dead before return`).toBe(false);

      // Case (c): Identity lookup failure (`query_kinfo` returns err / `expected_start = None` even after child emits "R")
      // Run the REAL production `DARWIN_SUPERVISED_SEATBELT_PROBE_PY` with `sysctl` failing so `query_kinfo` returns err!
      const pidFileIdFail = join(tmp, "id-fail.pid");
      const shimIdFail = writeFakeSandboxExecShim(tmp, pidFileIdFail);
      const runId = "pre_r11_03_idfail";
      const profile = buildSeatbeltCustodyOnlyProfile(runId);
      const custodyTag = buildSeatbeltCustodyTag(runId);
      // Wrap production probe source so `query_kinfo` returns ('err', 'injected_sysctl_fail') without changing any control flow in finally:
      const wrappedSource = probePy!.replace(
        "def query_kinfo(pid):",
        "def query_kinfo(pid):\n    return ('err', 'injected_kinfo_fail')\ndef _orig_query_kinfo(pid):",
      );
      expect(wrappedSource).not.toBe(probePy);
      const idFailRes = spawnSync(
        TRUSTED_DARWIN_PYTHON,
        [
          "-I",
          "-S",
          "-c",
          wrappedSource,
          profile,
          process.execPath,
          custodyTag,
          JSON.stringify(probeEnv),
          shimIdFail,
          makePidWritingHoldJs(pidFileIdFail, true),
          "2.0",
        ],
        { cwd: "/", env: MINIMAL_SCANNER_ENV, encoding: "utf8", timeout: 6_000 },
      );
      const pidIdFail = readAtomicPid(pidFileIdFail);
      if (pidIdFail > 1) trackedPids.push(pidIdFail);
      expect(idFailRes.status).not.toBe(0);
      expect(pidIdFail, "identity-failure probe child must have actually started").toBeGreaterThan(1);
      expect(
        isPidAlive(pidIdFail),
        `identity-failure probe child pid=${pidIdFail} MUST be unconditionally terminated & reaped before return`,
      ).toBe(false);
    } finally {
      for (const p of trackedPids) {
        if (isPidAlive(p)) {
          try {
            process.kill(p, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
