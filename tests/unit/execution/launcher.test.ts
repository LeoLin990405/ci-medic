// D3 unit tests: launcher two-stage start, process group reaping, stop/shorten-grace,
// parent-pipe EOF, wallclock, L0 disk/output limits, chaos overlap probe, and Seatbelt policy.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const SEATBELT_MOD = "src/execution/adapters/sandbox/seatbelt.ts";
const LAUNCHER_CLIENT_MOD = "src/execution/adapters/process/launcher-client.ts";
const LIFECYCLE_MOD = "src/execution/adapters/lifecycle/recorder.ts";

interface LauncherSession {
  readonly launcherPid: number;
  readonly launcherStart: string;
  readonly pgidA: number;
  readonly pgidB: () => number | null;
  release(): Promise<{ pgid: number; leaderPid: number; leaderStart: string }>;
  abort(): Promise<void>;
  stop(graceMs: number): Promise<void>;
  shortenGrace(graceMs: number): Promise<void>;
  wait(): Promise<{
    exitCode: number | null;
    signal: string | null;
    wallclockTimedOut?: boolean;
    l0Exceeded?: { resource: string; observed: number; threshold: number };
    overlapDetected?: boolean;
  }>;
  killLauncherHard(): void;
  closeParentPipe(): void;
}

type StartLauncherFn = (opts: {
  dataDir: string;
  metaDir: string;
  treeDir: string;
  tempDir: string;
  goalId: string;
  taskId: string;
  outboxId: string;
  role: "worker" | "review";
  command: string;
  args: readonly string[];
  env?: Record<string, string>;
  workerTimeoutMs?: number;
  l0Config?: { diskMib?: number; outputLines?: number; outputBytes?: number };
  chaosProbe?: boolean;
  useSeatbelt?: boolean;
  onOutput?: (chunk: { stream: "stdout" | "stderr"; chunk: Uint8Array }) => void;
}) => Promise<LauncherSession>;

