// R25-02 Canon TDD (A1 #2 + A2 Imp #1): once writeExecHelperConfig() releases the target wrapper toward
// execve, a direct-child signal/abnormal exit that races ahead of exec_started confirmation is
// `exec_uncertain`, NOT a confirmed pre-exec failure. launcher.mjs MUST emit `pre_exec_confirmed:false`
// on such post-release exec_failed (and `true` only for pre-release / structured "E:" pre-exec errors),
// and command-runner-factory MUST gate `allowNoCustodyPreExecOnly` on that confirmation so a post-release
// exit WITHOUT custody reap proof returns `cleanup_unconfirmed` (retaining the recovery record) instead of
// a false `spawn_failed` cleanup pass. The custody consequence of `allowNoCustodyPreExecOnly:false`
// (linux-subreaper reap proof / unsandboxed fail-closed) is exercised by r8-02 / r10-05 / r14-03.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { removeReadOnlyTree, resetFixture } from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());
const LAUNCHER_PATH = join(REPO_ROOT, "src/intake/adapters/local-ci/launcher.mjs");
const NODE_BIN = (process as unknown as { execPath: string }).execPath;

function runLauncherWithWrapper(wrapperScript: string): { code: number | null; ctrl: string } {
  const tmp = mkdtempSync(join(tmpdir(), "cimedic-r25-02-launcher-"));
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
    const res = spawnSync(NODE_BIN, ["--input-type=module", "-e", driverCode], { encoding: "utf8", timeout: 12_000 });
    expect(res.status, `driver stderr=${res.stderr}`).toBe(0);
    return JSON.parse(res.stdout.trim()) as { code: number | null; ctrl: string };
  } finally {
    removeReadOnlyTree(tmp);
  }
}

describe("R25-02 post-release exec_uncertain requires full custody reap proof", () => {
  it("A1 #2: launcher emits pre_exec_confirmed:false when config is released and the wrapper dies abnormally before exec_started (no RX, no E:)", () => {
    // Wrapper drains the released config (FD 5) then kills itself with a signal BEFORE writing any RX.
    const wrapper = [
      'const fs = require("node:fs");',
      "try { const b = Buffer.alloc(4096); for (;;) { const n = fs.readSync(5, b, 0, 4096, null); if (n <= 0) break; } } catch (e) {}",
      'process.kill(process.pid, "SIGKILL");',
    ].join("\n");
    const { ctrl } = runLauncherWithWrapper(wrapper);
    expect(ctrl, `post-release abnormal exit must emit exec_failed; ctrl=${ctrl}`).toContain('"type":"exec_failed"');
    expect(ctrl, "post-release exec_uncertain MUST carry pre_exec_confirmed:false").toContain('"pre_exec_confirmed":false');
    expect(ctrl).not.toContain('"type":"exec_started"');
  }, 25_000);

  it("A2 Imp #1: launcher emits pre_exec_confirmed:true for a structured E: pre-exec error frame (no X)", () => {
    const wrapper = [
      'const fs = require("node:fs");',
      'fs.writeSync(4, "E:pre-exec verification failed");',
      "fs.closeSync(4);",
      "process.exit(1);",
    ].join("\n");
    const { ctrl } = runLauncherWithWrapper(wrapper);
    expect(ctrl, `structured E: must emit exec_failed; ctrl=${ctrl}`).toContain('"type":"exec_failed"');
    expect(ctrl, "structured E: pre-exec error MUST carry pre_exec_confirmed:true").toContain('"pre_exec_confirmed":true');
  }, 25_000);

  // R26-05 (A1 Imp #2 / A2 Imp #2): the source-grep factory assertion has been replaced by a REAL
  // behavioral factory test (tests/unit/intake/r26-05-post-release-cleanup-unconfirmed.test.ts) that
  // drives a crashing supervisor through the host CommandRunnerFactory and asserts `cleanup_unconfirmed`
  // plus a persisted pending-cleanup recovery record.

  it("R26-05 (A1 Imp #2 / A2 Imp #2): launcher drains the post-release exit notification after RX and emits exec_failed (pre_exec_confirmed:false), not exec_started", () => {
    // Wrapper writes "RX" to FD 4 then kills itself by signal: the FD 4 EOF (end) and the child exit
    // notification land in adjacent event-loop turns, so a single setImmediate can race ahead of the exit
    // notification and misclassify this post-release signal death as exec_started.
    const wrapper = [
      'const fs = require("node:fs");',
      "try { const b = Buffer.alloc(4096); for (;;) { const n = fs.readSync(5, b, 0, 4096, null); if (n <= 0) break; } } catch (e) {}",
      'fs.writeSync(4, "RX");',
      'process.kill(process.pid, "SIGKILL");',
    ].join("\n");
    const { ctrl } = runLauncherWithWrapper(wrapper);
    expect(ctrl, `post-release RX signal death must emit exec_failed; ctrl=${ctrl}`).toContain('"type":"exec_failed"');
    expect(ctrl, "post-release RX signal death MUST carry pre_exec_confirmed:false").toContain(
      '"pre_exec_confirmed":false',
    );
    expect(ctrl).not.toContain('"type":"exec_started"');
  }, 25_000);
});
