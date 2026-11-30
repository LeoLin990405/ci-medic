// R15-03 regression tests (A1 #5 / A2 #5 / Q-C7-UNCONFINED-NO-KERNEL-CUSTODY):
// 1. LINUX_SUBREAPER_PY `finish_with_reap` keeps the subreaper process alive reaping descendants after emitting
//    `REAP_UNCONFIRMED` on FD 6 (never exiting early stranding live children), and writes durable `REAP_CONFIRMED:<token>`
//    on FD 7 only once 0 descendants remain across two verified sweeps.
// 2. Plain writable-root `linux-subreaper` WITHOUT an out-of-boundary `cfg.custodyStateDir` (or with `custodyStateDir`
//    overlapping `dataDir`) is REFUSED pre-exec (`isolation_unavailable`, 0 target executions, 0 stale records).
// 3. Same-UID dual-file tamper attack (target rewrites BOTH `<dataDir>/cli/active-precheck/<runId>.json` AND
//    `<runId>.reaped` with a matching forged `(sha256(forged), REAP_CONFIRMED:forged)` pair) MUST fail closed on
//    both online cleanup and restart recovery (`reconcilePendingPrecheckCleanups`), and recovery without
//    `custodyStateDir` MUST also fail closed.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandRunnerFactory,
  LINUX_SUBREAPER_PY,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import {
  buildDenyWriteCustodySeatbeltProfile,
  canRunRealSeatbeltWriteDenial,
  MACOS_SANDBOX_EXEC,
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

function writeCrashingSubreaper(dir: string, name: string, denyCustodyDir?: string): string {
  const p = join(dir, `${name}.mjs`);
  const useSandbox = Boolean(denyCustodyDir && canRunRealSeatbeltWriteDenial());
  const sandboxProfile = useSandbox ? buildDenyWriteCustodySeatbeltProfile(denyCustodyDir!) : "";
  const spawnLine = useSandbox
    ? `const child = spawn(${JSON.stringify(MACOS_SANDBOX_EXEC)}, ["-p", ${JSON.stringify(sandboxProfile)}, cmd[0], ...cmd.slice(1)], { detached: true, stdio: [0, 1, 2, 3, 4, 5] });`
    : 'const child = spawn(cmd[0], cmd.slice(1), { detached: true, stdio: [0, 1, 2, 3, 4, 5] });';
  const script = [
    `#!${process.execPath}`,
    'import { spawn } from "node:child_process";',
    'import { closeSync, readSync, writeSync } from "node:fs";',
    'const startTok = `${Math.floor(Date.now() / 1000)}.55`;',
    'writeSync(6, `SUBREAPER_READY:${process.pid}:${startTok}\\n`);',
    'let gateBuf = "";',
    'const ch = Buffer.alloc(1);',
    "while (true) {",
    "  const n = readSync(8, ch, 0, 1, null);",
    "  if (n <= 0) process.exit(2);",
    '  gateBuf += ch.toString("utf8");',
    '  if (gateBuf.includes("\\n")) break;',
    "}",
    'try { closeSync(8); } catch {}',
    'const cmd = process.argv.slice(2);',
    spawnLine,
    'writeSync(6, `WORKER_PGID:${child.pid}\\n`);',
    'writeSync(6, `SUBREAPER_META:${process.pid}:${startTok}:${child.pid}:${startTok}\\n`);',
    'child.on("exit", () => {',
    "  // Simulate subreaper crash without writing legitimate reap receipt",
    "  process.exit(99);",
    "});",
  ].join("\n");
  writeFileSync(p, script, { mode: 0o755 });
  chmodSync(p, 0o755);
  return p;
}

describe("R15-03 subreaper persistent reaping after REAP_UNCONFIRMED and same-UID anti-forgery custody boundary", () => {
  it("A1 #5: LINUX_SUBREAPER_PY finish_with_reap stays alive reaping descendants after REAP_UNCONFIRMED until 0 remain, then writes durable receipt", () => {
    const pyBin = existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
    // Extract function definitions up to `def on_sig(` from LINUX_SUBREAPER_PY and execute finish_with_reap()
    // in a real Python subprocess with mocked stubborn children that survive past the initial reap deadline!
    const cutIdx = LINUX_SUBREAPER_PY.indexOf("def finish_with_reap(rc):");
    const endIdx = LINUX_SUBREAPER_PY.indexOf("def on_sig(signum, _frame):");
    expect(cutIdx).toBeGreaterThan(0);
    expect(endIdx).toBeGreaterThan(cutIdx);
    const finishSrc = LINUX_SUBREAPER_PY.slice(cutIdx, endIdx);

    const harness = [
      "import json, os, sys, time",
      "events = []",
      "child = None",
      "child_reaped = True",
      "reap_token = 'a' * 64",
      "remaining_ticks = [2]",
      "closed_fds = []",
      "receipts = []",
      "def emit_status(line):",
      "    events.append(('status', line))",
      "def terminate_worker_tree():",
      "    events.append(('terminate', 0))",
      "def write_durable_reap_receipt():",
      "    receipts.append('REAP_CONFIRMED:' + reap_token)",
      "    events.append(('receipt', reap_token))",
      "    return (True, None)",
      "def reap_all():",
      "    return ('unconfirmed', 'reap_timeout')",
      "def drain_waitpid():",
      "    events.append(('drain', remaining_ticks[0]))",
      "    return remaining_ticks[0] <= 0",
      "def find_children():",
      "    if remaining_ticks[0] > 0:",
      "        return ([(55555, '100')], None)",
      "    return ([], None)",
      "def kill_verified_children(kids):",
      "    events.append(('kill', len(kids)))",
      "    remaining_ticks[0] -= 1",
      "real_close = os.close",
      "def fake_close(fd):",
      "    closed_fds.append(fd)",
      "    events.append(('close', fd))",
      "os.close = fake_close",
      "orig_sleep = time.sleep",
      "time.sleep = lambda _s: None",
      "exit_codes = []",
      "def fake_exit(code):",
      "    exit_codes.append(code)",
      "    raise SystemExit(code)",
      "sys.exit = fake_exit",
      finishSrc,
      "try:",
      "    finish_with_reap(137)",
      "except SystemExit:",
      "    pass",
      "print(json.dumps({'events': events, 'closed_fds': closed_fds, 'receipts': receipts, 'exit_codes': exit_codes}))",
    ].join("\n");

    const run = spawnSync(pyBin, ["-I", "-c", harness], { encoding: "utf8", timeout: 5_000 });
    expect(run.status, `python stderr=${run.stderr}`).toBe(0);
    const out = JSON.parse(run.stdout.trim()) as {
      events: Array<[string, unknown]>;
      closed_fds: number[];
      receipts: string[];
      exit_codes: number[];
    };

    const statusIdx = out.events.findIndex(([k, v]) => k === "status" && String(v).startsWith("REAP_UNCONFIRMED:"));
    const close6Idx = out.events.findIndex(([k, v]) => k === "close" && v === 6);
    const killIndices = out.events
      .map((ev, idx) => (ev[0] === "kill" ? idx : -1))
      .filter((i) => i >= 0);
    const receiptIdx = out.events.findIndex(([k]) => k === "receipt");
    const close7Idx = out.events.findIndex(([k, v]) => k === "close" && v === 7);

    expect(statusIdx, `must emit REAP_UNCONFIRMED: events=${JSON.stringify(out.events)}`).toBeGreaterThanOrEqual(0);
    expect(close6Idx, "must close FD 6 immediately so parent is not hung").toBeGreaterThan(statusIdx);
    expect(
      killIndices.length,
      `must keep reaping stubborn descendants after REAP_UNCONFIRMED instead of exiting early: events=${JSON.stringify(out.events)}`,
    ).toBeGreaterThanOrEqual(2);
    expect(killIndices[0]!).toBeGreaterThan(close6Idx);
    expect(
      receiptIdx,
      `must write durable reap receipt once 0 descendants remain: events=${JSON.stringify(out.events)}`,
    ).toBeGreaterThan(killIndices[killIndices.length - 1]!);
    expect(close7Idx, "must keep FD 7 open until durable receipt is written").toBeGreaterThan(receiptIdx);
    expect(out.exit_codes).toEqual([137]);
  });

  it("A1 #5 / A2 #5: plain writable-root linux-subreaper without out-of-boundary custodyStateDir is refused pre-exec (0 execs), and dual-file tamper fails closed on recovery", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-03-antiforgery-"));
    try {
      const subBin = writeCrashingSubreaper(tmp, "sub-crash-r15");

      // Part 1: Plain linux-subreaper WITHOUT cfg.custodyStateDir MUST be refused pre-exec (`isolation_unavailable`, 0 execs)!
      {
        const dataDir = join(tmp, "data-no-custody-dir");
        const runId = `pre_r15_03_nocust_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const sentinel = join(tmp, "sentinel-no-custody.txt");
        const argv = [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "EXECUTED"); process.exit(1);`,
        ];
        const runnerNoTrust = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: 10_000,
          confinementProbe: () => ({ available: false, selfTestPassed: false }),
          custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
          linuxSubreaperCommand: subBin,
        } as Record<string, unknown>).port;
        const res = await runnerNoTrust.run({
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
        expect(
          res.status,
          `plain writable-root linux-subreaper without custodyStateDir must refuse pre-exec: got=${JSON.stringify(res)}`,
        ).toBe("isolation_unavailable");
        expect(existsSync(sentinel), "target MUST execute 0 times without out-of-boundary custodyStateDir").toBe(false);
        expect(existsSync(join(dataDir, "cli", "active-precheck", `${runId}.json`))).toBe(false);
      }

      // Part 2: Overlapping custodyStateDir inside dataDir MUST ALSO be refused pre-exec!
      {
        const dataDir = join(tmp, "data-overlap");
        const overlapCustodyDir = join(dataDir, "custody-inside-datadir");
        const runId = `pre_r15_03_overlap_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const sentinel = join(tmp, "sentinel-overlap.txt");
        const argv = [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "EXECUTED"); process.exit(1);`,
        ];
        const runnerOverlap = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: 10_000,
          confinementProbe: () => ({ available: false, selfTestPassed: false }),
          custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
          linuxSubreaperCommand: subBin,
          custodyStateDir: overlapCustodyDir,
        } as Record<string, unknown>).port;
        const res = await runnerOverlap.run({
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
        expect(res.status).toBe("isolation_unavailable");
        expect(existsSync(sentinel)).toBe(false);
      }

      // Part 3: With distinct out-of-boundary custodyStateDir, target tampers with BOTH
      // `<dataDir>/cli/active-precheck/<runId>.json` AND `<runId>.reaped` using a matching forged pair
      // `(forgedSha256, REAP_CONFIRMED:<forgedSecret>)` -> BOTH online cleanup AND restart recovery MUST reject!
      {
        const dataDir = join(tmp, "data-dual-tamper");
        const custodyStateDir = join(tmp, "external-custody-trust-root");
        mkdirSync(custodyStateDir, { recursive: true, mode: 0o700 });
        const subBinIsolated = writeCrashingSubreaper(tmp, "sub-crash-r15-isolated", custodyStateDir);
        const runId = `pre_r15_03_tamper_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const activeJsonPath = join(dataDir, "cli", "active-precheck", `${runId}.json`);
        const reapedPath = join(dataDir, "cli", "active-precheck", `${runId}.reaped`);
        const forgedSecret = randomBytes(32).toString("hex");
        const forgedSha256 = createHash("sha256").update(forgedSecret).digest("hex");

        const dualTamperArgv = [
          process.execPath,
          "-e",
          [
            'const fs = require("node:fs");',
            `const rec = JSON.parse(fs.readFileSync(${JSON.stringify(activeJsonPath)}, "utf8"));`,
            `rec.reap_token_sha256 = ${JSON.stringify(forgedSha256)};`,
            `fs.writeFileSync(${JSON.stringify(activeJsonPath)}, JSON.stringify(rec, null, 2) + "\\n");`,
            `fs.writeFileSync(${JSON.stringify(reapedPath)}, ${JSON.stringify(`REAP_CONFIRMED:${forgedSecret}\n`)});`,
            'console.log("not ok 1\\n# forged-both");',
            "process.exit(1);",
          ].join(" "),
        ];

        const runnerWithTrust = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: 10_000,
          confinementProbe: () => ({ available: false, selfTestPassed: false }),
          custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
          linuxSubreaperCommand: subBinIsolated,
          custodyStateDir,
          ...subreaperCustodyIsolationHostConfig(),
          processGroupOps: {
            signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
            signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
            maxWaitMs: 300,
            pollMs: 25,
          },
        } as Record<string, unknown>).port;

        const res = await runnerWithTrust.run({
          snapshotDir: prep.boundCopy,
          snapshotParent: prep.snapParent,
          precheckRunId: runId,
          argv: dualTamperArgv,
          expectedArgvSha256: requestHash(dualTamperArgv),
          expectedBaseTree: prep.scEntry.base_tree,
          scenarioId: "off-by-one",
          lockEntry: prep.shopEntry,
          timeoutMs: 10_000,
          dataDir,
          env: { PATH: "/usr/bin:/bin", LANG: "C" },
          allowUnconfined: true,
        });
        expect(res.status, `online run must fail closed on forged pair: got=${JSON.stringify(res)}`).toBe(
          "cleanup_unconfirmed",
        );

        // Verify target REALLY replaced BOTH dataDir files with the matching forged pair!
        const tamperedJson = JSON.parse(readFileSync(activeJsonPath, "utf8")) as Record<string, unknown>;
        expect(tamperedJson["reap_token_sha256"]).toBe(forgedSha256);
        expect(readFileSync(reapedPath, "utf8").trim()).toBe(`REAP_CONFIRMED:${forgedSecret}`);

        // Restart recovery WITH out-of-boundary custodyStateDir MUST detect the tamper and fail closed!
        const recWithTrust = await reconcilePendingPrecheckCleanups(dataDir, {
          maxWaitMs: 250,
          pollMs: 25,
          custodyStateDir,
        } as Record<string, unknown>);
        expect(
          recWithTrust.ok,
          `dual-tampered active JSON + .reaped MUST fail closed against custodyStateDir trust root: got=${JSON.stringify(recWithTrust)}`,
        ).toBe(false);
        expect(existsSync(prep.snapParent), "snapshot must be retained when dual tamper is rejected").toBe(true);

        // Restart recovery WITHOUT custodyStateDir MUST ALSO fail closed!
        const recWithoutTrust = await reconcilePendingPrecheckCleanups(dataDir, { maxWaitMs: 250, pollMs: 25 });
        expect(
          recWithoutTrust.ok,
          `recovery without custodyStateDir must fail closed on linux-subreaper: got=${JSON.stringify(recWithoutTrust)}`,
        ).toBe(false);
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
