// R27-05 Canon TDD (A1 #6 + A2 Imp #1, #2): WORKER_SIGNAL must flow through a UNIFIED typed exit
// protocol on BOTH the non-subreaper and the Linux subreaper paths:
//  1. Node string signal names are mapped to numeric signals (os.constants.signals) BEFORE 128+N —
//     never "128" + "SIGTERM" coerced to exit code 1; CommandRunResult.signal receives the number;
//  2. the Linux subreaper path emits target_exited too (it must not bypass the typed exit frame);
//  3. the FD6 signal pipe is drained to EOF deterministically before the final exit classification.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandRunnerFactory,
  removeReadOnlyTree,
  resetFixture,
  TRUSTED_DARWIN_PYTHON,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { buildPythonWrappedChildCmdSnippet, subreaperCustodyIsolationHostConfig } from "./subreaper-seatbelt-helper.js";

const REPO_ROOT = resolve(process.cwd());
const LAUNCHER_PATH = join(REPO_ROOT, "src/intake/adapters/local-ci/launcher.mjs");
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

describe("R27-05 unified typed WORKER_SIGNAL exit protocol", () => {
  it("A2 Imp #1: non-subreaper post-start SIGTERM maps to numeric signal 15 / exit 143 (never string-coerced exit 1)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r27-05-sigterm-"));
    try {
      const scratchDir = join(tmp, "scratch");
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const lock = JSON.parse(readFileSync(join(issuedRoot, "fixtures", "TRUSTED.lock"), "utf8")) as {
        entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
      };
      const shopEntry = lock.entries.find((e) => e.name === "shop")!;
      const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
      const wc = resetFixture("shop", "off-by-one", { repoRoot: issuedRoot, dataDir: join(tmp, "data") });
      const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
      if (!snap.ok || !snap.dir) throw new Error(`snapshot failed: ${JSON.stringify(snap)}`);

      const targetArgv = [NODE_BIN, "-e", "process.exit(0)"];
      // Wrapper confirms start (RX + close FD4), stays alive past the exec_started drain, then dies
      // by SIGTERM — a genuine post-start signal exit on the non-subreaper path.
      const wrapperScript = [
        'const fs = require("node:fs");',
        'fs.writeSync(4, "RX");',
        "fs.closeSync(4);",
        'setTimeout(() => process.kill(process.pid, "SIGTERM"), 300);',
      ].join("\n");
      const cfgPayload = {
        snapshotDir: snap.dir,
        scratchDir,
        argv: targetArgv,
        expectedArgvSha256: requestHash(targetArgv),
        expectedBaseTree: scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shopEntry,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        confinement: { kind: "custom", command: NODE_BIN, args: ["-e", wrapperScript] },
        trustedGitDir: "/usr/bin",
        hasScopeFd: false,
      };
      const driverCode = [
        'import { spawn } from "node:child_process";',
        `const child = spawn(process.execPath, [${JSON.stringify(LAUNCHER_PATH)}], {`,
        '  cwd: "/",',
        `  env: { PATH: "/usr/bin:/bin", LANG: "C", NODE_ENV: "test", HOME: ${JSON.stringify(scratchDir)}, TMPDIR: ${JSON.stringify(scratchDir)} },`,
        '  stdio: ["pipe", "pipe", "pipe", "pipe"],',
        "});",
        `child.stdin.write(${JSON.stringify(`${JSON.stringify(cfgPayload)}\n`)});`,
        'let ctrl = "";',
        "let released = false;",
        'child.stdio[3].on("data", (d) => {',
        '  ctrl += d.toString("utf8");',
        '  if (!released && ctrl.includes(\'"type":"ready"\')) {',
        "    released = true;",
        '    child.stdin.write("release\\n");',
        "    child.stdin.end();",
        "  }",
        "});",
        'child.on("close", (code) => {',
        "  process.stdout.write(JSON.stringify({ code, ctrl }));",
        "  process.exit(0);",
        "});",
      ].join("\n");
      const res = spawnSync(NODE_BIN, ["--input-type=module", "-e", driverCode], {
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(res.status, `driver stderr=${res.stderr}`).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as { code: number; ctrl: string };
      expect(parsed.ctrl, "post-start signal exit must still confirm start").toContain('"type":"exec_started"');
      expect(parsed.ctrl, `target_exited must carry NUMERIC signal 15; ctrl=${parsed.ctrl}`).toContain('"signal":15');
      expect(parsed.ctrl, `target_exited must carry exitCode 143; ctrl=${parsed.ctrl}`).toContain('"exitCode":143');
      expect(parsed.code, `launcher must exit 128+15=143, never string-coerced 1; ctrl=${parsed.ctrl}`).toBe(143);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);

  it("A1 #6: Linux subreaper WORKER_SIGNAL reaches CommandRunResult.signal via the typed target_exited frame", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r27-05-subreaper-"));
    try {
      const dataDir = join(tmp, "data");
      const runId = `pre_r27_05_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const pyBin = existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3";
      const scriptPath = join(tmp, "r27-05-signal-sub.py");
      const childCmdLine = buildPythonWrappedChildCmdSnippet(undefined);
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
          childCmdLine,
          "child = subprocess.Popen(child_cmd, pass_fds=(3, 4, 5), preexec_fn=os.setpgrp)",
          "for _fd in (3, 4, 5):",
          "    try: os.close(_fd)",
          "    except OSError: pass",
          "os.write(6, ('SUBREAPER_META:' + str(os.getpid()) + ':100.1:' + str(child.pid) + ':100.2\\n').encode('utf-8'))",
          // R28-04: simulate the production WORKER_EXEC_CONFIRMED positive exec proof (Linux detects the
          // execve cmdline change via /proc; macOS has no /proc). Emit once the worker survives the
          // pre-exec window so a later WORKER_SIGNAL is correctly a POST-exec death.
          "exec_confirmed = False",
          "alive_polls = 0",
          "status = 0",
          "while True:",
          "    try:",
          "        _pid, st = os.waitpid(child.pid, os.WNOHANG)",
          "    except ChildProcessError:",
          "        _pid, st = child.pid, 0",
          "    if _pid == 0:",
          "        alive_polls += 1",
          "        if not exec_confirmed and alive_polls >= 3:",
          "            exec_confirmed = True",
          "            os.write(6, b'WORKER_EXEC_CONFIRMED\\n')",
          "    else:",
          "        status = st",
          "        break",
          "    time.sleep(0.02)",
          "while True:",
          "    try:",
          "        os.waitpid(-1, 0)",
          "    except ChildProcessError:",
          "        break",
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
      // The real target execve'd by exec-helper kills itself with SIGTERM after a confirmed start.
      const argv = [process.execPath, "-e", "setTimeout(() => process.kill(process.pid, 'SIGTERM'), 300)"];

      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 20_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
        linuxSubreaperCommand: scriptPath,
        custodyStateDir: join(tmp, "custody"),
        ...subreaperCustodyIsolationHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          getProcessStartTime: () => null,
          maxWaitMs: 8_000,
          pollMs: 50,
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
        timeoutMs: 20_000,
        dataDir,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });

      expect(res.status, `got=${JSON.stringify(res)}`).toBe("exited");
      if (res.status === "exited") {
        expect(res.exitCode, `signal death must map to 128+15=143; got=${JSON.stringify(res)}`).toBe(143);
        expect((res as { signal?: number }).signal, `CommandRunResult.signal MUST carry numeric 15; got=${JSON.stringify(res)}`).toBe(15);
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 60_000);
});
