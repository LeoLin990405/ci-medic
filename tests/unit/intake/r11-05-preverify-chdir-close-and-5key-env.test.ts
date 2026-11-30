// R11-05 TDD regression tests (Auditor 2 #5, #9: C7-INT-02 steps 3 & 5, C7-INT-02a [env], C1-CON-15, R44c① / H-18 S7):
// 1. `exec-helper.mjs` verifies non-symlink `snapshotDir` `(dev, ino)`, calls `process.chdir(snapshotDir)`,
//    re-verifies `lstatSync(".")` `(dev, ino)`, sends `exec_pid` and closes FD 3 BEFORE `verifyWorkCopy(...)`.
//    After `verifyWorkCopy` returns `ok: true`, ONLY `writeExecStatus("X")` and `process.execve(...)` execute.
// 2. Post-`closeCtrl()` refusal on `snapshot_mismatch` / `argv_mismatch` writes `E:refused:<code>\n` on FD 4
//    and `launcher.mjs` translates it into `{ status: "refused", code }` with 0 `exec_started` & 0 target execs.
// 3. Target `execve` receives EXACTLY the 5 whitelisted keys `["HOME", "LANG", "NODE_ENV", "PATH", "TMPDIR"]`
//    (`CIMEDIC_PRECHECK_RUN_ID === undefined` in target), while `.scope` LOCK_SH + OS custody still detect
//    escaped descendants cleanly.
import { spawn } from "node:child_process";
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
import { REPO_ROOT } from "../../helpers/repo.js";
import { CommandRunnerFactory, removeReadOnlyTree, resetFixture } from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "./nested-custody-harness.js";

const NODE_BIN = (process as unknown as { execPath: string }).execPath;

