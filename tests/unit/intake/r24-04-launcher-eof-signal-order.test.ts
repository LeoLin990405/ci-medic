// R24-04 Canon TDD (A2 Imp #2): when FD 4 sees "RX" + EOF while the child has not yet been reaped,
// launcher.mjs MUST defer emitExecStartedOnce across one turn (setImmediate) and re-check
// !failureReported && childExitSignal === null so a pre-exec signal kill whose pipe `end` races one
// tick ahead of child.on("exit") never falsely emits exec_started. Normal runs still emit cleanly.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { removeReadOnlyTree, resetFixture } from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());
const LAUNCHER_PATH = join(REPO_ROOT, "src/intake/adapters/local-ci/launcher.mjs");
const NODE_BIN = (process as unknown as { execPath: string }).execPath;

describe("R24-04 launcher FD4 EOF-vs-signal-exit ordering", () => {
  it("A2 Imp #2: the RX+EOF branch drains a bounded number of turns and re-checks childExitSignal before emitting exec_started", () => {
    const src = readFileSync(LAUNCHER_PATH, "utf8");
    const endIdx = src.indexOf('execStatus.on("end"');
    expect(endIdx, "execStatus end handler must exist").toBeGreaterThan(0);
    // R27-05: the drain now also re-checks WORKER_SIGNAL (FD 6) death evidence and waits for the
    // signal-pipe EOF deterministically on the subreaper path, so the inspected window is wider.
    const segment = src.slice(endIdx, endIdx + 5000);
    expect(segment, "RX+EOF emission must be deferred across event-loop turns").toContain("setImmediate");
    // R28-04: the decide callback re-checks death evidence (childExitSignal/workerExitSignal) and
    // requires positive exec proof or a clean non-signal exit before emitting exec_started.
    expect(segment, "the decide path must carry childExitSignal death evidence").toMatch(/childExitSignal,/);
    expect(segment, "the decide path must carry WORKER_SIGNAL death evidence").toMatch(/workerExitSignal,/);
    expect(
      src,
      "launcher must reject a non-null childExitSignal before counting the run as started",
    ).toContain("state.childExitSignal !== null");
    expect(
      src,
      "launcher must reject a non-null WORKER_SIGNAL before counting the run as started",
    ).toContain("state.workerExitSignal !== null");
    expect(segment, "R28-04: positive exec proof (WORKER_EXEC_CONFIRMED) confirms exec_started").toContain(
      "workerExecConfirmed",
    );
    expect(segment, "R27-05: subreaper path must drain the FD6 signal pipe to EOF deterministically").toContain(
      'reapStatus?.once("end"',
    );
  });

  it("A2 Imp #2: a normal RX+EOF run still emits exec_started and target_exited cleanly", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r24-04-launcher-"));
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
      const rxScript = 'require("node:fs").writeSync(4,"RX");require("node:fs").closeSync(4);process.exit(0);';
      const cfgPayload = {
        snapshotDir: snap.dir,
        scratchDir,
        argv: targetArgv,
        expectedArgvSha256: requestHash(targetArgv),
        expectedBaseTree: scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shopEntry,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        confinement: { kind: "custom", command: NODE_BIN, args: ["-e", rxScript] },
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
        timeout: 12_000,
      });
      expect(res.status, `driver stderr=${res.stderr}`).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as { code: number; ctrl: string };
      expect(parsed.ctrl, "normal run must emit exec_started").toContain('"type":"exec_started"');
      expect(parsed.ctrl).toContain('"type":"target_exited"');
      expect(parsed.code, `launcher must exit 0; ctrl=${parsed.ctrl}`).toBe(0);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 25_000);
});