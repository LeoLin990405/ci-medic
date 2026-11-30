// R11-04 TDD regression tests (Auditor 1 C3, Imp #1; Auditor 2 #3, Imp #1: C7-INT-02 steps 5-6, C7-INT-02a [timeout], C7-INT-02b):
// 1. Pre-flight unconfined custody requirement: `allowUnconfined: true` with `custodyBoundaryProbe` returning
//    `{ available: false, kind: "none" }` refuses BEFORE spawning (`status: "isolation_unavailable"`, 0 execs,
//    0 orphans, `runLocalCi` exits 4 with 0 Goals).
// 2. Linux `subreaper` PGID isolation & verifiable reap proof:
//    - Subreaper runs in its own PGID (`os.setpgid(0, 0)`) separate from worker PGID (`preexec_fn=os.setpgrp`)
//      so worker PGID SIGKILL never kills the subreaper prematurely.
//    - `find_children()` tracks `/proc` OSErrors explicitly (never swallows non-ENOENT/ESRCH errors as empty).
//    - `reap_all()` requires BOTH `find_children() == ('ok', [])` AND `waitpid(-1, WNOHANG)` raising `ECHILD`
//      before emitting `REAP_CONFIRMED` on dedicated reap-status FD 6.
//    - `CommandRunnerFactory("host")` requires verified `subreaper_reap_confirmed` evidence for `linux-subreaper`
//      across normal exit, timeout, cancel, `/proc` read error, subreaper crash, and startup recovery.
import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as intake from "../../../src/intake/index.js";
import {
  CommandRunnerFactory,
  MINIMAL_SCANNER_ENV,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
  TRUSTED_DARWIN_PYTHON,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import {
  buildPythonWrappedChildCmdSnippet,
  subreaperCustodyIsolationHostConfig,
} from "./subreaper-seatbelt-helper.js";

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

function writeSyntheticSubreaperBin(
  dir: string,
  mode: "confirm" | "proc_error" | "crash",
  denyCustodyDir?: string,
): string {
  // Synthetic subreaper wrapper implementing the exact R13-04 launcher.mjs <-> linux-subreaper FD 6/7/8 protocol
  // (separate subreaper PGID vs worker PGID, SUBREAPER_READY + FD 8 GO gate before worker spawn,
  //  FD 6 SUBREAPER_META + REAP_CONFIRMED/REAP_UNCONFIRMED, FD 7 durable receipt) with real OS write-denial on custodyDir.
  const scriptPath = join(dir, `subreaper-${mode}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.py`);
  const childCmdLine = buildPythonWrappedChildCmdSnippet(denyCustodyDir);
  writeFileSync(
    scriptPath,
    [
      `#!${existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3"}`,
      "import os, select, signal, subprocess, sys, time",
      "try: os.setpgid(0, 0)",
      "except OSError: pass",
      `MODE = ${JSON.stringify(mode)}`,
      "child = None",
      "stop_requested = False",
      "stop_signum = 0",
      "reap_token = ''",
      "def write_receipt():",
      "    try:",
      "        msg = f'REAP_CONFIRMED:{reap_token}\\n' if reap_token else 'REAP_CONFIRMED\\n'",
      "        os.write(7, msg.encode('utf-8'))",
      "        os.fsync(7)",
      "    except OSError: pass",
      "def finish_reap(rc):",
      "    if child is not None:",
      "        try: os.killpg(child.pid, signal.SIGKILL)",
      "        except OSError: pass",
      "        try: child.wait(timeout=2.0)",
      "        except Exception: pass",
      "    if MODE == 'confirm':",
      "        write_receipt()",
      "        msg = f'REAP_CONFIRMED:{reap_token}\\n' if reap_token else 'REAP_CONFIRMED\\n'",
      "        os.write(6, msg.encode('utf-8'))",
      "        sys.exit(rc)",
      "    elif MODE == 'proc_error':",
      "        os.write(6, b'REAP_UNCONFIRMED:proc_status_failed:999:13\\n')",
      "        sys.exit(rc)",
      "    else:",
      "        os._exit(137)",
      "def on_sig(signum, _frame):",
      "    global stop_requested, stop_signum",
      "    stop_requested = True",
      "    stop_signum = signum",
      "signal.signal(signal.SIGTERM, on_sig)",
      "signal.signal(signal.SIGINT, on_sig)",
      "os.write(6, f'SUBREAPER_READY:{os.getpid()}:\\n'.encode('utf-8'))",
      "has_gate = False",
      "try:",
      "    os.fstat(8)",
      "    has_gate = True",
      "except OSError:",
      "    has_gate = False",
      "gate_ok = not has_gate",
      "if has_gate:",
      "    buf = b''",
      "    while not stop_requested:",
      "        r, _, _ = select.select([8], [], [], 0.05)",
      "        if not r: continue",
      "        ch = os.read(8, 256)",
      "        if not ch: break",
      "        buf += ch",
      "        if b'\\n' in buf:",
      "            line = buf.decode('utf-8', 'replace').strip()",
      "            if line == 'GO':",
      "                gate_ok = True",
      "            elif line.startswith('GO:') and len(line) > 3:",
      "                reap_token = line[3:]",
      "                gate_ok = True",
      "            break",
      "    try: os.close(8)",
      "    except OSError: pass",
      "if not gate_ok or stop_requested:",
      "    finish_reap(128 + (stop_signum if stop_signum > 0 else signal.SIGTERM))",
      childCmdLine,
      "child = subprocess.Popen(child_cmd, pass_fds=(3, 4, 5), preexec_fn=os.setpgrp)",
      "for _fd in (3, 4, 5):",
      "    try: os.close(_fd)",
      "    except OSError: pass",
      "os.write(6, f'SUBREAPER_META:{os.getpid()}::{child.pid}:\\n'.encode('utf-8'))",
      // R28-04: simulate the production WORKER_EXEC_CONFIRMED positive exec proof. On Linux the real
      // subreaper detects the execve cmdline change via /proc; macOS has no /proc, so this synthetic
      // wrapper emits the frame once the worker has survived the pre-exec window (>=3 alive polls).
      // A pre-exec signal death dies before that window and never confirms exec.
      "alive_polls = 0",
      "exec_confirmed = False",
      "while not stop_requested:",
      "    rc = child.poll()",
      "    if rc is None:",
      "        alive_polls += 1",
      "        if not exec_confirmed and alive_polls >= 3:",
      "            exec_confirmed = True",
      "            os.write(6, b'WORKER_EXEC_CONFIRMED\\n')",
      "    else:",
      "        finish_reap(rc if rc >= 0 else 128 + (-rc))",
      "    time.sleep(0.02)",
      "finish_reap(128 + (stop_signum if stop_signum > 0 else signal.SIGTERM))",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("R11-04 C7-INT-02b unconfined kernel-custody separation and Linux subreaper PGID isolation + reap proof", () => {
  it("A2 #3 / #4: allowUnconfined without kernel custody (scope-flock) warns and fails closed (cleanup_unconfirmed / exit 4 / 0 Goals), while allowUnconfined WITH kernel custody succeeds with warning", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-04-preflight-"));
    try {
      const dataDir = join(tmp, "data");
      const runId = `pre_r11_04_nocust_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const argv = [
        process.execPath,
        "-e",
        'console.log("not ok 1\\n# fail 1"); process.exit(1);',
      ];
      const warnings: string[] = [];

      const runnerNoCustody = CommandRunnerFactory.create("host", {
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

      const res = await runnerNoCustody.run({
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
        allowUnconfined: true,
        onWarning: (msg) => warnings.push(msg),
      });

      expect(res.status, `allowUnconfined without kernel custody MUST refuse pre-exec: got=${JSON.stringify(res)}`).toBe(
        "isolation_unavailable",
      );
      expect(existsSync(join(dataDir, "cli", "active-precheck", `${runId}.json`))).toBe(false);

      // Defense-in-depth: pre-existing legacy `scope-flock` record on disk STILL fails closed promptly
      // without busy-spinning for the entire maxWaitMs budget!
      const legacyScopeDir = join(tmp, "data-legacy-scope-flock");
      const legacyScopeRunId = `pre_r11_04_legacy_sf_${Date.now()}`;
      const prepLegacySf = prepareBoundSnapshot(legacyScopeDir, legacyScopeRunId);
      const legacyActiveDir = join(legacyScopeDir, "cli", "active-precheck");
      mkdirSync(legacyActiveDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(legacyActiveDir, `${legacyScopeRunId}.scope`), "", { mode: 0o600 });
      writeFileSync(
        join(legacyActiveDir, `${legacyScopeRunId}.json`),
        JSON.stringify({
          run_id: legacyScopeRunId,
          pgid: 999997,
          launcher_pid: 999997,
          launcher_start_time: "100.1",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${legacyScopeRunId}`,
          snapshot_parent: prepLegacySf.snapParent,
          confinement_kind: "scope-flock",
          custody_tag: null,
        }),
        { mode: 0o600 },
      );
      const recT0 = Date.now();
      const recNoCust = await reconcilePendingPrecheckCleanups(legacyScopeDir, { maxWaitMs: 3_000, pollMs: 25 });
      const recElapsed = Date.now() - recT0;
      expect(recNoCust.ok).toBe(false);
      expect(recNoCust.blocked.some((b) => /scope_flock_no_kernel_custody/.test(b.reason))).toBe(true);
      expect(
        recElapsed,
        `scope-flock recovery must short-circuit after visible reap instead of spinning for full maxWaitMs (elapsed=${recElapsed}ms)`,
      ).toBeLessThan(1_500);

      // End-to-end runLocalCi WITHOUT kernel custody -> refuses pre-exec, exits 4, submits 0 Goals!
      let submittedNoCust = 0;
      let errNoCust = "";
      const codeNoCust = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: join(tmp, "data-cli-nocust"),
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: runnerNoCustody,
        submitGoal: async () => {
          submittedNoCust += 1;
          return { created: true, goalId: "g_01JD0000000000000000R1104N" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errNoCust += s;
        },
      });
      expect(codeNoCust, `stderr=${errNoCust}`).toBe(4);
      expect(submittedNoCust).toBe(0);
      expect(warnings).toEqual([]);

      // End-to-end runLocalCi WITH kernel custody (`linux-subreaper` + OS-isolated custodyStateDir) -> warns, confirms reap, submits 1 Goal (exit 0)!
      const custodyDir1 = join(tmp, "custody-trust-1");
      mkdirSync(custodyDir1, { recursive: true, mode: 0o700 });
      const subBin = writeSyntheticSubreaperBin(tmp, "confirm", custodyDir1);
      const runnerWithCustody = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
        linuxSubreaperCommand: subBin,
        custodyStateDir: custodyDir1,
        ...subreaperCustodyIsolationHostConfig(),
      } as Record<string, unknown>).port;
      let submitted = 0;
      let errOut = "";
      const code = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: join(tmp, "data-cli"),
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: runnerWithCustody,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_01JD0000000000000000R1104A" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOut += s;
        },
      });
      expect(code, `stderr=${errOut}`).toBe(0);
      expect(submitted).toBe(1);
      expect(errOut).toContain("warning: running trusted fixture tests without host isolation");
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 45_000);

  it("A1 C3 / A2 #3: LINUX_SUBREAPER_PY isolates subreaper PGID from worker PGID, tracks /proc read errors explicitly, and emits REAP_CONFIRMED only after ECHILD + empty /proc", async () => {
    const subreaperPy = (intake as Record<string, unknown>)["LINUX_SUBREAPER_PY"] as string | undefined;
    expect(typeof subreaperPy, "LINUX_SUBREAPER_PY must be exported").toBe("string");
    expect(subreaperPy!).toContain("os.setpgid(0, 0)");
    expect(subreaperPy!).toContain("preexec_fn=os.setpgrp");
    expect(subreaperPy!).toContain("WORKER_PGID:");
    expect(subreaperPy!).toContain("REAP_CONFIRMED");
    expect(subreaperPy!).toContain("REAP_UNCONFIRMED:");
    expect(subreaperPy!).toContain("ChildProcessError");

    // Exercise the REAL production LINUX_SUBREAPER_PY in real Python with a mock procfs directory
    // and prctl stub on macOS (or real prctl on Linux) to verify:
    // (a) normal exit emits WORKER_PGID (different from subreaper PGID) + REAP_CONFIRMED,
    // (b) SIGTERM kills worker PGID without killing subreaper and emits REAP_CONFIRMED,
    // (c) /proc status EACCES read error emits REAP_UNCONFIRMED:proc_status_failed (NEVER REAP_CONFIRMED!).
    const pyBin = existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3";
    if (!existsSync(pyBin)) return;

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-04-subreaper-py-"));
    try {
      const procDir = join(tmp, "mock-proc");
      mkdirSync(procDir, { recursive: true, mode: 0o700 });

      const runSubreaperHarness = (opts: {
        readonly procRoot: string;
        readonly childCmd: readonly string[];
        readonly sendTermOnWorkerReady?: boolean;
        readonly reapTimeoutS?: string;
      }): Promise<{ readonly status: number | null; readonly fd6: string; readonly stderr: string }> =>
        new Promise((resolveFn) => {
          // Wrap production LINUX_SUBREAPER_PY cleanly: override libc.prctl -> 0 (for macOS host) and PROC_ROOT -> opts.procRoot
          const patchedPy = subreaperPy!
            .replace("libc = ctypes.CDLL('libc.so.6', use_errno=True)", "class _L:\n    def prctl(self,*a): return 0\nlibc = _L()")
            .replace(
              "PROC_ROOT = os.environ.get('CIMEDIC_PROC_ROOT', '/proc')",
              `PROC_ROOT = ${JSON.stringify(opts.procRoot)}`,
            )
            .replace("REAP_TIMEOUT_S = 2.5", `REAP_TIMEOUT_S = ${opts.reapTimeoutS ?? "0.4"}`);
          // R33-02: FD 7 is the durable receipt file in production, so it must be a
          // regular fsync-able descriptor (a pipe returns EINVAL on fsync).
          const receiptFd = openSync(join(tmp, `receipt-${Date.now()}-${Math.random()}`), "w", 0o600);
          const child = spawn(pyBin, ["-I", "-S", "-c", patchedPy, ...opts.childCmd], {
            cwd: "/",
            env: MINIMAL_SCANNER_ENV,
            detached: true,
            stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe", receiptFd],
          });
          closeSync(receiptFd);
          let fd6 = "";
          let stderr = "";
          let termSent = false;
          const s6 = child.stdio[6];
          s6?.on("data", (c: Buffer) => {
            fd6 += c.toString("utf8");
            if (opts.sendTermOnWorkerReady && !termSent && /WORKER_PGID:\d+/.test(fd6)) {
              termSent = true;
              try {
                if (child.pid) process.kill(child.pid, "SIGTERM");
              } catch {
                // ignore
              }
            }
          });
          child.stderr?.on("data", (c: Buffer) => {
            stderr += c.toString("utf8");
          });
          child.once("close", (code) => {
            resolveFn({ status: code, fd6, stderr });
          });
        });

      // (a) Normal exit with empty /proc -> WORKER_PGID != subreaper PGID + REAP_CONFIRMED
      const resNorm = await runSubreaperHarness({
        procRoot: procDir,
        childCmd: [pyBin, "-I", "-S", "-c", "import os, sys; sys.exit(0)"],
      });
      expect(resNorm.status, `stderr=${resNorm.stderr}`).toBe(0);
      expect(resNorm.fd6).toMatch(/WORKER_PGID:\d+/);
      expect(resNorm.fd6).toContain("REAP_CONFIRMED\n");
      expect(resNorm.fd6).not.toContain("REAP_UNCONFIRMED");

      // (b) SIGTERM during hung worker -> kills worker in separate PGID, reaps to ECHILD, emits REAP_CONFIRMED!
      const resTerm = await runSubreaperHarness({
        procRoot: procDir,
        childCmd: [pyBin, "-I", "-S", "-c", "import time; time.sleep(20)"],
        sendTermOnWorkerReady: true,
      });
      expect(resTerm.status, `stderr=${resTerm.stderr}`).not.toBe(0);
      expect(resTerm.fd6).toMatch(/WORKER_PGID:\d+/);
      expect(resTerm.fd6).toContain("REAP_CONFIRMED\n");

      // (c) /proc/<pid>/status read error (chmod 0o000 -> EACCES) -> NEVER emits REAP_CONFIRMED, emits REAP_UNCONFIRMED!
      const badProcEntry = join(procDir, "99999");
      mkdirSync(badProcEntry, { recursive: true, mode: 0o700 });
      const badStatusFile = join(badProcEntry, "status");
      writeFileSync(badStatusFile, "PPid:\t1\n", { mode: 0o600 });
      chmodSync(badStatusFile, 0o000);
      try {
        const resProcErr = await runSubreaperHarness({
          procRoot: procDir,
          childCmd: [pyBin, "-I", "-S", "-c", "import sys; sys.exit(0)"],
          reapTimeoutS: "0.25",
        });
        expect(resProcErr.fd6, `stderr=${resProcErr.stderr}`).toContain("REAP_UNCONFIRMED:proc_status_failed");
        expect(resProcErr.fd6).not.toContain("REAP_CONFIRMED\n");
      } finally {
        chmodSync(badStatusFile, 0o600);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A1 C3 / A2 #3: host CommandRunner requires verified linux-subreaper reap proof across normal exit, timeout, cancel, /proc error, subreaper crash, and startup recovery", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-04-runner-subreaper-"));
    try {
      const custodyDir2 = join(tmp, "custody-trust-2");
      mkdirSync(custodyDir2, { recursive: true, mode: 0o700 });
      const binConfirm = writeSyntheticSubreaperBin(tmp, "confirm", custodyDir2);
      const binProcErr = writeSyntheticSubreaperBin(tmp, "proc_error", custodyDir2);
      const binCrash = writeSyntheticSubreaperBin(tmp, "crash", custodyDir2);
      const makeSubreaperRunner = (subreaperBin: string, timeoutMs: number, maxWaitMs = 3_000) =>
        CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs,
          confinementProbe: () => ({ available: false, selfTestPassed: false }),
          custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
          linuxSubreaperCommand: subreaperBin,
          custodyStateDir: custodyDir2,
          ...subreaperCustodyIsolationHostConfig(),
          processGroupOps: {
            signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
            signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
            maxWaitMs,
            pollMs: 25,
          },
        } as Record<string, unknown>).port;

      // 1. Confirmed reap on normal exit, timeout, AND cancel -> succeeds cleanly and retires active record!
      for (const mode of ["normal", "timeout", "cancel"] as const) {
        const dataDir = join(tmp, `data-ok-${mode}`);
        const runId = `pre_r11_04_ok_${mode}_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const argv =
          mode === "normal"
            ? [process.execPath, "-e", 'console.log("not ok 1\\n# fail 1"); process.exit(1);']
            : [process.execPath, "-e", "setTimeout(() => process.exit(0), 20000);"];
        const ac = new AbortController();
        const runP = makeSubreaperRunner(binConfirm, mode === "timeout" ? 2_500 : 10_000).run({
          snapshotDir: prep.boundCopy,
          snapshotParent: prep.snapParent,
          precheckRunId: runId,
          argv,
          expectedArgvSha256: requestHash(argv),
          expectedBaseTree: prep.scEntry.base_tree,
          scenarioId: "off-by-one",
          lockEntry: prep.shopEntry,
          timeoutMs: mode === "timeout" ? 2_500 : 10_000,
          dataDir,
          signal: ac.signal,
          env: { PATH: "/usr/bin:/bin", LANG: "C" },
          allowUnconfined: true,
          onExecStarted: () => {
            if (mode === "cancel") {
              setTimeout(() => ac.abort(), 120);
            }
          },
        });
        const res = await runP;
        expect(res.status, `mode=${mode} got=${JSON.stringify(res)}`).toBe(
          mode === "normal" ? "exited" : mode === "timeout" ? "timed_out" : "interrupted",
        );
        expect(existsSync(join(dataDir, "cli", "active-precheck", `${runId}.json`))).toBe(false);
      }

      // 2. /proc read error (`REAP_UNCONFIRMED:proc_status_failed:...`) -> MUST fail closed (`cleanup_unconfirmed`),
      //    retaining recovery record + snapshot!
      {
        const dataDir = join(tmp, "data-proc-err");
        const runId = `pre_r11_04_procerr_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const argv = [process.execPath, "-e", 'console.log("not ok 1\\n# fail 1"); process.exit(1);'];
        const res = await makeSubreaperRunner(binProcErr, 10_000, 200).run({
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
          allowUnconfined: true,
        });
        expect(res.status, `proc_error MUST fail closed: got=${JSON.stringify(res)}`).toBe("cleanup_unconfirmed");
        if (res.status === "cleanup_unconfirmed") {
          expect(res.reason).toMatch(/proc_status_failed|subreaper/i);
        }
        expect(existsSync(prep.snapParent), "snapshot MUST be retained on subreaper /proc error").toBe(true);
        expect(existsSync(join(dataDir, "cli", "active-precheck", `${runId}.json`))).toBe(true);
      }

      // 3. Subreaper crash (dies without REAP_CONFIRMED) -> MUST fail closed (`cleanup_unconfirmed`),
      //    retaining recovery record + snapshot, AND startup recovery on that record also fails closed!
      {
        const dataDir = join(tmp, "data-crash");
        const runId = `pre_r11_04_crash_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const argv = [process.execPath, "-e", 'console.log("not ok 1\\n# fail 1"); process.exit(1);'];
        const res = await makeSubreaperRunner(binCrash, 10_000, 200).run({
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
          allowUnconfined: true,
        });
        expect(res.status, `subreaper crash MUST fail closed: got=${JSON.stringify(res)}`).toBe("cleanup_unconfirmed");
        if (res.status === "cleanup_unconfirmed") {
          expect(res.reason).toMatch(/subreaper/i);
        }
        expect(existsSync(prep.snapParent), "snapshot MUST be retained on subreaper crash").toBe(true);
        expect(existsSync(join(dataDir, "cli", "active-precheck", `${runId}.json`))).toBe(true);

        // Startup recovery on retained linux-subreaper record without live reap proof MUST ALSO fail closed!
        const rec = await reconcilePendingPrecheckCleanups(dataDir, { maxWaitMs: 200, pollMs: 25 });
        expect(rec.ok, `startup recovery MUST fail closed on crashed linux-subreaper: ${JSON.stringify(rec)}`).toBe(
          false,
        );
        expect(rec.blocked.some((b) => /subreaper/i.test(b.reason))).toBe(true);
        expect(existsSync(prep.snapParent)).toBe(true);
        expect(readdirSync(join(dataDir, "cli", "active-precheck")).some((f) => f === `${runId}.json`)).toBe(true);
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 45_000);
});
