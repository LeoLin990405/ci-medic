// R28-04 Canon TDD (A2 #4): a pre-exec signal death on the Linux subreaper path must NEVER promote
// `exec_started`. The exec-helper writes "X" on FD4 BEFORE execve, so a worker killed between X and
// execve yields FD4 "RX"+EOF while the subreaper stays alive and delivers WORKER_SIGNAL slightly
// later (its poll latency). The launcher must wait for non-ambiguous exec-vs-signal evidence
// (positive exec confirmation or the deterministic FD6 EOF barrier) instead of guessing with a few
// setImmediate turns: 0 exec_started, the precheck result is discarded (spawn_failed -> 0 Goals),
// and the process reap is still confirmed.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CommandRunnerFactory, removeReadOnlyTree, resetFixture, TRUSTED_DARWIN_PYTHON } from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { subreaperCustodyIsolationHostConfig } from "./subreaper-seatbelt-helper.js";

const NODE_BIN = (process as unknown as { execPath: string }).execPath;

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

// Fake subreaper: spawns a worker that writes "RX" on FD4, closes FD4, then SIGKILLs itself WITHOUT
// execve (pre-exec signal death). The worker dies before the exec-confirmation window, so the
// subreaper emits NO WORKER_EXEC_CONFIRMED, and it deliberately delays WORKER_SIGNAL well past the
// launcher's old 3-turn drain window — the controlled interleaving the auditor flagged.
function writePreExecDeathSubreaper(dir: string): string {
  const pyBin = existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3";
  const scriptPath = join(dir, "r28-04-pre-exec-sub.py");
  const fakeWorker = "require('node:fs').writeSync(4,'RX');require('node:fs').closeSync(4);process.kill(process.pid,'SIGKILL');";
  writeFileSync(
    scriptPath,
    [
      `#!${pyBin}`,
      "import os, select, subprocess, sys, time",
      "try: os.setpgid(0, 0)",
      "except OSError: pass",
      "os.write(6, ('SUBREAPER_READY:' + str(os.getpid()) + ':100.1\\n').encode('utf-8'))",
      "buf = b''",
      "while b'\\n' not in buf:",
      "    r, _, _ = select.select([8], [], [], 2.0)",
      "    if not r: break",
      "    ch = os.read(8, 256)",
      "    if not ch: break",
      "    buf += ch",
      "try: os.close(8)",
      "except OSError: pass",
      "line = buf.decode('utf-8', 'replace').strip()",
      "if not (line == 'GO' or line.startswith('GO:')):",
      "    sys.exit(99)",
      "reap_token = line[3:] if line.startswith('GO:') else ''",
      `child_cmd = [${JSON.stringify(NODE_BIN)}, '-e', ${JSON.stringify(fakeWorker)}]`,
      "child = subprocess.Popen(child_cmd, pass_fds=(3, 4, 5), preexec_fn=os.setpgrp)",
      "for _fd in (3, 4, 5):",
      "    try: os.close(_fd)",
      "    except OSError: pass",
      "os.write(6, ('SUBREAPER_META:' + str(os.getpid()) + ':100.1:' + str(child.pid) + ':100.2\\n').encode('utf-8'))",
      // Deterministic pre-exec signal death: the worker writes RX, closes FD4 and SIGKILLs itself
      // WITHOUT execve, so the subreaper NEVER emits WORKER_EXEC_CONFIRMED (no exec happened). A
      // blocking waitpid avoids any timing-based exec simulation that could flake under host load.
      "_pid, status = os.waitpid(child.pid, 0)",
      "while True:",
      "    try: os.waitpid(-1, 0)",
      "    except ChildProcessError: break",
      "# Controlled delay: WORKER_SIGNAL lands well after FD4 RX+EOF and the old 3-turn drain.",
      "time.sleep(0.2)",
      "if os.WIFSIGNALED(status):",
      "    os.write(6, ('WORKER_SIGNAL:' + str(os.WTERMSIG(status)) + '\\n').encode('utf-8'))",
      "    rc = 128 + os.WTERMSIG(status)",
      "else:",
      "    rc = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1",
      "os.write(6, ((('REAP_CONFIRMED:' + reap_token) if reap_token else 'REAP_CONFIRMED') + '\\n').encode('utf-8'))",
      "os._exit(rc)",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("R28-04 pre-exec signal death must not promote exec_started (subreaper FD6 death evidence priority)", () => {
  it("A2 #4: FD4 RX+EOF with WORKER_SIGNAL arriving slightly after -> 0 exec_started, spawn_failed (0 Goals), confirmed reap", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r28-04-pre-exec-"));
    try {
      const dataDir = join(tmp, "data");
      const runId = `pre_r28_04_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const subBin = writePreExecDeathSubreaper(tmp);
      const argv = [NODE_BIN, "-e", "process.exit(0)"];
      let execStartedCalls = 0;

      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
        linuxSubreaperCommand: subBin,
        custodyStateDir: join(tmp, "custody"),
        ...subreaperCustodyIsolationHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          getProcessStartTime: () => null,
          maxWaitMs: 500,
          pollMs: 25,
        },
      } as Record<string, unknown>).port;

      const res = await runner.run({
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
        onExecStarted: () => {
          execStartedCalls += 1;
        },
      });

      expect(execStartedCalls, "pre-exec signal death must NEVER emit exec_started").toBe(0);
      expect(res.status, `pre-exec death must discard the precheck (0 Goals); got=${JSON.stringify(res)}`).toBe(
        "spawn_failed",
      );
      expect(res.status, "reap must be confirmed (not cleanup_unconfirmed)").not.toBe("cleanup_unconfirmed");
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
