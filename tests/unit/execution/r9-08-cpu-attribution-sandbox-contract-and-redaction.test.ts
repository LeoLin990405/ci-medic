// R9-08 (A1 #9, A2 #8, A2 #9, A2 #10 / C6-TR-10, D-7, D-11, C6-REV-11a[c,e], C1-RED-01/03/04):
// 1. Conservative CPU-limit attribution: external SIGKILL below maxCpuLimit (~82% of limit) MUST NOT
//    be misattributed to l0Exceeded.cpu (no 0.75 heuristic, no clamping observed up to maxCpuLimit).
// 2. runCommandInSandbox frozen D-11 contract: resolves default trusted fixtures from <repoRoot>/fixtures
//    (defaulting repoRoot to process.cwd()) when only minimal D-11 fields are passed, and honors AbortSignal
//    with bounded kernel ESRCH reclaim.
// 3. Public runCommandInSandbox strips raw stdout/stderr, performs streaming redaction BEFORE UTF-8 byte
//    tail truncation (catching secrets spanning the 4096-byte tail boundary), and discards undecided carry
//    bytes when the 4 MiB stream capture cap cuts through a secret.
// 4. R16wrapup (D-10 §4): The D-11 fixture MUST be write-confinement-neutral. Under real macOS Seatbelt
//    (probeSeatbelt() === "seatbelt") the sandboxed command may write ONLY inside its private per-run tempDir
//    (exported by the launcher as its TMPDIR), NEVER into a host os.tmpdir() sibling directory, and the public
//    D-11 result exposes no PID. So the minimal-call script performs ZERO filesystem writes and the hanging
//    fixture drops its PID file into its OWN os.tmpdir() (= the Seatbelt-sanctioned per-run tempDir), which the
//    host locates by unique file name - needing neither host-tmp writes (denied by Seatbelt) nor `ps`
//    (spawn EPERM inside nested sandboxes). Identical behavior under "seatbelt" and "none".
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import {
  computeDirectoryTreeHashSync,
  createSandboxCommandRunner,
  probeSeatbelt,
  runCommandInSandbox,
} from "../../../src/execution/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pgidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ESRCH";
  }
}

// R16wrapup (D-10 §4): Locate the PID file that a confined worker wrote into its OWN os.tmpdir() (= the per-run
// tempDir the launcher exports as TMPDIR, the ONLY Seatbelt-sanctioned writable location). The public minimal D-11
// call owns a private `cimedic-trusted-data-*` data dir under the host os.tmpdir(), so the host finds the file by
// its UNIQUE name with a bounded walk (tolerating concurrent cleanup races under default concurrency).
function readWorkerPidFromRunTempDirs(pidFileName: string): number | null {
  const visit = (dir: string, depth: number): number | null => {
    if (depth > 5) return null;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return null;
    }
    for (const name of entries) {
      if (name === pidFileName) {
        try {
          const pid = Number(fs.readFileSync(path.join(dir, name), "utf8").trim());
          return Number.isInteger(pid) && pid > 1 ? pid : null;
        } catch {
          return null;
        }
      }
      // Only per-run scratch dirs can hold the file: skip read-only snapshots & host-private state dirs.
      if (name === "snapshots" || name.startsWith(".host-")) continue;
      const full = path.join(dir, name);
      try {
        if (!fs.lstatSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
      const found = visit(full, depth + 1);
      if (found !== null) return found;
    }
    return null;
  };
  let dataDirNames: string[];
  try {
    dataDirNames = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("cimedic-trusted-data-"));
  } catch {
    return null;
  }
  for (const name of dataDirNames) {
    const found = visit(path.join(os.tmpdir(), name), 0);
    if (found !== null) return found;
  }
  return null;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of sessionsToClean.splice(0)) {
    try {
      await s.stop(0);
    } catch {
      // ignore
    }
    try {
      s.closeParentPipe();
    } catch {
      // ignore
    }
  }
  for (const pgid of pgidsToKill.splice(0)) {
    if (pgid > 1) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function buildRepoFixtureForSandbox(scriptBody: string) {
  const root = makeTempDir("cimedic-r9-08-sbx-");
  const repoRoot = path.join(root, "repo");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  const workDir = path.join(root, "workcopy");
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "tests"), { recursive: true });

  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop" }), "utf8");
  fs.writeFileSync(path.join(workDir, "tests", "run.mjs"), scriptBody, "utf8");

  const baseTree = computeDirectoryTreeHashSync(workDir);
  const argv = [process.execPath, "tests/run.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestObj = {
    name: "shop",
    allowed_scope: ["src/**"],
    acceptance: { command_id: "test", argv },
    scenarios: [
      {
        id: "off-by-one",
        base_commit: "a".repeat(40),
        script: "scripts/setup.sh",
        mock: "mocks/noop.json",
      },
    ],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

  const lockObj = {
    entries: [
      {
        name: "shop",
        manifest_sha256: manifestSha,
        scenarios: [
          {
            id: "off-by-one",
            base_commit: "a".repeat(40),
            base_tree: baseTree,
            trusted_trees: [],
          },
        ],
      },
    ],
  };
  fs.writeFileSync(path.join(fixturesRoot, "TRUSTED.lock"), JSON.stringify(lockObj, null, 2), "utf8");

  return { root, repoRoot, fixturesRoot, workDir, argvSha256, baseTree };
}