const tmpDirs: string[] = [];
function makeTmpWorkspace(): { dataDir: string; rootDir: string; treeDir: string; metaDir: string; tempDir: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-d3-lnch-")));
  tmpDirs.push(base);
  const dataDir = path.join(base, "data");
  const rootDir = path.join(dataDir, "workspaces", "t_d3");
  const treeDir = path.join(rootDir, "tree");
  const metaDir = path.join(rootDir, ".cimedic", "cmd_d3");
  const tempDir = path.join(rootDir, "tmp");
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { dataDir, rootDir, treeDir, metaDir, tempDir };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Launcher & Seatbelt (D3)", () => {
  it("builds a macOS Seatbelt policy restricting file-write* to treeDir, tempDir, and probe lock", async () => {
    const buildSeatbeltPolicy = await importOrFail<
      (p: { treeDir: string; tempDir: string; probeLockPath: string }) => string
    >(SEATBELT_MOD, "buildSeatbeltPolicy");
    const probeSeatbelt = await importOrFail<() => "seatbelt" | "none">(SEATBELT_MOD, "probeSeatbelt");

    const policy = buildSeatbeltPolicy({
      treeDir: "/tmp/ws/tree",
      tempDir: "/tmp/ws/tmp",
      probeLockPath: "/tmp/probe/t1.lock",
    });
    expect(policy).toContain("(deny file-write*)");
    expect(policy).toContain('(subpath "/tmp/ws/tree")');
    expect(policy).toContain('(subpath "/tmp/ws/tmp")');
    expect(policy).toContain('(literal "/tmp/probe/t1.lock")');

    const probed = probeSeatbelt();
    expect(["seatbelt", "none"]).toContain(probed);
  });

  it("performs two-stage launch: writes launcher.json before ready, worker.pid before exec, and logs lifecycle", async () => {
    const startLauncher = await importOrFail<StartLauncherFn>(LAUNCHER_CLIENT_MOD, "startLauncher");
    const readLifecycleFromDir = await importOrFail<
      (dataDir: string, goalId: string, opts?: { task_id?: string }) => Array<{ kind: string; source: string; pgid: number | null }>
    >(LIFECYCLE_MOD, "readLifecycleFromDir");

    const ws = makeTmpWorkspace();
    const markerFile = path.join(ws.treeDir, "ran.txt");
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_d3_1",
      taskId: "t_d3",
      outboxId: "cmd_d3",
      role: "worker",
      command: process.execPath,
      args: [
        "-e",
        `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(markerFile)}, process.env.CIMEDIC_OUTBOX_ID || ""); console.log("hello-worker");`,
      ],
    });

    // Before release: launcher.json exists, worker.pid does NOT exist, child has NOT run
    expect(fs.existsSync(path.join(ws.metaDir, "launcher.json"))).toBe(true);
    expect(fs.existsSync(path.join(ws.metaDir, "worker.pid"))).toBe(false);
    expect(fs.existsSync(markerFile)).toBe(false);

    const chunks: string[] = [];
    const started = await session.release();
    expect(started.pgid).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(ws.metaDir, "worker.pid"))).toBe(true);

    const exited = await session.wait();
    expect(exited.exitCode).toBe(0);
    expect(fs.readFileSync(markerFile, "utf8")).toBe("cmd_d3");
    void chunks;

    const rows = readLifecycleFromDir(ws.dataDir, "g_d3_1", { task_id: "t_d3" });
    expect(rows.map((r) => `${r.kind}:${r.source}`)).toEqual([
      "notified:supervisor",
      "start:undefined",
      "exit:process",
      "exit:supervisor",
    ]);
  });

  it("aborting before release leaves zero start lifecycle rows and never executes the child", async () => {
    const startLauncher = await importOrFail<StartLauncherFn>(LAUNCHER_CLIENT_MOD, "startLauncher");
    const readLifecycleFromDir = await importOrFail<
      (dataDir: string, goalId: string) => Array<{ kind: string }>
    >(LIFECYCLE_MOD, "readLifecycleFromDir");

    const ws = makeTmpWorkspace();
    const markerFile = path.join(ws.treeDir, "should-not-exist.txt");
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_d3_abort",
      taskId: "t_d3",
      outboxId: "cmd_d3_abort",
      role: "worker",
      command: process.execPath,
      args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "oops");`],
    });

    await session.abort();
    const res = await session.wait();
    expect(res.exitCode).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(false);
    const rows = readLifecycleFromDir(ws.dataDir, "g_d3_abort");
    expect(rows.filter((r) => r.kind === "start")).toHaveLength(0);
  });

  it("stops a SIGTERM-ignoring worker via grace escalation and supports shortening active grace", async () => {
    const startLauncher = await importOrFail<StartLauncherFn>(LAUNCHER_CLIENT_MOD, "startLauncher");
    const readLifecycleFromDir = await importOrFail<
      (dataDir: string, goalId: string) => Array<{ kind: string; signal?: string | null; monotonic_ms: number }>
    >(LIFECYCLE_MOD, "readLifecycleFromDir");

    const ws = makeTmpWorkspace();
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => {
      readyResolve = r;
    });
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_d3_grace",
      taskId: "t_d3",
      outboxId: "cmd_d3_grace",
      role: "worker",
      command: process.execPath,
      args: ["-e", 'process.on("SIGTERM", () => {}); process.stdout.write("READY\\n"); setInterval(() => {}, 1000);'],
      onOutput: (chunk) => {
        if (Buffer.from(chunk.chunk).toString("utf8").includes("READY")) {
          readyResolve();
        }
      },
    });
    await session.release();
    // Wait deterministically for child to register SIGTERM handler before sending stop()
    await Promise.race([readyPromise, new Promise<void>((r) => setTimeout(r, 3000))]);

    const t0 = Date.now();
    await session.stop(5000);
    await new Promise((r) => setTimeout(r, 150));
    await session.shortenGrace(250);
    await session.wait();
    const elapsed = Date.now() - t0;

    // Must complete well under the original 5000 ms grace
    expect(elapsed).toBeLessThan(2000);

    const rows = readLifecycleFromDir(ws.dataDir, "g_d3_grace");
    const signals = rows.filter((r) => r.kind === "signal").map((r) => r.signal);
    expect(signals).toContain("SIGTERM");
    expect(signals).toContain("SIGKILL");
  });

  it("C6-TR-09a: reaps lingering background child in group B on main exit before sentinel is written", async () => {
    const startLauncher = await importOrFail<StartLauncherFn>(LAUNCHER_CLIENT_MOD, "startLauncher");
    const ws = makeTmpWorkspace();
    const sentinel = path.join(ws.treeDir, "bg-sentinel.txt");
    const bgCode = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "bad"), 600);`;
    const childCode = `
      const { spawn } = require("node:child_process");
      spawn(process.execPath, ["-e", ${JSON.stringify(bgCode)}], { stdio: "ignore" });
      process.exit(0);
    `;
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_d3_bg",
      taskId: "t_d3",
      outboxId: "cmd_d3_bg",
      role: "worker",
      command: process.execPath,
      args: ["-e", childCode],
    });
    await session.release();
    const res = await session.wait();
    expect(res.exitCode).toBe(0);

    // Wait past the background child's 600 ms timer to prove it was killed
    await new Promise((r) => setTimeout(r, 750));
    expect(fs.existsSync(sentinel)).toBe(false);
  });

  it("C6-TR-10a [g]: closing parent pipe kills group B within 1 second", async () => {
    const startLauncher = await importOrFail<StartLauncherFn>(LAUNCHER_CLIENT_MOD, "startLauncher");
    const ws = makeTmpWorkspace();
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_d3_eof",
      taskId: "t_d3",
      outboxId: "cmd_d3_eof",
      role: "worker",
      command: process.execPath,
      args: ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
    });
    const { pgid } = await session.release();
    await new Promise((r) => setTimeout(r, 100));

    const t0 = Date.now();
    session.closeParentPipe();
    await session.wait();
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1000);

    // Verify kernel confirms process group is gone
    let alive = true;
    try {
      process.kill(-pgid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  it("enforces wallclock timeout, L0 disk limit, and L0 output line limit within 1 second", async () => {
    const startLauncher = await importOrFail<StartLauncherFn>(LAUNCHER_CLIENT_MOD, "startLauncher");

    // 1. Wallclock timeout
    const ws1 = makeTmpWorkspace();
    const s1 = await startLauncher({
      dataDir: ws1.dataDir,
      metaDir: ws1.metaDir,
      treeDir: ws1.treeDir,
      tempDir: ws1.tempDir,
      goalId: "g_d3_wc",
      taskId: "t_d3",
      outboxId: "cmd_d3_wc",
      role: "worker",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      workerTimeoutMs: 300,
    });
    await s1.release();
    const t0 = Date.now();
    const r1 = await s1.wait();
    expect(r1.wallclockTimedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1300);

    // 2. L0 disk limit (write 2 MiB with diskMib limit 1 MiB)
    const ws2 = makeTmpWorkspace();
    const s2 = await startLauncher({
      dataDir: ws2.dataDir,
      metaDir: ws2.metaDir,
      treeDir: ws2.treeDir,
      tempDir: ws2.tempDir,
      goalId: "g_d3_disk",
      taskId: "t_d3",
      outboxId: "cmd_d3_disk",
      role: "worker",
      command: process.execPath,
      args: [
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(path.join(ws2.treeDir, "big.bin"))}, Buffer.alloc(2 * 1024 * 1024, 65)); setInterval(() => {}, 1000);`,
      ],
      l0Config: { diskMib: 1 },
    });
    await s2.release();
    const r2 = await s2.wait();
    expect(r2.l0Exceeded?.resource).toBe("disk");

    // 3. L0 output line limit (emit 100 lines with limit 20)
    const ws3 = makeTmpWorkspace();
    const s3 = await startLauncher({
      dataDir: ws3.dataDir,
      metaDir: ws3.metaDir,
      treeDir: ws3.treeDir,
      tempDir: ws3.tempDir,
      goalId: "g_d3_out",
      taskId: "t_d3",
      outboxId: "cmd_d3_out",
      role: "worker",
      command: process.execPath,
      args: ["-e", "for (let i = 0; i < 200; i++) console.log('line-' + i); setInterval(() => {}, 1000);"],
      l0Config: { outputLines: 20 },
    });
    await s3.release();
    const r3 = await s3.wait();
    expect(r3.l0Exceeded?.resource).toBe("output");
  }, 15_000);

  it("C6-TR-12a: chaos overlap probe detects concurrent second launcher and writes OVERLAP-<task_id>-<pid>", async () => {
    const startLauncher = await importOrFail<StartLauncherFn>(LAUNCHER_CLIENT_MOD, "startLauncher");
    const ws = makeTmpWorkspace();

    const first = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_d3_ov",
      taskId: "t_overlap",
      outboxId: "cmd_ov_1",
      role: "worker",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      chaosProbe: true,
    });
    await first.release();

    // Force a second concurrent launcher directly for the same taskId
    const secondMeta = path.join(ws.rootDir, ".cimedic", "cmd_ov_2");
    fs.mkdirSync(secondMeta, { recursive: true });
    const launcherPath = path.resolve("src/execution/launcher.js");
    const secondProc = spawn(process.execPath, [launcherPath, "--outbox", "cmd_ov_2", "--marker", "cimedic-run-cmd_ov_2"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    secondProc.stdin.write(
      JSON.stringify({
        type: "init",
        dataDir: ws.dataDir,
        metaDir: secondMeta,
        treeDir: ws.treeDir,
        tempDir: ws.tempDir,
        goalId: "g_d3_ov",
        taskId: "t_overlap",
        outboxId: "cmd_ov_2",
        role: "worker",
        command: process.execPath,
        args: ["-e", "console.log('second')"],
        chaosProbe: true,
      }) + "\n",
    );
    const secondCode = await new Promise<number | null>((resolve) => secondProc.once("exit", resolve));
    expect(secondCode).toBe(99);

    const probeFiles = fs.readdirSync(path.join(ws.dataDir, "probe"));
    expect(probeFiles.some((f) => f.startsWith("OVERLAP-t_overlap-"))).toBe(true);

    await first.stop(100);
    await first.wait();
  });
});
