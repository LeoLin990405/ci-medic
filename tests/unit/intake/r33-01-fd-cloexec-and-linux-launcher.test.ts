// R33-01: the final exec shim must set and verify FD_CLOEXEC on the ORIGINAL proof FD 9
// (never re-open /dev/fd/9), and a production launch that cannot verify it must refuse execve.
// The Linux launcher may only count RX+EOF as exec_started with genuine WORKER_EXEC_CONFIRMED
// target-exec proof, never from EOF or an exit code below 128 alone.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { removeReadOnlyTree, resetFixture } from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const NODE_BIN = (process as unknown as { execPath: string }).execPath;
const HELPER = join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs");
const LAUNCHER = join(REPO_ROOT, "src/intake/adapters/local-ci/launcher.mjs");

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

function rmSyncSafe(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

type LauncherFrame = { type?: string; pid?: number; exitCode?: number; signal?: number };

function parseFrames(ctrl: string): LauncherFrame[] {
  const out: LauncherFrame[] = [];
  for (const line of ctrl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      out.push(JSON.parse(trimmed) as LauncherFrame);
    } catch {
      // ignore partial frames
    }
  }
  return out;
}

async function runRealLauncher(
  tmp: string,
  prep: ReturnType<typeof prepareShopSnapshot>,
  mode: "clean" | "fast200" | "execfail" | "noconfirm" | "receiptfail",
): Promise<{ code: number | null; ctrl: string; stderr: string; frames: LauncherFrame[]; execStarted: LauncherFrame[] }> {
  const scriptPath = join(tmp, `fake-subreaper-${mode}.mjs`);
  const script = `#!${NODE_BIN}
import { closeSync, readFileSync, writeSync } from "node:fs";
const mode = ${JSON.stringify(mode)};
const frame = (s) => { try { writeSync(6, s + "\\n"); } catch {} };
const drain = (fd) => { try { readFileSync(fd); } catch {} };
frame("SUBREAPER_READY:" + process.pid + ":111");
drain(8);
frame("WORKER_PGID:" + process.pid);
frame("SUBREAPER_META:" + process.pid + ":111:" + process.pid + ":222");
drain(5);
if (mode === "execfail") {
  writeSync(4, "E:confinement exec failed");
  closeSync(4);
  closeSync(6);
  process.exit(127);
}
writeSync(4, "RX");
closeSync(4);
if (mode === "clean" || mode === "fast200") {
  frame("WORKER_EXEC_CONFIRMED");
  frame("REAP_CONFIRMED:token");
  closeSync(6);
  process.exit(mode === "fast200" ? 200 : 0);
}
if (mode === "receiptfail") frame("REAP_UNCONFIRMED:reap_receipt_failed:5");
closeSync(6);
process.exit(1);
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  const argv = [NODE_BIN, "-e", "process.exit(0)"];
  const cfg = {
    snapshotDir: prep.boundCopy,
    scratchDir: tmp,
    argv,
    expectedArgvSha256: requestHash(argv),
    expectedBaseTree: prep.scEntry.base_tree,
    scenarioId: "off-by-one",
    lockEntry: prep.shopEntry,
    env: { PATH: "/usr/bin:/bin", LANG: "C" },
    confinement: { kind: "linux-subreaper", command: scriptPath },
    trustedGitDir: "/usr/bin",
    hasScopeFd: false,
    hasReapReceiptFd: false,
  };
  return await new Promise((resolveFn) => {
    const child = spawn(NODE_BIN, [LAUNCHER], {
      cwd: "/",
      env: {
        PATH: "/usr/bin:/bin",
        LANG: "C",
        NODE_ENV: "test",
        HOME: tmp,
        TMPDIR: tmp,
      },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    let ctrl = "";
    let stderr = "";
    let sentRelease = false;
    let sentSub = false;
    let sentWorker = false;
    child.stdio[3]?.on("data", (chunk: Buffer) => {
      ctrl += chunk.toString("utf8");
      const frames = parseFrames(ctrl);
      if (!sentRelease && frames.some((f) => f.type === "ready")) {
        sentRelease = true;
        child.stdin.write("release\n");
      }
      if (!sentSub && frames.some((f) => f.type === "subreaper_ready")) {
        sentSub = true;
        // A complete 64-hex subreaper persistence token is required before GO.
        child.stdin.write(`subreaper_persisted:${"a".repeat(64)}\n`);
      }
      if (sentSub && !sentWorker && frames.some((f) => f.type === "worker_pgid")) {
        sentWorker = true;
        child.stdin.write("worker_persisted\n");
        child.stdin.end();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("close", (code) => {
      const frames = parseFrames(ctrl);
      resolveFn({
        code,
        ctrl,
        stderr,
        frames,
        execStarted: frames.filter((f) => f.type === "exec_started"),
      });
    });
    child.stdin.write(`${JSON.stringify(cfg)}\n`);
    setTimeout(() => {
      try {
        child.stdin.write("release\n");
      } catch {
        // ignore
      }
    }, 5_000).unref();
  });
}

async function subreaperSource(): Promise<string> {
  const mod = await import("../../../src/intake/adapters/local-ci/command-runner-factory.ts");
  return (mod as unknown as { LINUX_SUBREAPER_PY: string }).LINUX_SUBREAPER_PY;
}

function runSubreaperSelftest(source: string, env: Record<string, string>) {
  const tmp = mkdtempSync(join(tmpdir(), "cimedic-r33-01-py-"));
  try {
    return spawnSync("python3", ["-I", "-S", "-c", source], {
      env: { ...process.env, ...env },
      encoding: "utf8",
      cwd: tmp,
      timeout: 25_000,
    });
  } finally {
    rmSyncSafe(tmp);
  }
}

describe("R33-01 final shim FD_CLOEXEC and launcher start proof", () => {
  it("sets FD_CLOEXEC directly on the original proof fd and never re-opens /dev/fd", () => {
    const src = readFileSync(HELPER, "utf8");
    expect(src).not.toMatch(/openSync\(\s*`\/dev\/fd\//);
    expect(src).not.toContain('`/dev/fd/${fd}`');
    expect(src).toContain("F_SETFD");
    expect(src).toContain("F_GETFD");
    expect(src).toContain("FD_CLOEXEC");
  });

  it("production refuses execve when the requested proof fd 9 cannot be verified", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r33-01-prod-"));
    try {
      const dataDir = join(tmp, "data");
      const runId = `pre_r33_01_${Date.now()}`;
      const prep = prepareShopSnapshot(dataDir, runId);
      const sentinel = join(tmp, "must-not-run.txt");
      const argv = [NODE_BIN, "-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN")`];
      const result = await new Promise<{ code: number | null; fd3: string; fd4: string; stderr: string }>((resolveFn) => {
        const ch = spawn(NODE_BIN, [HELPER], {
          cwd: "/",
          env: {
            PATH: "/usr/bin:/bin",
            LANG: "C",
            NODE_ENV: "test",
            HOME: tmp,
            TMPDIR: tmp,
            CIMEDIC_TARGET_PROOF_FD: "9",
            CIMEDIC_EXEC_PROOF_FORCE_CLOEXEC_FAIL: "1",
          },
          stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe"],
        });
        let fd3 = "";
        let fd4 = "";
        let stderr = "";
        ch.stdio[3]?.on("data", (c: Buffer) => {
          fd3 += c.toString("utf8");
        });
        ch.stdio[4]?.on("data", (c: Buffer) => {
          fd4 += c.toString("utf8");
        });
        ch.stderr?.on("data", (c: Buffer) => {
          stderr += c.toString("utf8");
        });
        (ch.stdio[5] as NodeJS.WritableStream).write(
          `${JSON.stringify({
            argv,
            expectedArgvSha256: requestHash(argv),
            snapshotDir: prep.boundCopy,
            scratchDir: tmp,
            scenarioId: "off-by-one",
            lockEntry: prep.shopEntry,
            outsideProbeFile: null,
          })}\n`,
        );
        (ch.stdio[5] as NodeJS.WritableStream).end();
        ch.once("close", (code) => resolveFn({ code, fd3, fd4, stderr }));
      });
      expect(result.code, `fd3=${result.fd3} fd4=${result.fd4} stderr=${result.stderr}`).toBe(127);
      expect(result.fd4).toContain("E:proof-fd");
      expect(existsSync(sentinel), "the target must never run without verified FD_CLOEXEC").toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 25_000);

  it("a real socketpair proof fd 9 is CLOEXEC: EOF arrives while a long target still runs", async () => {
    const source = await subreaperSource();
    const ran = runSubreaperSelftest(source, {
      CIMEDIC_SUBREAPER_CLOEXEC_SELFTEST: "1",
      CIMEDIC_NODE: NODE_BIN,
      CIMEDIC_EXEC_HELPER: HELPER,
    });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    expect(ran.stdout).toContain("CLOEXEC_EOF alive");
  }, 25_000);

  it("the real Linux launcher never promotes RX+EOF+exit<128 without WORKER_EXEC_CONFIRMED", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r34-01-noconfirm-"));
    try {
      const dataDir = join(tmp, "data");
      const runId = `pre_r34_01_${Date.now()}`;
      const prep = prepareShopSnapshot(dataDir, runId);
      const result = await runRealLauncher(tmp, prep, "noconfirm");
      expect(result.execStarted.length, `ctrl=${result.ctrl}`).toBe(0);
      expect(result.ctrl).toContain('"type":"exec_failed"');
      expect(result.code).toBe(127);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 25_000);

  it("drives the real Linux launcher over FD 4 / FD 6 for clean exit, rapid exit 200, exec failure, and stop-after-notify with a failed receipt", async () => {
    const cases = [
      { mode: "clean", execStarted: 1, exitCode: 0, failed: false },
      { mode: "fast200", execStarted: 1, exitCode: 200, failed: false },
      { mode: "execfail", execStarted: 0, exitCode: 127, failed: true },
      { mode: "receiptfail", execStarted: 0, exitCode: 127, failed: true },
    ] as const;
    for (const c of cases) {
      const tmp = mkdtempSync(join(tmpdir(), `cimedic-r34-01-${c.mode}-`));
      try {
        const dataDir = join(tmp, "data");
        const runId = `pre_r34_01_${c.mode}_${Date.now()}`;
        const prep = prepareShopSnapshot(dataDir, runId);
        const result = await runRealLauncher(tmp, prep, c.mode);
        expect(result.execStarted.length, `${c.mode}: ctrl=${result.ctrl} stderr=${result.stderr}`).toBe(c.execStarted);
        if (c.execStarted === 1) {
          expect(result.execStarted[0]!.pid).toBeGreaterThan(0);
          const exited = result.frames.filter((f) => f.type === "target_exited");
          expect(exited.length, `${c.mode}: ${result.ctrl}`).toBe(1);
          expect(exited[0]!.exitCode).toBe(c.exitCode);
        } else {
          expect(result.frames.some((f) => f.type === "exec_failed" || f.type === "refused"), `${c.mode}: ${result.ctrl}`).toBe(true);
        }
        expect(result.frames.some((f) => f.type === "exec_started"), c.mode).toBe(c.execStarted === 1);
        expect(result.frames.some((f) => f.type === "exec_failed" || f.type === "refused"), c.mode).toBe(c.failed);
        expect(result.code).toBe(c.exitCode);
      } finally {
        removeReadOnlyTree(tmp);
      }
    }
  }, 60_000);

  it("keeps the top-level launcher close decision wired to the subreaper predicate (no RX-only fallback)", () => {
    const src = readFileSync(LAUNCHER, "utf8");
    expect(src).not.toMatch(/closeCode\s*<\s*128/);
    expect(src).not.toMatch(/childExitCode\s*<\s*128/);
    const closeIdx = src.indexOf('child.on("close"');
    expect(closeIdx).toBeGreaterThan(0);
    const closeBody = src.slice(closeIdx, closeIdx + 2500);
    expect(closeBody).toContain("linuxSubreaperCountsAsStarted");
    expect(closeBody).not.toContain("cleanClose");
  });
});