function prepareShopSnapshot(dataDir: string, runId: string) {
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

describe("R11-05 pre-verify chdir & FD3 close in exec-helper.mjs and exact 5-key [env] whitelist", () => {
  it("A2 #5: exec-helper.mjs binds chdir + (dev,ino) and closes FD 3 BEFORE verifyWorkCopy, leaving ONLY writeExecStatus('X') + execve after verify, and translates post-closeCtrl E:refused on FD 4", async () => {
    const helperSrc = readFileSync(join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"), "utf8");
    const verifyCallIdx = helperSrc.indexOf("checked = verifyWorkCopy(");
    expect(verifyCallIdx).toBeGreaterThan(0);
    const chdirIdx = helperSrc.indexOf("process.chdir(snapshotDir)");
    const sendExecPidIdx = helperSrc.indexOf('sendCtrl({ type: "exec_pid"');
    const closeCtrlIdx = helperSrc.indexOf("closeCtrl()", sendExecPidIdx);

    expect(chdirIdx, "process.chdir(snapshotDir) must exist").toBeGreaterThan(0);
    expect(chdirIdx, "process.chdir(snapshotDir) MUST happen BEFORE verifyWorkCopy").toBeLessThan(verifyCallIdx);
    expect(sendExecPidIdx, "sendCtrl(exec_pid) MUST happen BEFORE verifyWorkCopy").toBeGreaterThan(0);
    expect(sendExecPidIdx, "sendCtrl(exec_pid) MUST happen BEFORE verifyWorkCopy").toBeLessThan(verifyCallIdx);
    expect(closeCtrlIdx, "closeCtrl() MUST happen BEFORE verifyWorkCopy").toBeGreaterThan(sendExecPidIdx);
    expect(closeCtrlIdx, "closeCtrl() MUST happen BEFORE verifyWorkCopy").toBeLessThan(verifyCallIdx);

    // After verifyWorkCopy(), NO chdir(), NO sendCtrl(), NO closeCtrl() may exist before process.execve()!
    const execveIdx = helperSrc.indexOf("process.execve(", verifyCallIdx);
    expect(execveIdx).toBeGreaterThan(verifyCallIdx);
    const postVerifySegment = helperSrc.slice(verifyCallIdx, execveIdx);
    expect(postVerifySegment).not.toContain("process.chdir(");
    expect(postVerifySegment).not.toContain("sendCtrl(");
    expect(postVerifySegment).not.toContain("closeCtrl(");
    expect(postVerifySegment).toContain("E:refused:snapshot_mismatch");

    // Live behavioral verification: post-closeCtrl snapshot tamper -> E:refused:snapshot_mismatch on FD 4 -> refused (0 exec_started, 0 exec)
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-05-refusal-"));
    try {
      const dataDir = join(tmp, "data");
      const runId = `pre_r11_05_ref_${Date.now()}`;
      const prep = prepareShopSnapshot(dataDir, runId);
      const sentinel = join(tmp, "must-not-run.txt");
      const tamperMod = join(tmp, "tamper-before-verify.mjs");
      writeFileSync(
        tamperMod,
        [
          'import { chmodSync, writeFileSync } from "node:fs";',
          'import { join } from "node:path";',
          "export default function(dir) {",
          "  chmodSync(dir, 0o700);",
          '  const f = join(dir, "src", "cart.mjs");',
          '  chmodSync(join(dir, "src"), 0o700);',
          "  chmodSync(f, 0o600);",
          '  writeFileSync(f, "// tampered after outer launcher\\n");',
          "}",
        ].join("\n"),
      );

      const argv = [
        NODE_BIN,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN"); process.exit(1);`,
      ];
      const execStartedPids: Array<number | null> = [];
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false, kind: "none" as const }),
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" as const }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
        } as Record<string, unknown>,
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
        beforeFinalExecVerifyModule: tamperMod,
        onExecStarted: (pid) => {
          execStartedPids.push(pid);
        },
      });

      expect(res.status, `res=${JSON.stringify(res)}`).toBe("refused");
      if (res.status === "refused") {
        expect(res.code).toBe("snapshot_mismatch");
      }
      expect(execStartedPids).toEqual([]);
      expect(existsSync(sentinel)).toBe(false);

      // Direct launcher.mjs test of post-closeCtrl argv_mismatch via exec-helper FD 4 E:refused:argv_mismatch
      const execHelperPath = join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs");
      const directRes = await new Promise<{ code: number | null; fd4: string }>((resolveFn) => {
        const ch = spawn(NODE_BIN, [execHelperPath], {
          cwd: "/",
          env: { PATH: "/usr/bin:/bin", LANG: "C", NODE_ENV: "test", HOME: tmp, TMPDIR: tmp },
          stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe"],
        });
        let fd4 = "";
        ch.stdio[4]?.on("data", (c: Buffer) => {
          fd4 += c.toString("utf8");
        });
        const cfgPipe = ch.stdio[5] as NodeJS.WritableStream;
        cfgPipe.write(
          `${JSON.stringify({
            argv,
            expectedArgvSha256: "0".repeat(64),
            snapshotDir: prep.boundCopy,
            scratchDir: tmp,
            scenarioId: "off-by-one",
            lockEntry: prep.shopEntry,
            outsideProbeFile: null,
          })}\n`,
        );
        cfgPipe.end();
        ch.once("close", (code) => resolveFn({ code, fd4 }));
      });
      expect(directRes.code).toBe(2);
      expect(directRes.fd4).toContain("E:refused:argv_mismatch");
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 20_000);

  it("A2 #9: target process receives EXACT 5-key [env] whitelist (HOME, LANG, NODE_ENV, PATH, TMPDIR — no CIMEDIC_PRECHECK_RUN_ID) while .scope LOCK_SH still catches escaped descendants", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-05-env5-"));
    let escapedPid = -1;
    try {
      const dataDir = join(tmp, "data");
      const runId = `pre_r11_05_env5_${Date.now()}`;
      const prep = prepareShopSnapshot(dataDir, runId);
      // Use `/usr/bin/env` directly so we inspect the EXACT kernel `execve()` `envp` passed by `exec-helper.mjs`
      // without macOS CoreFoundation adding `__CF_USER_TEXT_ENCODING` inside a Node child process.
      const envBin = existsSync("/usr/bin/env") ? "/usr/bin/env" : "/bin/env";
      const argv = [envBin];

      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" as const }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
        } as Record<string, unknown>,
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
        env: {
          PATH: "/usr/bin:/bin",
          LANG: "C.UTF-8",
          ...({ EXTRA_LEAK: "must-not-reach-target" } as Record<string, string>),
        },
        allowUnconfined: true,
      });

      expect(res.status, `res=${JSON.stringify(res)}`).toBe("exited");
      const envMap: Record<string, string> = {};
      if (res.status === "exited") {
        for (const line of res.output.split("\n")) {
          const eq = line.indexOf("=");
          if (eq > 0) {
            envMap[line.slice(0, eq)] = line.slice(eq + 1);
          }
        }
      }
      expect(Object.keys(envMap).sort()).toEqual(["HOME", "LANG", "NODE_ENV", "PATH", "TMPDIR"]);
      expect(envMap["CIMEDIC_PRECHECK_RUN_ID"]).toBeUndefined();
      expect(envMap["EXTRA_LEAK"]).toBeUndefined();
      expect(envMap["NODE_ENV"]).toBe("test");
      expect(envMap["LANG"]).toBe("C.UTF-8");

      // Escaped setsid descendant (inheriting .scope LOCK_SH on FD 0, with ZERO CIMEDIC_PRECHECK_RUN_ID in env)
      // MUST STILL be caught by .scope LOCK_SH proof and refuse to confirm empty!
      const dataDirEsc = join(tmp, "data-esc");
      const runIdEsc = `pre_r11_05_esc_${Date.now()}`;
      const prepEsc = prepareShopSnapshot(dataDirEsc, runIdEsc);
      const escPidFile = join(tmp, "esc.pid");
      const escScript = [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        'if (process.env.CIMEDIC_PRECHECK_RUN_ID !== undefined) process.exit(99);',
        `const bg = spawn(${JSON.stringify(NODE_BIN)}, ["-e", "setTimeout(() => {}, 25000)"], { detached: true, stdio: [0, "ignore", "ignore"], env: process.env });`,
        `fs.writeFileSync(${JSON.stringify(escPidFile + ".tmp")}, String(bg.pid));`,
        `fs.renameSync(${JSON.stringify(escPidFile + ".tmp")}, ${JSON.stringify(escPidFile)});`,
        "bg.unref();",
        "process.exit(1);",
      ].join(" ");
      const argvEsc = [NODE_BIN, "-e", escScript];
      const escRunner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false, kind: "none" as const }),
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          maxWaitMs: 350,
          pollMs: 25,
        },
      } as Record<string, unknown>).port;

      const resEsc = await escRunner.run({
        snapshotDir: prepEsc.boundCopy,
        snapshotParent: prepEsc.snapParent,
        precheckRunId: runIdEsc,
        argv: argvEsc,
        expectedArgvSha256: requestHash(argvEsc),
        expectedBaseTree: prepEsc.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prepEsc.shopEntry,
        timeoutMs: 10_000,
        dataDir: dataDirEsc,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });
      escapedPid = existsSync(escPidFile) ? Number(readFileSync(escPidFile, "utf8").trim()) : -1;
      expect(escapedPid).toBeGreaterThan(1);
      // On bare macOS/Linux OS custody kills it -> exited; on nested macOS without OS custody -> .scope LOCK_SH catches it -> cleanup_unconfirmed!
      // In BOTH cases it MUST NEVER silently succeed while the escaped child is still alive!
      if (resEsc.status === "exited") {
        let alive = true;
        try {
          process.kill(escapedPid, 0);
        } catch {
          alive = false;
        }
        expect(alive, "escaped descendant MUST be dead if runner returned exited").toBe(false);
      } else {
        expect(resEsc.status).toBe("cleanup_unconfirmed");
      }
    } finally {
      if (Number.isInteger(escapedPid) && escapedPid > 1) {
        try {
          process.kill(escapedPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      removeReadOnlyTree(tmp);
    }
  }, 20_000);
});
