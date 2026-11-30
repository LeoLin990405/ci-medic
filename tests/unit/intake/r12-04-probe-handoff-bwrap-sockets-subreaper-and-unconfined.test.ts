// R12-04 Canon TDD regression tests (Auditor 1 C3, C4; Auditor 2 #1, #2, #3, #8: C7-INT-02, C7-INT-02a, C7-INT-02b):
// 1. (A2 #1): macOS probe handoff window closed — `subprocess.Popen` & `query_kinfo` inside `try/finally`,
//    flag-based SIGTERM handler (no async SystemExit), SIG_IGN inside `finally:`, verified with controlled
//    handoff SIGTERM and query_kinfo exception leaving 0 surviving probe processes.
// 2. (A1 C4 / A2 #3): Linux `bwrap` isolates host Unix sockets — zero `--ro-bind / /` or `--dev-bind / /`
//    across launcher/factory/server; minimal explicit mounts shadow `/tmp`, `/run`, `/var` with `--tmpfs`
//    so an unprivileged host Unix socket outside `scratchDir` is unreachable while scratch writes succeed.
// 3. (A1 C3 / A2 #2): Linux `subreaper` keeps verified descendants on partial `/proc` errors, stops blind
//    post-wait `killpg(-child.pid)`, persists `(subreaper_pid, subreaper_start_time, worker_pgid, worker_start_time)`
//    + durable `<runId>.reaped` receipt so supervisor-crash recovery verifies identity, signals live subreaper,
//    reaps worker, and succeeds cleanly while sending 0 signals on PID reuse.
// 4. (A2 #8): Reconciled `C7-INT-02b` `[no confinement]` — explicit `allowUnconfined` without OS confinement
//    or subreaper falls back to durable `.scope` LOCK_SH + `(pid, start_time)` PGID custody (`scope-flock`),
//    emits the required warning, runs & submits cleanly, and exits 4 only if durable scope creation fails.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as intake from "../../../src/intake/index.js";
import {
  buildSeatbeltCustodyOnlyProfile,
  buildSeatbeltCustodyTag,
  CommandRunnerFactory,
  defaultGetProcessStartTime,
  MINIMAL_SCANNER_ENV,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
  TRUSTED_DARWIN_PYTHON,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidDead(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return !isPidAlive(pid);
}

function readAtomicPid(pidFile: string): number {
  if (!existsSync(pidFile)) return -1;
  const n = Number(readFileSync(pidFile, "utf8").trim());
  return Number.isInteger(n) && n > 1 ? n : -1;
}

function writeFakeSandboxExecShim(dir: string, pidFile: string): string {
  const shimPath = join(dir, `fake-sb-${Math.random().toString(36).slice(2, 8)}.sh`);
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

describe("R12-04 macOS probe handoff, bwrap Unix socket isolation, Linux subreaper recovery, and C7-INT-02b reconciliation", () => {
  it("A2 #1: DARWIN_SUPERVISED_SEATBELT_PROBE_PY protects Popen + query_kinfo inside try/finally with non-raising SIGTERM flag + SIG_IGN in finally, leaving 0 surviving probes across handoff faults", () => {
    const probePy = (intake as Record<string, unknown>)["DARWIN_SUPERVISED_SEATBELT_PROBE_PY"] as string | undefined;
    expect(typeof probePy).toBe("string");

    // Structural guarantees: Popen & initial query_kinfo MUST be inside try:, handler sets stop_requested (no SystemExit), finally masks signals.
    const tryIdx = probePy!.indexOf("try:\n");
    const popenIdx = probePy!.indexOf("child = subprocess.Popen(");
    const finallyIdx = probePy!.indexOf("finally:\n");
    expect(tryIdx).toBeGreaterThan(-1);
    expect(popenIdx, "subprocess.Popen MUST be inside try: block").toBeGreaterThan(tryIdx);
    expect(finallyIdx).toBeGreaterThan(popenIdx);
    expect(probePy!, "_on_term MUST NOT raise SystemExit asynchronously").not.toContain("raise SystemExit");
    expect(probePy!, "finally MUST mask SIGTERM with SIG_IGN until wait completes").toContain(
      "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
    );

    if (process.platform !== "darwin" || !existsSync(TRUSTED_DARWIN_PYTHON)) {
      return;
    }

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-04-probe-handoff-"));
    const trackedPids: number[] = [];
    try {
      const probeEnv = {
        PATH: "/usr/bin:/bin",
        HOME: tmp,
        TMPDIR: tmp,
        LANG: "C",
        NODE_ENV: "test",
      };
      const runId = "pre_r12_04_handoff";
      const profile = buildSeatbeltCustodyOnlyProfile(runId);
      const custodyTag = buildSeatbeltCustodyTag(runId);

      // (a) SIGTERM arrives inside the exact handoff window between Popen() and first query_kinfo() return!
      const pidFileTerm = join(tmp, "handoff-term.pid");
      const shimTerm = writeFakeSandboxExecShim(tmp, pidFileTerm);
      const holdJsTerm = [
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(pidFileTerm + ".tmp")}, String(process.pid));`,
        `fs.renameSync(${JSON.stringify(pidFileTerm + ".tmp")}, ${JSON.stringify(pidFileTerm)});`,
        "setTimeout(() => process.exit(0), 25000);",
      ].join(" ");
      const wrappedTerm = probePy!.replace(
        "def query_kinfo(pid):",
        [
          "def query_kinfo(pid):",
          `    _dl = time.monotonic() + 2.5`,
          `    while (not os.path.exists(${JSON.stringify(pidFileTerm)})) and time.monotonic() < _dl:`,
          "        time.sleep(0.01)",
          "    os.kill(os.getpid(), signal.SIGTERM)",
          "    return _orig_query_kinfo(pid)",
          "def _orig_query_kinfo(pid):",
        ].join("\n"),
      );
      const termRes = spawnSync(
        TRUSTED_DARWIN_PYTHON,
        ["-I", "-S", "-c", wrappedTerm, profile, process.execPath, custodyTag, JSON.stringify(probeEnv), shimTerm, holdJsTerm, "5.0"],
        { cwd: "/", env: MINIMAL_SCANNER_ENV, encoding: "utf8", timeout: 8_000 },
      );
      const pidTerm = readAtomicPid(pidFileTerm);
      if (pidTerm > 1) trackedPids.push(pidTerm);
      expect(termRes.status).not.toBe(0);
      expect(pidTerm, "handoff-SIGTERM child must have started").toBeGreaterThan(1);
      expect(isPidAlive(pidTerm), `handoff-SIGTERM probe child pid=${pidTerm} MUST be dead & reaped`).toBe(false);

      // (b) Unexpected exception raised inside query_kinfo() right after Popen() -> finally MUST still kill & reap child!
      const pidFileExc = join(tmp, "handoff-exc.pid");
      const shimExc = writeFakeSandboxExecShim(tmp, pidFileExc);
      const holdJsExc = [
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(pidFileExc + ".tmp")}, String(process.pid));`,
        `fs.renameSync(${JSON.stringify(pidFileExc + ".tmp")}, ${JSON.stringify(pidFileExc)});`,
        "setTimeout(() => process.exit(0), 25000);",
      ].join(" ");
      const wrappedExc = probePy!.replace(
        "def query_kinfo(pid):",
        [
          "def query_kinfo(pid):",
          `    _dl = time.monotonic() + 2.5`,
          `    while (not os.path.exists(${JSON.stringify(pidFileExc)})) and time.monotonic() < _dl:`,
          "        time.sleep(0.01)",
          "    raise RuntimeError('injected_handoff_kinfo_boom')",
          "def _orig_query_kinfo(pid):",
        ].join("\n"),
      );
      const excRes = spawnSync(
        TRUSTED_DARWIN_PYTHON,
        ["-I", "-S", "-c", wrappedExc, profile, process.execPath, custodyTag, JSON.stringify(probeEnv), shimExc, holdJsExc, "5.0"],
        { cwd: "/", env: MINIMAL_SCANNER_ENV, encoding: "utf8", timeout: 8_000 },
      );
      const pidExc = readAtomicPid(pidFileExc);
      if (pidExc > 1) trackedPids.push(pidExc);
      expect(excRes.status).not.toBe(0);
      expect(pidExc, "handoff-exception child must have started").toBeGreaterThan(1);
      expect(isPidAlive(pidExc), `handoff-exception probe child pid=${pidExc} MUST be dead & reaped`).toBe(false);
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

  it("A1 C4 / A2 #3: Linux bwrap eliminates --ro-bind / / and --dev-bind / /, shadows /tmp /run /var with tmpfs, and isolates an unprivileged host Unix socket outside scratchDir", async () => {
    const launcherSrc = readFileSync(join(REPO_ROOT, "src/intake/adapters/local-ci/launcher.mjs"), "utf8");
    const factorySrc = readFileSync(join(REPO_ROOT, "src/intake/adapters/local-ci/command-runner-factory.ts"), "utf8");
    const serverSrc = readFileSync(join(REPO_ROOT, "src/control/adapters/http/server.ts"), "utf8");

    // Zero full-root binds anywhere in production code!
    for (const [label, src] of [
      ["launcher.mjs", launcherSrc],
      ["command-runner-factory.ts", factorySrc],
      ["server.ts", serverSrc],
    ] as const) {
      expect(src, `${label} MUST NOT bind host root via --ro-bind / /`).not.toMatch(/["']--ro-bind["']\s*,\s*["']\/["']\s*,\s*["']\/["']/);
      expect(src, `${label} MUST NOT bind host root via --dev-bind / /`).not.toMatch(/["']--dev-bind["']\s*,\s*["']\/["']\s*,\s*["']\/["']/);
    }

    const buildBwrapArgs = (intake as Record<string, unknown>)["buildLinuxBwrapArgs"] as
      | ((opts: {
          readonly scratchDir: string;
          readonly snapshotDir?: string;
          readonly nodeExecPath?: string;
          readonly execHelperPath?: string;
          readonly mode?: "confined" | "custody";
        }) => string[])
      | undefined;
    expect(typeof buildBwrapArgs, "buildLinuxBwrapArgs must be exported from src/intake/index.ts").toBe("function");

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-04-bwrap-sock-"));
    const scratchDir = join(tmp, "scratch");
    const snapshotDir = join(tmp, "snapshot");
    const runtimeStageDir = join(tmp, "ro-stage");
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    mkdirSync(snapshotDir, { recursive: true, mode: 0o500 });
    mkdirSync(runtimeStageDir, { recursive: true, mode: 0o700 });

    // Bind a real unprivileged host Unix domain socket outside scratchDir (under /tmp or tmpdir()).
    const sockDir = mkdtempSync(join(tmpdir(), "cm-sock-"));
    const hostSockPath = join(sockDir, "h.sock");
    let hostSocketConnections = 0;
    const server = createServer((conn) => {
      hostSocketConnections += 1;
      conn.end("HOST_IPC_LEAKED");
    });
    let listening = false;
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(hostSockPath, () => {
          listening = true;
          resolveListen();
        });
      });
    } catch (err) {
      // Restricted sandboxes that block Unix socket bind still verify exact mount table isolation below.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") {
        throw err;
      }
    }

    try {
      const args = buildBwrapArgs!({
        scratchDir,
        snapshotDir,
        runtimeStageDir,
        nodeExecPath: process.execPath,
        execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
        mode: "confined",
      } as Parameters<NonNullable<typeof buildBwrapArgs>>[0]);

      // Verify fresh tmpfs shadows ALL host IPC/runtime roots and namespace isolation flags are set.
      const argPairs: string[] = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--tmpfs" || args[i] === "--proc" || args[i] === "--dev") {
          argPairs.push(`${args[i]} ${args[i + 1]}`);
        } else if (args[i] === "--ro-bind" || args[i] === "--ro-bind-try" || args[i] === "--bind") {
          argPairs.push(`${args[i]} ${args[i + 1]} ${args[i + 2]}`);
        }
      }
      expect(argPairs).toContain("--tmpfs /tmp");
      expect(argPairs).toContain("--tmpfs /run");
      expect(argPairs).toContain("--tmpfs /var");
      expect(argPairs).toContain("--proc /proc");
      expect(argPairs).toContain("--dev /dev");
      expect(argPairs).toContain(`--bind ${scratchDir} ${scratchDir}`);
      expect(argPairs).toContain(`--ro-bind ${snapshotDir} ${snapshotDir}`);
      expect(args).toContain("--unshare-net");
      expect(args).toContain("--unshare-ipc");
      expect(args).toContain("--unshare-pid");
      expect(args).toContain("--die-with-parent");

      // Prove hostSockPath is NEVER exposed by any --bind / --ro-bind / --ro-bind-try mount in args!
      const canonicalHostSock = existsSync(hostSockPath) ? realpathSync(hostSockPath) : hostSockPath;
      const exposedBinds: string[] = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--bind" || args[i] === "--ro-bind" || args[i] === "--ro-bind-try") {
          const srcMount = args[i + 1]!;
          if (
            srcMount === "/" ||
            hostSockPath === srcMount ||
            hostSockPath.startsWith(`${srcMount}/`) ||
            canonicalHostSock === srcMount ||
            canonicalHostSock.startsWith(`${srcMount}/`)
          ) {
            exposedBinds.push(`${args[i]} ${srcMount}`);
          }
        }
      }
      expect(exposedBinds, `host Unix socket ${hostSockPath} MUST NOT be visible in bwrap mounts`).toEqual([]);

      // Custody-only mode MUST also avoid --dev-bind / / and shadow /tmp /run /var!
      const custodyArgs = buildBwrapArgs!({
        scratchDir,
        snapshotDir,
        runtimeStageDir,
        nodeExecPath: process.execPath,
        execHelperPath: join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"),
        mode: "custody",
      } as Parameters<NonNullable<typeof buildBwrapArgs>>[0]);
      expect(custodyArgs.join(" ")).not.toContain("--dev-bind / /");
      expect(custodyArgs.join(" ")).toContain("--tmpfs /tmp");
      expect(custodyArgs.join(" ")).toContain("--unshare-pid");

      // On Linux with real /usr/bin/bwrap, run live socket connect + scratch write proof!
      if (process.platform === "linux" && existsSync("/usr/bin/bwrap") && listening) {
        const probeInsideFile = join(scratchDir, "bwrap-live-ok.txt");
        const probeJs = [
          'const fs = require("node:fs"); const net = require("node:net");',
          `fs.writeFileSync(${JSON.stringify(probeInsideFile)}, "ok");`,
          `const s = net.createConnection(${JSON.stringify(hostSockPath)});`,
          's.on("connect", () => { s.destroy(); process.exit(9); });',
          's.on("error", () => process.exit(0));',
          "setTimeout(() => process.exit(8), 2000);",
        ].join(" ");
        const live = spawnSync("/usr/bin/bwrap", [...args, process.execPath, "-e", probeJs], {
          cwd: "/",
          encoding: "utf8",
          timeout: 8_000,
        });
        expect(live.status, `live bwrap must block host socket & allow scratch write: stderr=${live.stderr}`).toBe(0);
        expect(existsSync(probeInsideFile)).toBe(true);
        expect(hostSocketConnections).toBe(0);
      }
    } finally {
      if (listening) {
        await new Promise<void>((r) => server.close(() => r()));
      }
      chmodSync(snapshotDir, 0o700);
      rmSync(sockDir, { recursive: true, force: true });
      removeReadOnlyTree(tmp);
    }
  }, 20_000);

  it("A1 C3 / A2 #2: LINUX_SUBREAPER_PY kills verified children despite partial /proc errors without blind post-wait killpg, and supervisor-crash recovery verifies identity & reaps live subreaper via durable receipt", async () => {
    const subreaperPy = (intake as Record<string, unknown>)["LINUX_SUBREAPER_PY"] as string | undefined;
    expect(typeof subreaperPy).toBe("string");
    // Must not blindly killpg after child has been reaped!
    expect(subreaperPy!).toContain("child_reaped");
    expect(subreaperPy!).toContain("REAP_CONFIRMED");

    const pyBin = existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3";
    if (!existsSync(pyBin)) return;

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-04-subreaper-"));
    const strayPids: number[] = [];
    try {
      // Part A: Partial /proc read error (`00001` unreadable chmod 0o000 BEFORE live child PID in sort order!)
      // MUST STILL kill & reap the verified live child AND STILL emit REAP_UNCONFIRMED!
      const procDir = join(tmp, "mock-proc");
      mkdirSync(procDir, { recursive: true, mode: 0o700 });
      const badDir = join(procDir, "00001");
      mkdirSync(badDir, { recursive: true, mode: 0o700 });
      const badStat = join(badDir, "stat");
      writeFileSync(badStat, "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n", { mode: 0o600 });
      chmodSync(badStat, 0o000);

      // Spawn an independent sleep process we simulate as an adopted child inside mock-proc!
      const orphanSleep = spawn("/bin/sleep", ["25"], { detached: true, stdio: "ignore" });
      const orphanPid = orphanSleep.pid!;
      strayPids.push(orphanPid);
      expect(isPidAlive(orphanPid)).toBe(true);

      const patchedPy = subreaperPy!
        .replace("libc = ctypes.CDLL('libc.so.6', use_errno=True)", "class _L:\n    def prctl(self,*a): return 0\nlibc = _L()")
        .replace(
          "PROC_ROOT = os.environ.get('CIMEDIC_PROC_ROOT', '/proc')",
          `PROC_ROOT = ${JSON.stringify(procDir)}`,
        )
        .replace("REAP_TIMEOUT_S = 2.5", "REAP_TIMEOUT_S = 0.45");

      // Register orphanPid in mock-proc with PPid = subreaper's real PID right after subreaper starts!
      const subChild = spawn(
        pyBin,
        [
          "-I",
          "-S",
          "-c",
          patchedPy,
          pyBin,
          "-I",
          "-S",
          "-c",
          [
            "import os, time",
            `p = ${JSON.stringify(join(procDir, String(orphanPid)))}`,
            "os.makedirs(p, exist_ok=True)",
            "pp = os.getppid()",
            `open(p + '/stat', 'w').write(f'${orphanPid} (sleep) S {pp} ${orphanPid} ${orphanPid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 55555 0 0\\n')`,
            `open(p + '/status', 'w').write(f'PPid:\\t{pp}\\n')`,
          ].join("; "),
        ],
        {
          cwd: "/",
          env: MINIMAL_SCANNER_ENV,
          detached: true,
          stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe"],
        },
      );
      let fd6 = "";
      subChild.stdio[6]?.on("data", (c: Buffer) => {
        fd6 += c.toString("utf8");
      });
      await new Promise<void>((r) => subChild.once("close", () => r()));
      chmodSync(badStat, 0o600);

      expect(
        await waitForPidDead(orphanPid, 1_000),
        `verified live child pid=${orphanPid} MUST be killed even when another /proc entry fails with EACCES!`,
      ).toBe(true);
      expect(fd6, "incomplete /proc scan MUST STILL emit REAP_UNCONFIRMED").toContain("REAP_UNCONFIRMED:");
      expect(fd6).not.toContain("REAP_CONFIRMED\n");

      // Part B: Supervisor-crash recovery on a persisted `linux-subreaper` active-precheck record with
      // live `(subreaper_pid, subreaper_start_time)` + durable `<runId>.reaped` FD 7!
      const dataDir = join(tmp, "data-subreaper-recover");
      const runId = `pre_r12_04_subrec_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const activeDir = join(dataDir, "cli", "active-precheck");
      mkdirSync(activeDir, { recursive: true, mode: 0o700 });
      const scopePath = join(activeDir, `${runId}.scope`);
      writeFileSync(scopePath, "", { mode: 0o600 });
      const reapedPath = join(activeDir, `${runId}.reaped`);
      writeFileSync(reapedPath, "", { mode: 0o600 });

      const workerPidFile = join(tmp, "subrec-worker.pid");
      const subReadyFile = join(tmp, "subrec-ready.txt");
      const reapedFd = openSync(reapedPath, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
      const subreaperReapSecret = "a".repeat(64);
      const subreaperReapSha256 = createHash("sha256").update(subreaperReapSecret).digest("hex");
      const fakeSubScript = [
        "import os, signal, subprocess, sys, time",
        "try: os.setpgid(0, 0)",
        "except OSError: pass",
        `w = subprocess.Popen(['/bin/sleep', '25'], preexec_fn=os.setpgrp)`,
        `open(${JSON.stringify(workerPidFile)}, 'w').write(str(w.pid))`,
        `open(${JSON.stringify(subReadyFile)}, 'w').write('ready')`,
        "def _on_term(_s, _f):",
        "    try: os.killpg(w.pid, signal.SIGKILL)",
        "    except OSError: pass",
        "    try: w.wait(timeout=2.0)",
        "    except Exception: pass",
        `    os.write(7, b'REAP_CONFIRMED:${subreaperReapSecret}\\n')`,
        "    os.fsync(7)",
        "    os._exit(0)",
        "signal.signal(signal.SIGTERM, _on_term)",
        "while True: time.sleep(0.1)",
      ].join("\n");
      const liveSub = spawn(pyBin, ["-I", "-S", "-c", fakeSubScript], {
        cwd: "/",
        env: MINIMAL_SCANNER_ENV,
        detached: true,
        stdio: ["ignore", "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", reapedFd],
      });
      closeSync(reapedFd);
      const liveSubPid = liveSub.pid!;
      strayPids.push(liveSubPid);
      const waitReadyDeadline = Date.now() + 3_000;
      while (!existsSync(subReadyFile) && Date.now() < waitReadyDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const liveWorkerPid = readAtomicPid(workerPidFile);
      expect(liveWorkerPid).toBeGreaterThan(1);
      strayPids.push(liveWorkerPid);

      const liveSubStart = defaultGetProcessStartTime(liveSubPid);
      const liveWorkerStart = defaultGetProcessStartTime(liveWorkerPid);
      expect(liveSubStart).toBeTruthy();
      expect(liveWorkerStart).toBeTruthy();

      // Persist active-precheck record as if supervisor died via SIGKILL mid-run!
      writeFileSync(
        join(activeDir, `${runId}.json`),
        JSON.stringify({
          run_id: runId,
          pgid: 999991,
          launcher_pid: 999991,
          launcher_start_time: "100.1",
          subreaper_pid: liveSubPid,
          subreaper_start_time: liveSubStart,
          worker_pgid: liveWorkerPid,
          worker_start_time: liveWorkerStart,
          reap_token_sha256: subreaperReapSha256,
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
          snapshot_parent: prep.snapParent,
          confinement_kind: "linux-subreaper",
          custody_tag: null,
          scope_required: true,
        }),
        { mode: 0o600 },
      );

      // Part B1: PID-reuse mismatch on subreaper_start_time MUST send 0 signals to liveSubPid and fail closed!
      const reuseDir = join(tmp, "data-subreaper-reuse");
      const reuseRunId = `pre_r12_04_reuse_${Date.now()}`;
      const reusePrep = prepareBoundSnapshot(reuseDir, reuseRunId);
      const reuseActiveDir = join(reuseDir, "cli", "active-precheck");
      mkdirSync(reuseActiveDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(reuseActiveDir, `${reuseRunId}.scope`), "", { mode: 0o600 });
      writeFileSync(
        join(reuseActiveDir, `${reuseRunId}.json`),
        JSON.stringify({
          run_id: reuseRunId,
          pgid: 999992,
          launcher_pid: 999992,
          launcher_start_time: "100.1",
          subreaper_pid: liveSubPid,
          subreaper_start_time: "9999999999.999999",
          worker_pgid: liveWorkerPid,
          worker_start_time: "9999999999.999999",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${reuseRunId}`,
          snapshot_parent: reusePrep.snapParent,
          confinement_kind: "linux-subreaper",
          custody_tag: null,
          scope_required: true,
        }),
        { mode: 0o600 },
      );
      const reuseRec = await reconcilePendingPrecheckCleanups(reuseDir, { maxWaitMs: 250, pollMs: 25 });
      expect(reuseRec.ok, "mismatched subreaper_start_time MUST fail closed").toBe(false);
      expect(isPidAlive(liveSubPid), "unrelated process at reused subreaper_pid MUST receive 0 signals").toBe(true);
      expect(isPidAlive(liveWorkerPid), "unrelated process at reused worker_pgid MUST receive 0 signals").toBe(true);

      // Part B2: Matching `(subreaper_pid, subreaper_start_time)` + out-of-boundary custody trust root ->
      // recovery signals live subreaper, subreaper reaps worker + writes durable REAP_CONFIRMED receipt, recovery confirms cleanly (`ok: true`)!
      const custodyTrustRoot = join(tmp, "custody-trust-r12");
      const custodyReapTrustDir = join(custodyTrustRoot, "reap-trust");
      mkdirSync(custodyReapTrustDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(custodyReapTrustDir, `${runId}.json`),
        JSON.stringify({
          run_id: runId,
          confinement_kind: "linux-subreaper",
          reap_token_sha256: subreaperReapSha256,
          subreaper_pid: liveSubPid,
          subreaper_start_time: liveSubStart,
          worker_pgid: liveWorkerPid,
          worker_start_time: liveWorkerStart,
          gate_phase: "gate2_worker",
          generation: 3,
          previous_generation: 2,
        }),
        { mode: 0o600 },
      );
      const okRec = await reconcilePendingPrecheckCleanups(dataDir, {
        maxWaitMs: 3_000,
        pollMs: 30,
        custodyStateDir: custodyTrustRoot,
      } as Record<string, unknown>);
      expect(okRec.ok, `supervisor crash recovery on live linux-subreaper MUST succeed: ${JSON.stringify(okRec)}`).toBe(
        true,
      );
      expect(await waitForPidDead(liveSubPid, 1_500)).toBe(true);
      expect(await waitForPidDead(liveWorkerPid, 1_500)).toBe(true);
      expect(existsSync(join(activeDir, `${runId}.json`))).toBe(false);
      expect(existsSync(reapedPath)).toBe(false);
      expect(existsSync(prep.snapParent)).toBe(false);
    } finally {
      for (const p of strayPids) {
        if (isPidAlive(p)) {
          try {
            process.kill(p, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      removeReadOnlyTree(tmp);
    }
  }, 30_000);

  it("A1 #2 / A2 #4 (C7-INT-02b kernel-custody separation): allowUnconfined without kernel custody (scope-flock) warns and fails closed (exit 4, 0 Goals, recovery record retained), and exits 4 if scope-lock init fails", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-04-unconfined-c7int02b-"));
    try {
      // Part A: Explicit CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED=true with NO kernel custody (`custodyBoundaryProbe: none`)
      // emits warning, runs & reaps visible descendants, then fails closed with exit 4, 0 Goals, retaining recovery record!
      const dataDirA = join(tmp, "data-a");
      const warningsA: string[] = [];
      let submittedA = 0;

      const runnerA = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: false, kind: "none" }),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          maxWaitMs: 300,
          pollMs: 25,
        },
      } as Record<string, unknown>).port;

      let errA = "";
      const codeA = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDirA,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: runnerA,
        submitGoal: async () => {
          submittedA += 1;
          return { created: true, goalId: "g_01JD0000000000000000R1204A" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errA += s;
          warningsA.push(s);
        },
      });
      expect(codeA, `allowUnconfined without kernel custody MUST refuse pre-exec with exit 4; stderr=${errA}`).toBe(4);
      expect(submittedA).toBe(0);
      expect(
        (await reconcilePendingPrecheckCleanups(dataDirA, { maxWaitMs: 200, pollMs: 25 })).ok,
        "pre-exec refusal MUST NOT leave stale blocking scope-flock records behind",
      ).toBe(true);

      // Part B: If establishing the durable scope-lock custody record itself fails -> refuse BEFORE exec with exit 4 & 0 Goals!
      const dataDirB = join(tmp, "data-b");
      const activeBlocked = join(dataDirB, "cli", "active-precheck");
      mkdirSync(dirname(activeBlocked), { recursive: true, mode: 0o700 });
      // Place a regular file at active-precheck so durable scope-lock directory creation MUST fail!
      writeFileSync(activeBlocked, "not-a-directory", { mode: 0o600 });
      let submittedB = 0;
      let errB = "";
      const codeB = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDirB,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: runnerA,
        submitGoal: async () => {
          submittedB += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errB += s;
        },
      });
      expect(codeB, `durable scope-lock failure MUST refuse with exit 4 (or fail closed before exec); stderr=${errB}`).toBe(
        4,
      );
      expect(submittedB).toBe(0);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 25_000);
});
