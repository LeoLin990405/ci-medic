// C6 D2 platform spike script (macOS empirical measurements for design D-3, D-5, D-10).
// Runs purely in a temporary directory under os.tmpdir() and cleans up on exit.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function psEnv() {
  return { ...process.env, TZ: "UTC", LC_ALL: "C" };
}

function probePs(args) {
  const res = spawnSync("/bin/ps", args, { encoding: "utf8", env: psEnv() });
  return {
    status: res.status,
    signal: res.signal,
    error: res.error ? `${res.error.code ?? ""} ${res.error.message}` : null,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

async function main() {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-d2-spike-")));
  console.log("=== PLATFORM INFO ===");
  console.log(JSON.stringify({
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    nodeVersion: process.version,
    pid: process.pid,
  }, null, 2));

  try {
    // -----------------------------------------------------------------------
    // 1. Check /bin/ps behavior & NODE_OPTIONS=--title=... acceptance by Node 26
    // -----------------------------------------------------------------------
    console.log("\n=== 1. /bin/ps AVAILABILITY & NODE_OPTIONS=--title=... ===");
    {
      const psSelf = probePs(["-p", String(process.pid), "-o", "pid,pgid,lstart,time,rss,command"]);
      console.log("1a. /bin/ps -p self:", JSON.stringify({
        status: psSelf.status,
        signal: psSelf.signal,
        error: psSelf.error,
        stderr: psSelf.stderr.trim(),
        stdout: psSelf.stdout.trim(),
      }, null, 2));

      const psEwwSelf = probePs(["eww", "-p", String(process.pid), "-o", "command="]);
      console.log("1b. /bin/ps eww -p self:", JSON.stringify({
        status: psEwwSelf.status,
        signal: psEwwSelf.signal,
        error: psEwwSelf.error,
        stderr: psEwwSelf.stderr.trim(),
        stdoutLen: psEwwSelf.stdout.length,
      }, null, 2));

      const nodeOptsTest = spawnSync(
        process.execPath,
        ["-e", "console.log(JSON.stringify({ title: process.title, argv: process.argv }))"],
        {
          encoding: "utf8",
          env: { ...process.env, NODE_OPTIONS: "--title=cimedic-run-d2-nodeopts" },
        },
      );
      console.log("1c. NODE_OPTIONS=--title=... acceptance by Node v26.13.1:");
      console.log("  exitCode:", nodeOptsTest.status, "stdout:", nodeOptsTest.stdout.trim(), "stderr:", nodeOptsTest.stderr.trim());

      const directTitleTest = spawnSync(
        process.execPath,
        ["--title=cimedic-run-d2-argv", "-e", "console.log(JSON.stringify({ title: process.title }))"],
        { encoding: "utf8" },
      );
      console.log("1d. Direct argv --title=... acceptance by Node v26.13.1:");
      console.log("  exitCode:", directTitleTest.status, "stdout:", directTitleTest.stdout.trim(), "stderr:", directTitleTest.stderr.trim());
    }

    // -----------------------------------------------------------------------
    // 2. ps format & start time precision probe
    // -----------------------------------------------------------------------
    console.log("\n=== 2. PS FORMAT & START TIME PRECISION ===");
    {
      const psAll = probePs(["-axo", "pid,pgid,lstart,time,rss,command"]);
      const lines = psAll.stdout.split("\n").filter(Boolean);
      console.log("2a. /bin/ps -axo pid,pgid,lstart,time,rss,command status:", psAll.status, "error:", psAll.error, "stderr:", psAll.stderr.trim());
      console.log("  lineCount:", lines.length);
      if (lines.length > 0) console.log("  header:", lines[0]);
      if (lines.length > 1) console.log("  sample:", lines.find((l) => l.includes(String(process.pid))) ?? lines[1]);
    }

    // -----------------------------------------------------------------------
    // 3. Node 26 test runner TAP nested test identity (default vs --test-isolation=process vs directory)
    // -----------------------------------------------------------------------
    console.log("\n=== 3. NODE --TEST --TEST-REPORTER=TAP NESTED IDENTITIES ===");
    {
      const tapDir = path.join(tmpRoot, "tap-sample");
      fs.mkdirSync(path.join(tapDir, "tests"), { recursive: true });
      fs.writeFileSync(
        path.join(tapDir, "tests", "cart.test.mjs"),
        [
          'import { describe, it, test } from "node:test";',
          'import assert from "node:assert/strict";',
          'describe("cart", () => {',
          '  describe("totals", () => {',
          '    it("adds items", () => { assert.equal(1 + 1, 2); });',
          '    it("handles empty", () => { assert.equal(0, 0); });',
          '  });',
          '});',
          'test("top-level", async (t) => {',
          '  await t.test("nested-pass", () => { assert.ok(true); });',
          '  await t.test("nested-skip", { skip: "demo" }, () => {});',
          '});',
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tapDir, "tests", "price.test.mjs"),
        [
          'import { it } from "node:test";',
          'import assert from "node:assert/strict";',
          'it("rounds cents", () => { assert.equal(Math.round(1.4), 1); });',
          'it("fails deliberately", () => { assert.equal(1, 2); });',
          "",
        ].join("\n"),
      );

      const tapDefault = spawnSync(
        process.execPath,
        ["--test", "--test-reporter=tap", "tests/cart.test.mjs", "tests/price.test.mjs"],
        { cwd: tapDir, encoding: "utf8" },
      );
      console.log("3a. Explicit files (default isolation) exit:", tapDefault.status);
      console.log("--- RAW TAP (3a) ---");
      console.log(tapDefault.stdout);
      console.log("--- END (3a) ---");

      const tapDiscovery = spawnSync(
        process.execPath,
        ["--test", "--test-reporter=tap"],
        { cwd: tapDir, encoding: "utf8" },
      );
      console.log("3b. Auto-discovery (`node --test --test-reporter=tap`) exit:", tapDiscovery.status);
      console.log("--- RAW TAP (3b) ---");
      console.log(tapDiscovery.stdout);
      console.log("--- END (3b) ---");

      const tapIsolationProc = spawnSync(
        process.execPath,
        ["--test", "--test-isolation=process", "--test-reporter=tap", "tests/cart.test.mjs", "tests/price.test.mjs"],
        { cwd: tapDir, encoding: "utf8" },
      );
      console.log("3c. Explicit files with --test-isolation=process exit:", tapIsolationProc.status);
      console.log("--- RAW TAP (3c) ---");
      console.log(tapIsolationProc.stdout);
      console.log("--- END (3c) ---");
    }

    // -----------------------------------------------------------------------
    // 4. Process group pgid & signal semantics after group leader exits
    // -----------------------------------------------------------------------
    console.log("\n=== 4. GROUP LEADER EXITS -> MEMBER PGID & -PGID SIGKILL ===");
    {
      const leaderCode = `
        const { spawn } = require("node:child_process");
        const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
        process.stdout.write(String(gc.pid) + "\\n");
        process.exit(0);
      `;
      const leader = spawn(process.execPath, ["-e", leaderCode], {
        detached: true,
        env: { ...process.env, CIMEDIC_OUTBOX_ID: "cmd_d2_pgid_group_test" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const pgid = leader.pid;
      let out = "";
      leader.stdout.on("data", (d) => { out += d.toString(); });
      await new Promise((r) => leader.once("exit", r));
      await sleep(150);
      const gcPid = Number(out.trim());
      const leaderAlive = isPidAlive(pgid);
      const gcAliveBefore = isPidAlive(gcPid);
      let killGroupErr = null;
      try {
        process.kill(-pgid, "SIGKILL");
      } catch (e) {
        killGroupErr = `${e.code ?? ""} ${e.message}`;
      }
      await sleep(150);
      const gcAliveAfter = isPidAlive(gcPid);
      let killGroupAgainErr = null;
      try {
        process.kill(-pgid, 0);
      } catch (e) {
        killGroupAgainErr = `${e.code ?? ""} ${e.message}`;
      }
      console.log(JSON.stringify({
        pgid,
        gcPid,
        leaderAliveAfterExit: leaderAlive,
        grandchildAliveBeforeGroupSigkill: gcAliveBefore,
        killNegPgidSigkillErr: killGroupErr,
        grandchildAliveAfterGroupSigkill: gcAliveAfter,
        killNegPgidZeroAfterErr: killGroupAgainErr,
      }, null, 2));
    }

    // -----------------------------------------------------------------------
    // 5. macOS sandbox-exec -p write confinement probe
    // -----------------------------------------------------------------------
    console.log("\n=== 5. MACOS SANDBOX-EXEC -P PROBE ===");
    {
      const treeDir = path.join(tmpRoot, "ws", "tree");
      const workTmp = path.join(tmpRoot, "ws", "tmp");
      const probeDir = path.join(tmpRoot, "probe");
      const probeLock = path.join(probeDir, "t_d2.lock");
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(workTmp, { recursive: true });
      fs.mkdirSync(probeDir, { recursive: true });
      fs.writeFileSync(probeLock, "");
      const esc = (p) => p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const policy = [
        "(version 1)",
        "(allow default)",
        "(deny file-write*)",
        `(allow file-write* (subpath "${esc(treeDir)}") (subpath "${esc(workTmp)}") (literal "${esc(probeLock)}") (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))`,
      ].join("\n");
      const sbx = spawnSync("sandbox-exec", ["-p", policy, process.execPath, "-e", "console.log('ok')"], {
        cwd: treeDir,
        encoding: "utf8",
      });
      console.log(JSON.stringify({
        status: sbx.status,
        signal: sbx.signal,
        error: sbx.error ? String(sbx.error) : null,
        stdout: sbx.stdout.trim(),
        stderr: sbx.stderr.trim(),
      }, null, 2));
    }

    // -----------------------------------------------------------------------
    // 6. L0 defaults vs sample fixture execution (using Node's own resourceUsage + output/disk)
    // -----------------------------------------------------------------------
    console.log("\n=== 6. L0 DEFAULTS MEASUREMENT ON SAMPLE FIXTURE ===");
    {
      const sampleDir = path.join(tmpRoot, "tap-sample");
      const start = Date.now();
      const child = spawnSync(
        process.execPath,
        [
          "-e",
          `const { spawnSync } = require('node:child_process');
           const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'tests/cart.test.mjs'], { encoding: 'utf8' });
           const u = process.resourceUsage();
           console.log(JSON.stringify({
             testExit: r.status,
             outputLines: r.stdout.split('\\n').length - 1,
             outputBytes: Buffer.byteLength(r.stdout),
             selfMaxRssKiB: u.maxRSS,
             selfMaxRssMib: Number((u.maxRSS / 1024).toFixed(2)),
             selfCpuSec: Number(((u.userCPUTime + u.systemCPUTime) / 1e6).toFixed(4)),
           }));`,
        ],
        { cwd: sampleDir, encoding: "utf8" },
      );
      const elapsedMs = Date.now() - start;
      console.log("6a. Sample fixture run:", child.stdout.trim(), "elapsedMs:", elapsedMs);
      console.log("6b. L0 defaults:", JSON.stringify({
        cpuSeconds: 600,
        rssMib: 1024,
        pids: 64,
        diskMib: 50,
        outputLines: 2000,
        outputBytes: 4194304,
      }));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
