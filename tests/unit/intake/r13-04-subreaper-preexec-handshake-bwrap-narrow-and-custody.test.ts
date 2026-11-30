// R13-04 Canon TDD regression tests (Auditor 1 #2, #3, #4; Auditor 2 #3, #4, #5: C7-INT-02 steps 4-6, C7-INT-02b, INV-INT-3):
// 1. (A1 #3 / A2 #3): Pre-exec durable Linux subreaper handshake & no-SIGKILL cancellation:
//    - `LINUX_SUBREAPER_PY` emits `SUBREAPER_READY` and waits on FD 8 gate BEFORE spawning `exec-helper.mjs`.
//    - `launcher.mjs` & TS supervisor durably persist + `fsync` (file AND `active` dir) BOTH
//      `(subreaper_pid, subreaper_start_time)` AND `(worker_pgid, worker_start_time)` BEFORE permitting
//      target `execve`!
//    - Write/fsync failure while persisting subreaper identity fails closed (`spawn_failed`) with ZERO
//      target execution (marker file NOT created) and 0 stray processes.
//    - Cancellation/timeout when subreaper has NOT yet written `<runId>.reaped` does NOT `SIGKILL`
//      `subreaperPid`, retains `activeRecordPath` with live subreaper identity, returns `cleanup_unconfirmed`,
//      and subsequent `reconcilePendingPrecheckCleanups` recovers cleanly once subreaper finishes reaping.
// 2. (A1 #4 / A2 #5): Narrowed Linux `bwrap` mounts:
//    - NEVER mounts `helperRepoRoot` checkout, `cwd`, `dataDir`, whole `/etc`, or whole `/opt`.
//    - Binds ONLY the specific read-only helper script file (`--ro-bind helperPath helperPath`) + minimal
//      runtime deps; private checkout files (`.env`, `.git`, `data/`, checkout sockets) are completely hidden.
//    - For custom `nodeBin` outside system dirs, binds only the `nodeBin` file + minimal sibling `lib`
//      and masks any Unix domain socket (`S_ISSOCK`) discovered inside bound toolchain dirs with `--ro-bind /dev/null`.
// 3. (A1 #2 / A2 #4): Separate opt-in write-isolation waiver (`C7-INT-02b`) from kernel process custody:
//    - `allowUnconfined=true` WITH kernel custody (`linux-subreaper`) warns and succeeds cleanly (`exit 0`, 1 Goal).
//    - `allowUnconfined=true` WITHOUT kernel custody (`scope-flock`) warns, fails closed (`cleanup_unconfirmed`,
//      active recovery record retained, `runLocalCi` exits `4` with `0` Goals), and startup recovery also fails closed.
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
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as intake from "../../../src/intake/index.js";
import {
  buildLinuxBwrapArgs,
  CommandRunnerFactory,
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

function writeHandshakeSubreaperBin(
  dir: string,
  opts: { readonly name: string; readonly reapDelayS?: number; readonly survivedMarker?: string; readonly denyCustodyDir?: string },
): string {
  const pyBin = existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3";
  const scriptPath = join(dir, `${opts.name}.py`);
  const childCmdLine = buildPythonWrappedChildCmdSnippet(opts.denyCustodyDir);
  writeFileSync(
    scriptPath,
    [
      `#!${pyBin}`,
      "import os, select, signal, subprocess, sys, time",
      "try: os.setpgid(0, 0)",
      "except OSError: pass",
      `REAP_DELAY_S = ${opts.reapDelayS ?? 0}`,
      `SURVIVED_MARKER = ${JSON.stringify(opts.survivedMarker ?? "")}`,
      "child = None",
      "stop_requested = False",
      "stop_signum = 0",
      "reap_token = ''",
      "def finish_reap(rc):",
      "    try:",
      "        signal.signal(signal.SIGTERM, signal.SIG_IGN)",
      "        signal.signal(signal.SIGINT, signal.SIG_IGN)",
      "    except Exception: pass",
      "    if child is not None:",
      "        try: os.killpg(child.pid, signal.SIGKILL)",
      "        except OSError: pass",
      "        try: child.wait(timeout=2.0)",
      "        except Exception: pass",
      "    if REAP_DELAY_S > 0:",
      "        time.sleep(REAP_DELAY_S)",
      "    if SURVIVED_MARKER:",
      "        open(SURVIVED_MARKER, 'w').write('subreaper_finished_reap\\n')",
      "    msg = f'REAP_CONFIRMED:{reap_token}\\n' if reap_token else 'REAP_CONFIRMED\\n'",
      "    try:",
      "        os.write(7, msg.encode('utf-8'))",
      "        os.fsync(7)",
      "    except OSError: pass",
      "    try: os.write(6, msg.encode('utf-8'))",
      "    except OSError: pass",
      "    sys.exit(rc)",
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
      "os.write(6, b'WORKER_EXEC_CONFIRMED\\n')",
      "while not stop_requested:",
      "    rc = child.poll()",
      "    if rc is not None:",
      "        finish_reap(rc if rc >= 0 else 128 + (-rc))",
      "    time.sleep(0.02)",
      "finish_reap(128 + (stop_signum if stop_signum > 0 else signal.SIGTERM))",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("R13-04 pre-exec Linux subreaper handshake, narrowed bwrap mounts, and C7-INT-02b kernel custody separation", () => {
  it("A1 #3 / A2 #3: persists & fsyncs subreaper + worker identity BEFORE target execve, fails closed with 0 target execs on persist error, and never SIGKILLs live subreaper on cancel before <runId>.reaped", async () => {
    const subreaperPy = (intake as Record<string, unknown>)["LINUX_SUBREAPER_PY"] as string | undefined;
    expect(typeof subreaperPy).toBe("string");
    expect(subreaperPy!, "LINUX_SUBREAPER_PY MUST emit SUBREAPER_READY before spawning worker").toContain(
      "SUBREAPER_READY:",
    );

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r13-04-subreaper-handshake-"));
    try {
      // Part A: Target's VERY FIRST instruction reads `activeRecordPath` -> MUST ALREADY contain
      // `subreaper_pid`, `subreaper_start_time`, `worker_pgid`, and `worker_start_time`!
      const dataDirA = join(tmp, "data-preexec-proof");
      const runIdA = `pre_r13_04_preexec_${Date.now()}`;
      const prepA = prepareBoundSnapshot(dataDirA, runIdA);
      const activeRecPathA = join(dataDirA, "cli", "active-precheck", `${runIdA}.json`);
      const observedOutA = join(tmp, "observed-at-exec.json");
      const custodyDirA = join(tmp, "custody-trust-a");
      mkdirSync(custodyDirA, { recursive: true, mode: 0o700 });
      const subBinA = writeHandshakeSubreaperBin(tmp, { name: "sub-preexec", denyCustodyDir: custodyDirA });
      const activeDirSyncsA: string[] = [];

      const argvA = [
        process.execPath,
        "-e",
        [
          'const fs = require("node:fs");',
          `const raw = fs.readFileSync(${JSON.stringify(activeRecPathA)}, "utf8");`,
          `fs.writeFileSync(${JSON.stringify(observedOutA)}, raw);`,
          'console.log("not ok 1\\n# fail 1"); process.exit(1);',
        ].join(" "),
      ];

      const runnerA = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
        linuxSubreaperCommand: subBinA,
        custodyStateDir: custodyDirA,
        ...subreaperCustodyIsolationHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          fsyncDir: (dirPath: string) => {
            activeDirSyncsA.push(basename(dirPath));
          },
          maxWaitMs: 3_000,
          pollMs: 25,
        },
      } as Record<string, unknown>).port;

      const resA = await runnerA.run({
        snapshotDir: prepA.boundCopy,
        snapshotParent: prepA.snapParent,
        precheckRunId: runIdA,
        argv: argvA,
        expectedArgvSha256: requestHash(argvA),
        expectedBaseTree: prepA.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prepA.shopEntry,
        timeoutMs: 10_000,
        dataDir: dataDirA,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });

      expect(resA.status, `resA=${JSON.stringify(resA)}`).toBe("exited");
      expect(existsSync(observedOutA), "target command must have recorded active record on start").toBe(true);
      const seenAtExec = JSON.parse(readFileSync(observedOutA, "utf8")) as Record<string, unknown>;
      expect(typeof seenAtExec["subreaper_pid"], "subreaper_pid MUST be persisted BEFORE target execve").toBe(
        "number",
      );
      expect(
        typeof seenAtExec["subreaper_start_time"],
        "subreaper_start_time MUST be persisted BEFORE target execve",
      ).toBe("string");
      expect(typeof seenAtExec["worker_pgid"], "worker_pgid MUST be persisted BEFORE target execve").toBe("number");
      expect(
        typeof seenAtExec["worker_start_time"],
        "worker_start_time MUST be persisted BEFORE target execve",
      ).toBe("string");
      expect(
        activeDirSyncsA.filter((d) => d === "active-precheck").length,
        "active-precheck directory MUST be fsynced when persisting subreaper/worker identity",
      ).toBeGreaterThanOrEqual(2);

      // Part B: Failing `fsyncDir` during `SUBREAPER_READY` persistence MUST fail closed (`spawn_failed`)
      // with ZERO target execution (target marker file NEVER created)!
      const dataDirB = join(tmp, "data-persist-fail");
      const runIdB = `pre_r13_04_pfail_${Date.now()}`;
      const prepB = prepareBoundSnapshot(dataDirB, runIdB);
      const forbiddenMarkerB = join(tmp, "must-not-exec.txt");
      let activeDirSyncCountB = 0;

      const argvB = [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(forbiddenMarkerB)}, "EXECUTED"); process.exit(1);`,
      ];

      const custodyDirB = join(tmp, "custody-trust-b");
      mkdirSync(custodyDirB, { recursive: true, mode: 0o700 });
      const subBinB = writeHandshakeSubreaperBin(tmp, { name: "sub-preexec-b", denyCustodyDir: custodyDirB });
      const runnerB = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
        linuxSubreaperCommand: subBinB,
        custodyStateDir: custodyDirB,
        ...subreaperCustodyIsolationHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          fsyncDir: (dirPath: string) => {
            if (basename(dirPath) === "active-precheck") {
              activeDirSyncCountB += 1;
              // Sync #1 is initial activeRecordPath write; sync #2 is subreaper identity persistence!
              if (activeDirSyncCountB >= 2) {
                const err = new Error("ENOSPC_SUBREAPER_META_FSYNC") as Error & { code: string };
                err.code = "ENOSPC";
                throw err;
              }
            }
          },
          maxWaitMs: 3_000,
          pollMs: 25,
        },
      } as Record<string, unknown>).port;

      const resB = await runnerB.run({
        snapshotDir: prepB.boundCopy,
        snapshotParent: prepB.snapParent,
        precheckRunId: runIdB,
        argv: argvB,
        expectedArgvSha256: requestHash(argvB),
        expectedBaseTree: prepB.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prepB.shopEntry,
        timeoutMs: 10_000,
        dataDir: dataDirB,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });

      expect(resB.status, `subreaper identity persist error MUST fail closed (spawn_failed): ${JSON.stringify(resB)}`).toBe(
        "spawn_failed",
      );
      expect(
        existsSync(forbiddenMarkerB),
        "target MUST NEVER execute when persisting subreaper identity fails!",
      ).toBe(false);

      // Part C: Cancellation while subreaper is still reaping (reapDelayS=0.65s > maxWaitMs=220ms):
      // Supervisor MUST NOT SIGKILL the live subreaper! It returns `cleanup_unconfirmed`, retains
      // `activeRecordPath` with live subreaper identity, subreaper finishes reaping + writes `<runId>.reaped`,
      // and subsequent `reconcilePendingPrecheckCleanups` recovers cleanly (`ok: true`) from the REAL record!
      const dataDirC = join(tmp, "data-cancel-no-sigkill");
      const runIdC = `pre_r13_04_cancel_${Date.now()}`;
      const prepC = prepareBoundSnapshot(dataDirC, runIdC);
      const survivedMarkerC = join(tmp, "subreaper-survived-reap.txt");
      const custodyDirC = join(tmp, "custody-trust-c");
      mkdirSync(custodyDirC, { recursive: true, mode: 0o700 });
      const subBinSlowReap = writeHandshakeSubreaperBin(tmp, {
        name: "sub-slow-reap",
        reapDelayS: 0.65,
        survivedMarker: survivedMarkerC,
        denyCustodyDir: custodyDirC,
      });
      const argvC = [process.execPath, "-e", "setTimeout(() => process.exit(0), 25000);"];
      const acC = new AbortController();

      const runnerC = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
        linuxSubreaperCommand: subBinSlowReap,
        custodyStateDir: custodyDirC,
        ...subreaperCustodyIsolationHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          maxWaitMs: 220,
          pollMs: 25,
        },
      } as Record<string, unknown>).port;

      const resC = await runnerC.run({
        snapshotDir: prepC.boundCopy,
        snapshotParent: prepC.snapParent,
        precheckRunId: runIdC,
        argv: argvC,
        expectedArgvSha256: requestHash(argvC),
        expectedBaseTree: prepC.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prepC.shopEntry,
        timeoutMs: 10_000,
        dataDir: dataDirC,
        signal: acC.signal,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
        onExecStarted: () => {
          rmSync(survivedMarkerC, { force: true });
          setTimeout(() => acC.abort(), 80);
        },
      });

      expect(resC.status, `cancel before <runId>.reaped MUST return cleanup_unconfirmed: ${JSON.stringify(resC)}`).toBe(
        "cleanup_unconfirmed",
      );
      const retainedRecPathC = join(dataDirC, "cli", "active-precheck", `${runIdC}.json`);
      expect(existsSync(retainedRecPathC), "active-precheck record MUST be retained until <runId>.reaped is confirmed").toBe(
        true,
      );
      const retainedC = JSON.parse(readFileSync(retainedRecPathC, "utf8")) as Record<string, unknown>;
      expect(typeof retainedC["subreaper_pid"]).toBe("number");
      expect(typeof retainedC["subreaper_start_time"]).toBe("string");

      // Wait briefly for the un-SIGKILLed subreaper to finish reaping and write durable <runId>.reaped,
      // then run real startup recovery on dataDirC with matching custodyStateDir!
      const recC = await reconcilePendingPrecheckCleanups(dataDirC, {
        maxWaitMs: 3_000,
        pollMs: 30,
        custodyStateDir: custodyDirC,
      } as Record<string, unknown>);
      expect(
        existsSync(survivedMarkerC),
        "live subreaper MUST NOT have been SIGKILLed during cancel before finishing reap!",
      ).toBe(true);
      expect(recC.ok, `startup recovery on REAL retained subreaper record MUST succeed: ${JSON.stringify(recC)}`).toBe(
        true,
      );
      expect(existsSync(retainedRecPathC)).toBe(false);
      expect(existsSync(prepC.snapParent)).toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 90_000);

  it("A1 #4 / A2 #5: buildLinuxBwrapArgs NEVER mounts helperRepoRoot, dataDir, cwd, whole /etc, or whole /opt, binds only helper file + minimal deps, and masks Unix sockets inside bound toolchain dirs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r13-04-bwrap-narrow-"));
    const fakeRepo = join(tmp, "repo-checkout");
    const fakeHelperDir = join(fakeRepo, "src", "intake", "adapters", "local-ci");
    const fakeHelper = join(fakeHelperDir, "exec-helper.mjs");
    const fakeDataDir = join(tmp, "repo-checkout", "data");
    const scratchDir = join(tmp, "scratch");
    const snapshotDir = join(tmp, "snapshot");
    const runtimeStageDir = join(tmp, "ro-stage");
    const fakeNodePrefix = join(tmp, "custom-node-prefix");
    const fakeNodeBinDir = join(fakeNodePrefix, "bin");
    const fakeNodeLibDir = join(fakeNodePrefix, "lib");
    const fakeNodeBin = join(fakeNodeBinDir, "node");

    mkdirSync(fakeHelperDir, { recursive: true, mode: 0o700 });
    mkdirSync(fakeDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(fakeRepo, ".git"), { recursive: true, mode: 0o700 });
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    mkdirSync(snapshotDir, { recursive: true, mode: 0o500 });
    mkdirSync(runtimeStageDir, { recursive: true, mode: 0o700 });
    mkdirSync(fakeNodeBinDir, { recursive: true, mode: 0o700 });
    mkdirSync(fakeNodeLibDir, { recursive: true, mode: 0o700 });

    writeFileSync(fakeHelper, "// helper\n", { mode: 0o600 });
    writeFileSync(join(fakeRepo, ".env"), "SECRET_KEY=topsecret\n", { mode: 0o600 });
    writeFileSync(join(fakeRepo, ".git", "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 });
    writeFileSync(join(fakeDataDir, "private.db"), "private-data\n", { mode: 0o600 });
    writeFileSync(fakeNodeBin, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(fakeNodeLibDir, "libnode.so"), "elf\n", { mode: 0o644 });

    // Create real Unix domain sockets inside BOTH the checkout AND the custom toolchain lib dir (if OS permits).
    const libSockPath = join(fakeNodeLibDir, "rogue.sock");
    const checkoutSockPath = join(fakeRepo, "host.sock");
    const sockServers: Array<ReturnType<typeof createServer>> = [];
    let libSockCreated = false;

    for (const [sockPath, isLib] of [
      [libSockPath, true],
      [checkoutSockPath, false],
    ] as const) {
      const srv = createServer();
      try {
        await new Promise<void>((resFn, rejFn) => {
          srv.once("error", rejFn);
          srv.listen(sockPath, () => resFn());
        });
        sockServers.push(srv);
        if (isLib) libSockCreated = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EACCES" && code !== "EINVAL") {
          throw err;
        }
      }
    }

    try {
      const args = buildLinuxBwrapArgs({
        scratchDir,
        snapshotDir,
        runtimeStageDir,
        nodeExecPath: fakeNodeBin,
        execHelperPath: fakeHelper,
        forbiddenRoots: [fakeRepo, fakeDataDir],
        mode: "confined",
      } as Parameters<typeof buildLinuxBwrapArgs>[0] & { forbiddenRoots?: readonly string[] });

      const binds: Array<{ flag: string; src: string; dst: string }> = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--bind" || args[i] === "--ro-bind" || args[i] === "--ro-bind-try") {
          binds.push({ flag: args[i]!, src: args[i + 1]!, dst: args[i + 2]! });
          i += 2;
        }
      }

      // 1. NEVER mount helperRepoRoot, fakeDataDir, fakeNodePrefix root, whole /etc, or whole /opt!
      for (const forbidden of [fakeRepo, fakeDataDir, fakeNodePrefix, "/etc", "/opt", "/"]) {
        expect(
          binds.some((b) => b.src === forbidden),
          `bwrap MUST NOT mount forbidden directory: ${forbidden} (binds=${JSON.stringify(binds)})`,
        ).toBe(false);
      }

      // 2. Private checkout paths (.env, .git/HEAD, data/private.db, checkout.sock) MUST NOT be covered by ANY bind!
      for (const secretPath of [
        join(fakeRepo, ".env"),
        join(fakeRepo, ".git", "HEAD"),
        join(fakeDataDir, "private.db"),
        checkoutSockPath,
      ]) {
        const covering = binds.filter(
          (b) => b.src !== "/dev/null" && (secretPath === b.src || secretPath.startsWith(`${b.src}/`)),
        );
        expect(covering, `private checkout path ${secretPath} MUST NOT be exposed inside bwrap`).toEqual([]);
      }

      // 3. Specific helper file & nodeBin file ARE bound read-only at their destinations from pinned staged sources
      //    inside runtimeStageDir (R17-02 / A1 #4: NEVER live-mount mutable non-root host files directly!).
      const canonicalStage = realpathSync(runtimeStageDir);
      const canonicalFakeHelper = realpathSync(fakeHelper);
      const canonicalFakeNode = realpathSync(fakeNodeBin);
      expect(
        binds.some(
          (b) =>
            b.flag === "--ro-bind" &&
            b.dst === canonicalFakeHelper &&
            b.src.startsWith(`${canonicalStage}/`),
        ),
        `non-root helper file must bind from pinned runtimeStageDir source; binds=${JSON.stringify(binds)}`,
      ).toBe(true);
      expect(
        binds.some(
          (b) =>
            b.flag === "--ro-bind" &&
            b.dst === canonicalFakeNode &&
            b.src.startsWith(`${canonicalStage}/`),
        ),
        `non-root node binary must bind from pinned runtimeStageDir source; binds=${JSON.stringify(binds)}`,
      ).toBe(true);

      // 4. Non-root custom node lib dir MUST be staged into a 0-socket read-only snapshot (never live-mounted),
      //    so any Unix socket inside custom node lib dir is completely absent from the mounted staging dir!
      if (libSockCreated) {
        const libMount = binds.find(
          (b) => b.flag === "--ro-bind" && (b.dst === fakeNodeLibDir || b.dst === resolve(fakeNodeLibDir)),
        );
        const maskedExplicitly = binds.some((b) => b.flag === "--ro-bind" && b.src === "/dev/null" && b.dst === libSockPath);
        const excludedByStaging = libMount !== undefined && libMount.src !== fakeNodeLibDir && !existsSync(join(libMount.src, "rogue.sock"));
        expect(
          maskedExplicitly || excludedByStaging,
          `Unix socket ${libSockPath} inside bound lib dir MUST be excluded by staging or masked via /dev/null`,
        ).toBe(true);
      }

      // 4b. Unpinnable / missing Linux paths (`/home/dev/cimedic-repo/...`) MUST fail closed (R17-02 / A1 #4)!
      const linuxRepo = "/home/dev/cimedic-repo";
      const linuxHelper = `${linuxRepo}/src/intake/adapters/local-ci/exec-helper.mjs`;
      const linuxNode = "/home/dev/.nvm/versions/node/v26.13.1/bin/node";
      expect(() =>
        buildLinuxBwrapArgs({
          scratchDir: "/tmp/cimedic-scratch-test",
          snapshotDir: "/tmp/cimedic-snap-test",
          runtimeStageDir,
          nodeExecPath: linuxNode,
          execHelperPath: linuxHelper,
          forbiddenRoots: [linuxRepo, "/home/dev/cimedic-data"],
          mode: "confined",
        } as Parameters<typeof buildLinuxBwrapArgs>[0] & { forbiddenRoots?: readonly string[] }),
      ).toThrow(/unsafe_unpinned_mount_file/i);

      // 5. launcher.mjs fallback & server.ts readyz probe also MUST NOT mount repoRoot or whole /etc or /opt!
      const launcherSrc = readFileSync(join(REPO_ROOT, "src/intake/adapters/local-ci/launcher.mjs"), "utf8");
      const serverSrc = readFileSync(join(REPO_ROOT, "src/control/adapters/http/server.ts"), "utf8");
      expect(launcherSrc).not.toMatch(/out\.push\(["']--ro-bind-try["']\s*,\s*repoRoot/);
      expect(launcherSrc).not.toMatch(/["']\/etc["']\s*,\s*["']\/opt["']/);
      expect(serverSrc).not.toMatch(/["']\/etc["']\s*,\s*["']\/opt["']/);
    } finally {
      for (const srv of sockServers) {
        await new Promise<void>((r) => srv.close(() => r()));
      }
      chmodSync(snapshotDir, 0o700);
      removeReadOnlyTree(tmp);
    }
  });

  it("A1 #2 / A2 #4: CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED=true succeeds with warning when kernel custody confirms reap, and fails closed (exit 4, 0 Goals, retained record) when scope-flock has zero kernel custody", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r13-04-custody-separation-"));
    try {
      // (a) With kernel custody (`linux-subreaper` + OS-isolated custodyStateDir): warns, runs, confirms reap, submits Goal (exit 0)!
      const custodyDirOk = join(tmp, "custody-trust-ok");
      mkdirSync(custodyDirOk, { recursive: true, mode: 0o700 });
      const subBin = writeHandshakeSubreaperBin(tmp, { name: "sub-custody-ok", denyCustodyDir: custodyDirOk });
      const runnerKernelCustody = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
        linuxSubreaperCommand: subBin,
        custodyStateDir: custodyDirOk,
        ...subreaperCustodyIsolationHostConfig(),
      } as Record<string, unknown>).port;

      let submittedOk = 0;
      let errOk = "";
      const codeOk = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: join(tmp, "data-kernel-ok"),
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: runnerKernelCustody,
        submitGoal: async () => {
          submittedOk += 1;
          return { created: true, goalId: "g_01JD0000000000000000R1304A" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOk += s;
        },
      });
      expect(codeOk, `stderr=${errOk}`).toBe(0);
      expect(submittedOk).toBe(1);
      expect(errOk).toContain("warning: running trusted fixture tests without host isolation");

      // (b) Without kernel custody (`scope-flock` fallback): warns, fails closed (exit 4, 0 Goals, record retained)!
      const dataNoKernel = join(tmp, "data-no-kernel");
      const runnerScopeFlock = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: false, kind: "none" }),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          maxWaitMs: 250,
          pollMs: 25,
        },
      } as Record<string, unknown>).port;

      let submittedFail = 0;
      let errFail = "";
      const codeFail = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: dataNoKernel,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: runnerScopeFlock,
        submitGoal: async () => {
          submittedFail += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errFail += s;
        },
      });
      expect(codeFail, `allowUnconfined without kernel custody MUST refuse pre-exec with exit 4: stderr=${errFail}`).toBe(
        4,
      );
      expect(submittedFail, "allowUnconfined without kernel custody MUST submit 0 Goals").toBe(0);
      const recNoKernel = await reconcilePendingPrecheckCleanups(dataNoKernel, { maxWaitMs: 200, pollMs: 25 });
      expect(recNoKernel.ok, "pre-exec refusal MUST leave 0 stale blocking records behind").toBe(true);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
