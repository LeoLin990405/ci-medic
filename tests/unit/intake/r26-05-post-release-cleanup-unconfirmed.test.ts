// R26-05 Canon TDD (A1 Imp #2 + A2 Imp #2): post-release exec uncertainty (config released, target or
// supervisor dies without authenticated custody reap proof) MUST yield `cleanup_unconfirmed` AND persist a
// pending-cleanup recovery record — a REAL behavioral factory test (not a source-grep assertion).
// A crashing Linux subreaper supervisor (which never writes an authenticated `REAP_CONFIRMED` receipt) is
// driven through the real host CommandRunnerFactory; the result MUST be `cleanup_unconfirmed` with a
// persisted `pendingCleanupPath` so startup recovery can reconcile it.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandRunnerFactory,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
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

function writeCrashingSubreaper(dir: string): string {
  const pyBin = existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3";
  const scriptPath = join(dir, "r26-05-crashing-sub.py");
  const childCmdLine = buildPythonWrappedChildCmdSnippet(undefined);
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
      childCmdLine,
      "child = subprocess.Popen(child_cmd, pass_fds=(3, 4, 5), preexec_fn=os.setpgrp)",
      "for _fd in (3, 4, 5):",
      "    try: os.close(_fd)",
      "    except OSError: pass",
      "os.write(6, ('SUBREAPER_META:' + str(os.getpid()) + ':100.1:' + str(child.pid) + ':100.2\\n').encode('utf-8'))",
      "rc = child.wait()",
      "os._exit(137)",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("R26-05 post-release cleanup_unconfirmed behavioral proof", () => {
  it("A1 Imp #2 / A2 Imp #2: crashing supervisor yields cleanup_unconfirmed + persisted pending-cleanup record", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r26-05-"));
    try {
      const dataDir = join(tmp, "data");
      const runId = `pre_r26_05_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const subBin = writeCrashingSubreaper(tmp);
      const argv = [process.execPath, "-e", "process.exit(0)"];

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
      });

      expect(res.status, `got=${JSON.stringify(res)}`).toBe("cleanup_unconfirmed");
      expect(res.cleanupConfirmed).toBe(false);
      const pendingPath = (res as { pendingCleanupPath?: string }).pendingCleanupPath;
      expect(pendingPath, "cleanup_unconfirmed MUST persist a pending-cleanup recovery record").toBeTypeOf(
        "string",
      );
      expect(existsSync(pendingPath!), "persisted pending-cleanup record must exist on disk").toBe(true);

      // Startup recovery must be able to see (and fail-closed reconcile) the persisted record.
      const rec = await reconcilePendingPrecheckCleanups(dataDir, { maxWaitMs: 250, pollMs: 25 });
      expect(rec.ok).toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