describe("R9-08: conservative CPU attribution, D-11 runCommandInSandbox defaults/signal, and redact-before-truncate", () => {
  it("does NOT misattribute external SIGKILL at ~82% of CPU limit (below maxCpuLimit) to l0Exceeded.cpu (A2 #8)", async () => {
    const root = makeTempDir("cimedic-r9-08-cpu-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(dataDir, "tree");
    const tempDir = path.join(dataDir, "tmp");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // Fake ps binary returning 0 CPU so attribution depends purely on kernel CPU sampling & exit classification
    const zeroCpuPs = path.join(root, "zero-cpu-ps.sh");
    fs.writeFileSync(zeroCpuPs, "#!/bin/sh\necho '  PID  PGID     TIME    RSS'\n", { mode: 0o755 });

    const readyFile = path.join(root, "cpu-burned-ready.txt");
    // Burn ~1.65s CPU (82.5% of maxCpu=2s: ABOVE old 0.75*2=1.5s heuristic, STRICTLY BELOW 2.0s limit!),
    // then signal ready and sleep idle until external SIGKILL arrives.
    const burnScript = [
      'const fs = require("node:fs");',
      "const targetSec = 1.65;",
      "while (true) {",
      "  const u = process.cpuUsage();",
      "  if ((u.user + u.system) / 1e6 >= targetSec) break;",
      "  for (let i = 0; i < 50000; i++) Math.imul(i, 31);",
      "}",
      `fs.writeFileSync(${JSON.stringify(`${readyFile}.tmp`)}, "READY");`,
      `fs.renameSync(${JSON.stringify(`${readyFile}.tmp`)}, ${JSON.stringify(readyFile)});`,
      "setInterval(() => {}, 1000);",
    ].join("\n");

    const s = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r9_08_cpu",
      taskId: "t_r9_08_cpu",
      outboxId: "o_r9_08_cpu",
      role: "worker",
      command: process.execPath,
      args: ["-e", burnScript],
      l0Config: { cpuSeconds: 2 },
      workerTimeoutMs: 0,
      psBinary: zeroCpuPs,
      useSeatbelt: false,
    });
    sessionsToClean.push(s);
    const started = await s.release();
    pgidsToKill.push(started.pgid);

    const dl = Date.now() + 16000;
    while (!fs.existsSync(readyFile) && Date.now() < dl) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(readyFile)).toBe(true);

    // Wait >350ms so kernel CPU poller (250ms tick) observes the ~1.65s CPU before external SIGKILL
    await new Promise((r) => setTimeout(r, 400));
    process.kill(-started.pgid, "SIGKILL");

    const exit = await s.wait();
    expect(exit.signal).toBe("SIGKILL");
    expect(exit.l0Exceeded).toBeUndefined();
  }, 25000);

  it("resolves default <cwd>/fixtures trust sources for minimal D-11 runCommandInSandbox calls and cancels running commands via AbortSignal (A2 #9)", async () => {
    // R16wrapup (D-10 §4): ZERO filesystem writes in the fixture (a PID file in host os.tmpdir() is denied by the
    // read-only Seatbelt profile on non-nested macOS and made the worker exit 1 before printing its marker).
    const fx = buildRepoFixtureForSandbox('console.log("ok-minimal-d11");');

    vi.spyOn(process, "cwd").mockReturnValue(fx.repoRoot);

    // 1. Minimal D-11 call (NO repoRoot, NO fixturesRoot, NO trustedLockPath, NO lockEntry, NO manifestBytes!)
    const okRes = await runCommandInSandbox({
      sandbox: "worktree",
      fixture: "shop",
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      work_dir: fx.workDir,
      timeout_ms: 10_000,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      // Report the host-probed confinement verbatim so this suite demonstrably exercises real Seatbelt
      // ("seatbelt") on non-nested macOS and the degraded path ("none") on nested-sandbox / Linux hosts.
      expect(okRes.write_confinement).toBe(probeSeatbelt());
      expect(okRes.exit_code, okRes.output_tail).toBe(0);
      expect(okRes.output_tail).toContain("ok-minimal-d11");
    }

    // 2. Minimal D-11 call with wrong argv_sha256 -> argv_mismatch (NOT missing_lock_entry!)
    const badArgvRes = await runCommandInSandbox({
      sandbox: "worktree",
      fixture: "shop",
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: "0".repeat(64),
      work_dir: fx.workDir,
      timeout_ms: 5000,
    });
    expect(badArgvRes).toEqual({ ok: false, code: "sandbox_unavailable", reason: "argv_mismatch" });

    // 3. Minimal D-11 call with unregistered work_dir -> tree_mismatch (NOT missing_lock_entry!)
    const dirtyDir = makeTempDir("cimedic-r9-08-dirty-");
    fs.writeFileSync(path.join(dirtyDir, "evil.txt"), "tampered", "utf8");
    const badTreeRes = await runCommandInSandbox({
      sandbox: "worktree",
      fixture: "shop",
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      work_dir: dirtyDir,
      timeout_ms: 5000,
    });
    expect(badTreeRes).toEqual({ ok: false, code: "sandbox_unavailable", reason: "tree_mismatch" });

    // 4. Pre-aborted AbortSignal -> immediate aborted with ZERO execution
    const preAc = new AbortController();
    preAc.abort();
    const preAbortedRes = await runCommandInSandbox({
      sandbox: "worktree",
      fixture: "shop",
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      work_dir: fx.workDir,
      timeout_ms: 5000,
      signal: preAc.signal,
    });
    expect(preAbortedRes.ok).toBe(false);
    if (!preAbortedRes.ok) {
      expect(preAbortedRes.code).toBe("aborted");
    }

    // 5. Mid-flight AbortSignal cancellation -> dedicated hanging fixture script (NOT stripped env!) that writes
    //    its PID file ONLY into its OWN os.tmpdir() (the per-run tempDir = the sole Seatbelt-writable location,
    //    D-10 §4), with an explicit kernel alive positive control BEFORE abort(), then confirm cancel + kernel ESRCH!
    const hangPidFileName = `hang-${randomBytes(6).toString("hex")}.pid`;
    const fxHang = buildRepoFixtureForSandbox(
      [
        'import fs from "node:fs";',
        'import os from "node:os";',
        'import path from "node:path";',
        `const pidFile = path.join(os.tmpdir(), ${JSON.stringify(hangPidFileName)});`,
        "fs.writeFileSync(`${pidFile}.tmp`, String(process.pid));",
        "fs.renameSync(`${pidFile}.tmp`, pidFile);",
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    vi.spyOn(process, "cwd").mockReturnValue(fxHang.repoRoot);

    const runAc = new AbortController();
    const runningPromise = runCommandInSandbox({
      sandbox: "worktree",
      fixture: "shop",
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: fxHang.argvSha256,
      work_dir: fxHang.workDir,
      timeout_ms: 20_000,
      signal: runAc.signal,
    });

    let childPid = 0;
    const waitDl = Date.now() + 5000;
    while (childPid <= 1 && Date.now() < waitDl) {
      childPid = readWorkerPidFromRunTempDirs(hangPidFileName) ?? 0;
      if (childPid <= 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    expect(childPid, `hanging fixture ${hangPidFileName} never appeared in its per-run tempDir`).toBeGreaterThan(1);
    pgidsToKill.push(childPid);

    // Positive control (A2 Imp #1): verify child is STILL genuinely alive in the kernel BEFORE aborting.
    // Under contended serial host load the pid file can appear a beat before the group is queryable;
    // poll briefly rather than single-shot assert.
    const aliveDl = Date.now() + 3000;
    while (!isGroupAlive(childPid) && Date.now() < aliveDl) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(isGroupAlive(childPid)).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(isGroupAlive(childPid)).toBe(true);

    runAc.abort();
    const cancelRes = await runningPromise;
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) {
      expect(cancelRes.code).toBe("aborted");
    }
    expect(isGroupAlive(childPid)).toBe(false);
  }, 25_000);

  it("strips raw stdout/stderr from runCommandInSandbox, redacts BEFORE UTF-8 tail truncation across boundary, and discards undecided tail on 4 MiB capture cap (A1 #9, A2 #10)", async () => {
    const tailSecret = "SYNTHETIC_TAIL_SECRET_XYZ_9876543210_BOUNDARY";
    const capSecret = "SYNTHETIC_CAP_SECRET_PREFIX_AABBCCDD_11223344";

    // Part A: Secret straddles the 4096-byte output_tail boundary
    {
      const fx = buildRepoFixtureForSandbox(
        [
          `const secret = ${JSON.stringify(tailSecret)};`,
          // Place secret right across the 4096-byte tail boundary (last 20 chars of secret land inside last 4096 bytes!)
          'process.stdout.write("A".repeat(1000) + secret + "B".repeat(4076));',
        ].join("\n"),
      );
      vi.spyOn(process, "cwd").mockReturnValue(fx.repoRoot);

      const runner = createSandboxCommandRunner({ repoRoot: fx.repoRoot, knownSecrets: [tailSecret] });
      const res = await runner.runCommandInSandbox({
        sandbox: "worktree",
        fixture: "shop",
        scenario: "off-by-one",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        work_dir: fx.workDir,
        timeout_ms: 10_000,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      // Public return shape MUST NOT carry raw stdout or stderr!
      expect("stdout" in res).toBe(false);
      expect("stderr" in res).toBe(false);

      // Must NOT leak full secret OR the trailing fragment that landed past the 4096-byte boundary!
      expect(res.output_tail).not.toContain(tailSecret);
      expect(res.output_tail).not.toContain("9876543210_BOUNDARY");
      expect(Buffer.byteLength(res.output_tail, "utf8")).toBeLessThanOrEqual(4096);
    }

    // Part B: Secret straddles the 4 MiB stream capture cap cutoff -> undecided prefix MUST be discarded!
    {
      const fx = buildRepoFixtureForSandbox(
        [
          `const capSecret = ${JSON.stringify(capSecret)};`,
          // Fill 4 MiB - 20 bytes so the first 20 bytes ("SYNTHETIC_CAP_SECRET") sit right before the 4 MiB cap
          'const pad = Buffer.alloc(4 * 1024 * 1024 - 20, 0x58);',
          "process.stdout.write(pad);",
          "process.stdout.write(capSecret);",
        ].join("\n"),
      );
      vi.spyOn(process, "cwd").mockReturnValue(fx.repoRoot);

      const runner = createSandboxCommandRunner({ repoRoot: fx.repoRoot, knownSecrets: [capSecret] });
      const res = await runner.runCommandInSandbox({
        sandbox: "worktree",
        fixture: "shop",
        scenario: "off-by-one",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        work_dir: fx.workDir,
        timeout_ms: 15_000,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect("stdout" in res).toBe(false);
      expect("stderr" in res).toBe(false);
      // Undecided partial prefix at the 4 MiB cutoff MUST be discarded, never emitted!
      expect(res.output_tail).not.toContain("SYNTHETIC_CAP_SECRET");
      expect(res.output_tail).not.toContain(capSecret);
      expect(Buffer.byteLength(res.output_tail, "utf8")).toBeLessThanOrEqual(4096);
    }
  }, 20000);
});
