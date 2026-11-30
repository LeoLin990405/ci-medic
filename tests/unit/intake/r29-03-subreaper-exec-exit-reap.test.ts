// R29-03 Canon TDD (A1 #3 + A2 #3): the Linux subreaper captures the worker cmdline BEFORE
// SUBREAPER_META, and exec proof, worker signal, and reaper status stay separate.
// A stop during polling must not discard a worker signal, and RX+EOF with exit 128+N and no
// WORKER_SIGNAL / exec proof stays unconfirmed. A rapid post-exec signal death that did emit
// WORKER_EXEC_CONFIRMED must not be downgraded to spawn_failed.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandRunnerFactory,
  LINUX_SUBREAPER_PY,
  removeReadOnlyTree,
  resetFixture,
  TRUSTED_DARWIN_PYTHON,
} from "../../../src/intake/index.js";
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

function writeSimulatedSubreaper(dir: string, name: string, beforeReap: string[], exitCode: number): string {
  const pyBin = existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3";
  const scriptPath = join(dir, name);
  const fakeWorker = "require('node:fs').writeSync(4,'RX');require('node:fs').closeSync(4);process.exit(0);";
  writeFileSync(
    scriptPath,
    [
      `#!${pyBin}`,
      "import os, select, subprocess, sys",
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
      "os.waitpid(child.pid, 0)",
      ...beforeReap,
      "os.write(6, ((('REAP_CONFIRMED:' + reap_token) if reap_token else 'REAP_CONFIRMED') + '\\n').encode('utf-8'))",
      `os._exit(${exitCode})`,
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

async function runSim(tmp: string, subBin: string, runId: string) {
  const dataDir = join(tmp, "data");
  const prep = prepareBoundSnapshot(dataDir, runId);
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
  return { res, execStartedCalls };
}

describe("R29-03 subreaper exec / exit / reap separation", () => {
  it("captures cmdline before SUBREAPER_META and the selftest keeps a polled worker signal across stop", () => {
    const src = LINUX_SUBREAPER_PY;
    const baseline = src.indexOf("initial_cmdline = read_cmdline");
    const meta = src.indexOf("emit_status('SUBREAPER_META:", baseline);
    expect(baseline).toBeGreaterThan(0);
    expect(meta).toBeGreaterThan(baseline);
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r29-03-self-"));
    try {
      const script = join(tmp, "subreaper.py");
      writeFileSync(script, src, { mode: 0o600 });
      const ran = spawnSync("python3", [script], {
        env: { ...process.env, CIMEDIC_SUBREAPER_SELFTEST: "1" },
        encoding: "utf8",
      });
      expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    } finally {
      removeReadOnlyTree(tmp);
    }
  });

  it("A1 #3: RX+EOF and exit 143 with no WORKER_SIGNAL and no exec proof stays unconfirmed", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r29-03-stop-"));
    try {
      const subBin = writeSimulatedSubreaper(tmp, "stop-during-poll.py", [], 143);
      const { res, execStartedCalls } = await runSim(tmp, subBin, `stop_r29_03_${Date.now()}`);
      expect(execStartedCalls, "a stop exit without exec proof must not emit exec_started").toBe(0);
      expect(res.status).toBe("spawn_failed");
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);

  it("A2 #3: WORKER_EXEC_CONFIRMED plus a following worker signal is not spawn_failed", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r29-03-rapid-"));
    try {
      const subBin = writeSimulatedSubreaper(tmp, "rapid-post-exec.py", [
        "os.write(6, b'WORKER_EXEC_CONFIRMED\\n')",
        "os.write(6, b'WORKER_SIGNAL:9\\n')",
      ], 137);
      const { res, execStartedCalls } = await runSim(tmp, subBin, `rapid_r29_03_${Date.now()}`);
      expect(execStartedCalls, "confirmed exec must emit exec_started before the signal death").toBe(1);
      expect(res.status, JSON.stringify(res)).not.toBe("spawn_failed");
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
