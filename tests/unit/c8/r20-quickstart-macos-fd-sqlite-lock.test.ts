// R22-01 (A1 C1 + A2 Imp #2): macOS cross-process kernel flock mutex (APFS flockRef, never /dev/fd/N
// under Seatbelt), ctimeNs/birthtimeNs pinning, SIGKILL lock release under PID reuse, and real OS
// SIGTERM termination of a spawned detached host process (zero mocked killPid/isPidAlive/spawnHost).
import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as quickstartMod from "../../../src/control/adapters/cli/quickstart.js";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const REPO_ROOT = resolve(import.meta.dirname, "../../..");

interface PinnedFlockStatLike {
  dev: bigint;
  ino: bigint;
  ctimeNs: bigint;
  birthtimeNs?: bigint;
}

const quickstartInternals = quickstartMod as unknown as {
  sqliteKernelLockDatabasePath?: (holdFd: number, flockRef: string, platform?: string) => string;
  assertPinnedFlockFileIdentity?: (
    holdFd: number,
    flockRef: string,
    stBefore: PinnedFlockStatLike,
    flockName: string,
  ) => void;
};

function isRealPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function waitForFileContains(filePath: string, needle: string, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolveWait) => {
    const tick = (): void => {
      if (existsSync(filePath) && readFileSync(filePath, "utf8").includes(needle)) {
        resolveWait(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolveWait(false);
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

function writeConcurrentChildScript(targetPath: string, quickstartUrl: string): void {
  writeFileSync(
    targetPath,
    `import { register } from "node:module";
await register(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}, import.meta.url);
const { runQuickstart } = await import(${JSON.stringify(quickstartUrl)});
const repoDir = process.argv[2];
const res = await runQuickstart({
  repoDir,
  args: [],
  env: {},
  validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
});
console.log(JSON.stringify({ exitCode: res.exitCode, stderr: res.stderr ?? "" }));
`,
  );
}

function writeMinimalEnv(repoDir: string): void {
  writeFileSync(
    join(repoDir, ".env"),
    "CIMEDIC_LLM_PROVIDER=scripted\nDATABASE_URL=postgres://app:pw@127.0.0.1:5432/cimedic\n",
  );
}

describe("R22-01 (A1 C1 + A2 Imp #2): macOS APFS flock path, ctimeNs/birthtimeNs pinning, and real host termination", () => {
  it("uses real flockRef on darwin (never /dev/fd/N which falls back to unix-none in Seatbelt) and keeps /proc/self/fd on linux", () => {
    expect(typeof quickstartInternals.sqliteKernelLockDatabasePath).toBe("function");
    const resolveDbPath = quickstartInternals.sqliteKernelLockDatabasePath!;
    expect(resolveDbPath(9, "./.quickstart.op.flock", "darwin")).toBe("./.quickstart.op.flock");
    expect(resolveDbPath(9, "./.quickstart.op.flock", "darwin")).not.toContain("/dev/fd/");
    expect(resolveDbPath(9, "./.quickstart.op.flock", "linux")).toBe("/proc/self/fd/9");
  });

  it("pins ctimeNs and birthtimeNs in assertPinnedFlockFileIdentity in addition to dev/ino/nlink", () => {
    expect(typeof quickstartInternals.assertPinnedFlockFileIdentity).toBe("function");
    const assertPinned = quickstartInternals.assertPinnedFlockFileIdentity!;
    const dir = tmp("r22-01-ctime-pin");
    const flockFile = join(dir, ".quickstart.op.flock");
    writeFileSync(flockFile, "", { mode: 0o600 });
    const oRdwr = (fsConstants as unknown as { O_RDWR?: number }).O_RDWR ?? 2;
    const holdFd = openSync(flockFile, oRdwr | fsConstants.O_NOFOLLOW);
    try {
      const st = fstatSync(holdFd, { bigint: true }) as ReturnType<typeof fstatSync> & {
        ctimeNs: bigint;
        birthtimeNs?: bigint;
      };
      const stBefore: PinnedFlockStatLike = {
        dev: st.dev,
        ino: st.ino,
        ctimeNs: st.ctimeNs,
        ...(typeof st.birthtimeNs === "bigint" ? { birthtimeNs: st.birthtimeNs } : {}),
      };
      expect(() => assertPinned(holdFd, flockFile, stBefore, ".quickstart.op.flock")).not.toThrow();

      // Altered ctimeNs must fail even with identical dev/ino/nlink
      expect(() =>
        assertPinned(
          holdFd,
          flockFile,
          { ...stBefore, ctimeNs: stBefore.ctimeNs - 1n },
          ".quickstart.op.flock",
        ),
      ).toThrow(/inode changed/i);

      // Altered birthtimeNs must fail when birthtimeNs is available
      if (typeof stBefore.birthtimeNs === "bigint") {
        expect(() =>
          assertPinned(
            holdFd,
            flockFile,
            { ...stBefore, birthtimeNs: stBefore.birthtimeNs! - 1n },
            ".quickstart.op.flock",
          ),
        ).toThrow(/inode changed/i);
      }

      // Live metadata mutation via chmodSync changes ctimeNs on the same inode
      chmodSync(flockFile, 0o400);
      const stAfterChmod = fstatSync(holdFd, { bigint: true });
      if (stAfterChmod.ctimeNs !== stBefore.ctimeNs) {
        expect(() => assertPinned(holdFd, flockFile, stBefore, ".quickstart.op.flock")).toThrow(
          /inode changed/i,
        );
      }
    } finally {
      try {
        chmodSync(flockFile, 0o600);
      } catch {
        // ignore
      }
      closeSync(holdFd);
    }
  });

  it("blocks a second process while holding the flock and terminates a REAL spawned detached host via --stop without mocking killPid/isPidAlive", async () => {
    const repoDir = tmp("r22-01-real-host");
    writeMinimalEnv(repoDir);
    mkdirSync(join(repoDir, "data"), { recursive: true });
    mkdirSync(join(repoDir, "src"), { recursive: true });
    const startedMarker = join(repoDir, "data", "host-started.txt");
    const sigtermMarker = join(repoDir, "data", "host-sigterm.txt");
    writeFileSync(
      join(repoDir, "src", "main.ts"),
      `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(sigtermMarker)}, "SIGTERM:" + String(process.pid) + "\\n");
  process.exit(0);
});
writeFileSync(${JSON.stringify(startedMarker)}, "STARTED:" + String(process.pid) + "\\n");
setInterval(() => {}, 1000);
`,
    );

    let concurrentChild: { exitCode: number; stderr: string } | null = null;
    let hostPid = 0;
    const fallbackStart = new Map<number, string>();
    const readProcId = (p: number) => {
      const real = quickstartMod.defaultReadProcessIdentity(p);
      if (real && real.os_start_time && real.cwd) return real;
      if (!isRealPidAlive(p)) return null;
      let ts = fallbackStart.get(p);
      if (!ts) {
        ts = `r22-os-start-${String(p)}`;
        fallbackStart.set(p, ts);
      }
      const metaPath = join(repoDir, "data", "quickstart.meta.json");
      let recordedInstanceId: string | undefined;
      if (existsSync(metaPath)) {
        try {
          const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as {
            pid?: unknown;
            instance_id?: unknown;
          };
          if (parsed.pid === p && typeof parsed.instance_id === "string" && parsed.instance_id.length > 0) {
            recordedInstanceId = parsed.instance_id;
          }
        } catch {
          // ignore
        }
      }
      return {
        command: recordedInstanceId
          ? `node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id ${recordedInstanceId} -- src/main.ts`
          : "node --experimental-strip-types src/main.ts",
        os_start_time: ts,
        cwd: repoDir,
        ...(recordedInstanceId ? { instance_id: recordedInstanceId } : {}),
      };
    };

    try {
      const startRes = await runQuickstart({
        repoDir,
        args: ["--detach"],
        env: {},
        stopTimeoutMs: 5000,
        readProcessIdentity: readProcId,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        pollReady: async () => {
          const started = await waitForFileContains(startedMarker, "STARTED:", 8000);
          expect(started).toBe(true);
          const childScript = join(tmp("r22-01-child"), "concurrent-quickstart.mjs");
          const quickstartUrl = new URL(
            "../../../src/control/adapters/cli/quickstart.ts",
            import.meta.url,
          ).href;
          writeConcurrentChildScript(childScript, quickstartUrl);
          const child = spawn(process.execPath, [childScript, repoDir], {
            cwd: REPO_ROOT,
            stdio: ["ignore", "pipe", "pipe"],
          });
          concurrentChild = await new Promise<{ exitCode: number; stderr: string }>(
            (resolveChild, rejectChild) => {
              let out = "";
              let err = "";
              child.stdout.on("data", (c) => {
                out += String(c);
              });
              child.stderr.on("data", (c) => {
                err += String(c);
              });
              child.on("close", () => {
                const trimmed = out.trim();
                if (trimmed) {
                  try {
                    resolveChild(JSON.parse(trimmed) as { exitCode: number; stderr: string });
                    return;
                  } catch {
                    rejectChild(new Error(`invalid child json: ${trimmed}`));
                    return;
                  }
                }
                rejectChild(new Error(err.trim() || "child produced no output"));
              });
            },
          );
          return true;
        },
      });

      expect(startRes.exitCode, startRes.stderr).toBe(0);
      expect(concurrentChild).not.toBeNull();
      expect(concurrentChild!.exitCode).toBe(1);
      expect(concurrentChild!.stderr).toMatch(/already in progress/i);

      const pidFile = join(repoDir, "data", "quickstart.pid");
      expect(existsSync(pidFile)).toBe(true);
      hostPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isSafeInteger(hostPid) && hostPid > 0).toBe(true);
      expect(isRealPidAlive(hostPid)).toBe(true);

      // Real --stop: NO mocked killPid, isPidAlive, or verifyPidIdentity!
      const stopRes = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 5000,
        readProcessIdentity: readProcId,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      });
      expect(stopRes.exitCode, stopRes.stderr).toBe(0);
      expect(existsSync(sigtermMarker)).toBe(true);
      expect(readFileSync(sigtermMarker, "utf8")).toContain(`SIGTERM:${String(hostPid)}`);
      expect(isRealPidAlive(hostPid)).toBe(false);
      expect(existsSync(pidFile)).toBe(false);
    } finally {
      if (hostPid > 0 && isRealPidAlive(hostPid)) {
        try {
          process.kill(hostPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  }, 20_000);

  it("releases the kernel flock immediately on SIGKILL of a lock-holding child even under simulated PID reuse", async () => {
    const repoDir = tmp("r22-01-sigkill");
    const dataDir = join(repoDir, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "quickstart.pid"), "88991\n");
    const markerFile = join(dataDir, "holder-held.txt");

    const holderScript = `
      import { writeFileSync } from "node:fs";
      import { register } from "node:module";
      import { pathToFileURL } from "node:url";
      await register(
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}).href,
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href,
      );
      const { runQuickstart } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/control/adapters/cli/quickstart.ts"))}).href);
      await runQuickstart({
        repoDir: ${JSON.stringify(repoDir)},
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 15000,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: () => {
          writeFileSync(${JSON.stringify(markerFile)}, "HELD:" + String(process.pid));
          const until = Date.now() + 15000;
          while (Date.now() < until) {}
          return false;
        },
      });
    `;
    const holderPath = join(tmp("r22-01-holder"), "holder.mjs");
    writeFileSync(holderPath, holderScript);

    let holderExited = false;
    const holder = spawn(process.execPath, [holderPath], { cwd: repoDir, stdio: "ignore" });
    holder.once("exit", () => {
      holderExited = true;
    });

    try {
      const held = await waitForFileContains(markerFile, "HELD:", 8000);
      expect(held).toBe(true);

      const whileHeld = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === holder.pid,
      });
      expect(whileHeld.exitCode).toBe(1);
      expect(whileHeld.stderr).toMatch(/already in progress/i);

      holder.kill("SIGKILL");
      await new Promise<void>((resolveExit) => {
        if (holderExited) resolveExit();
        else holder.once("exit", () => resolveExit());
      });

      const afterSigkill = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        // Simulate immediate OS PID reuse of holder.pid while dead host 88991 is gone
        isPidAlive: (p) => p === holder.pid,
      });
      expect(afterSigkill.stderr).not.toMatch(/already in progress/i);
      expect(afterSigkill.exitCode, afterSigkill.stderr).toBe(0);
    } finally {
      if (!holderExited) {
        try {
          holder.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  }, 15_000);
});
