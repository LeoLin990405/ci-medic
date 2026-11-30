// R10-04 (A1 #5, #6 / A2 #3) Canon TDD reproduction tests:
// 1. `onboarding-check.ts` orphan scan MUST resolve `lsof` via trusted system directories with minimal env
//    — NEVER invoking a PATH-shadowed `lsof` binary or leaking caller environment secrets.
// 2. When `supervisor-hosts.jsonl` already discovered a verified live host PID and the supplementary `lsof`
//    scan fails/times out, `onboarding-check.ts` MUST STILL stop the discovered live host while preserving
//    non-zero unconfirmed-cleanup failure status.
// 3. Standalone `quickstart --stop` MUST escalate from `SIGTERM` -> bounded grace wait -> re-verify live
//    host identity -> `SIGKILL` -> confirm exit before clearing pid/meta state, and MUST refuse `SIGKILL`
//    if live process identity changed before escalation.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runOnboardingCheck } from "../../../src/control/adapters/cli/onboarding-check.js";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

async function spawnReadyChild(code: string): Promise<{ pid: number; killHard: () => void }> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["-e", code], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;
    if (!pid) {
      reject(new Error("failed to spawn helper child"));
      return;
    }
    const killHard = (): void => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    };
    const timer = setTimeout(() => {
      killHard();
      reject(new Error("helper child did not emit READY in time"));
    }, 3000);
    let buf = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (buf.includes("READY")) {
        clearTimeout(timer);
        resolvePromise({ pid, killHard });
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("R10-04 (A1 #5, #6 / A2 #3): trusted onboarding lsof, partial-discovery host stop & quickstart --stop escalation", () => {
  it("never invokes a PATH-shadowed lsof binary or leaks parent secrets during onboarding-check orphan scan", async () => {
    const fakeBin = tmp("r10-04-fake-bin");
    const markerFile = join(fakeBin, "lsof-invoked.json");
    const fakeLsof = join(fakeBin, "lsof");
    const secretToken = "r10-04-parent-env-secret-must-not-leak";
    writeFileSync(
      fakeLsof,
      `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ invoked: true, secret: process.env.R10_04_PARENT_SECRET || "" }));
process.exit(0);
`,
    );
    chmodSync(fakeLsof, 0o755);

    const prevPath = process.env["PATH"];
    const prevSecret = process.env["R10_04_PARENT_SECRET"];
    process.env["PATH"] = `${fakeBin}:${prevPath ?? ""}`;
    process.env["R10_04_PARENT_SECRET"] = secretToken;
    try {
      await runOnboardingCheck({
        repoDir: REPO_ROOT,
        offline: false,
        keyEnvName: "ANTHROPIC_API_KEY",
        keyEnvValue: "sk-ant-r10-04-test",
        cloneRepo: (_src, dst) => {
          mkdirSync(dst, { recursive: true });
        },
        execScript: async () => ({
          exitCode: 0,
          stdout: "ok\n",
          stderr: "",
          timedOut: false,
          sigint: false,
          groupExited: true,
        }),
        cleanupCompose: () => ({ status: 0, stderr: "" }),
      });
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      if (prevSecret === undefined) delete process.env["R10_04_PARENT_SECRET"];
      else process.env["R10_04_PARENT_SECRET"] = prevSecret;
    }

    expect(existsSync(markerFile)).toBe(false);
  });

  it("still stops verified live hosts already discovered in supervisor-hosts.jsonl when supplementary lsof scan fails or times out, while keeping cleanup unconfirmed", async () => {
    const child = await spawnReadyChild("process.stdout.write('READY\\n'); setInterval(() => {}, 60000);");
    const instanceId = "inst-r10-04-partial-scan";
    const startTime = "Sat Nov 28 13:05:00 2026";
    let capturedCloneDir = "";
    try {
      const res = await runOnboardingCheck({
        repoDir: REPO_ROOT,
        offline: false,
        keyEnvName: "ANTHROPIC_API_KEY",
        keyEnvValue: "sk-ant-r10-04-partial",
        cloneRepo: (_src, dst) => {
          mkdirSync(dst, { recursive: true });
          capturedCloneDir = realpathSync(dst);
        },
        execScript: async ({ cwd, env }) => {
          const supPath = env["CIMEDIC_SUPERVISOR_HOST_RECORD"];
          if (typeof supPath === "string" && supPath.length > 0) {
            writeFileSync(
              supPath,
              `${JSON.stringify({
                pid: child.pid,
                cwd: realpathSync(cwd),
                os_start_time: startTime,
                instance_id: instanceId,
              })}\n`,
            );
          }
          return {
            exitCode: 1,
            stdout: "",
            stderr: "script failed before pidfile was published\n",
            timedOut: false,
            sigint: false,
            groupExited: true,
          };
        },
        readProcessIdentity: (pid) =>
          pid === child.pid
            ? {
                command: `node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id ${instanceId} -- src/main.ts`,
                os_start_time: startTime,
                cwd: capturedCloneDir,
                instance_id: instanceId,
              }
            : null,
        runOrphanScanCmd: () => ({
          status: null,
          stdout: "",
          stderr: "",
          error: new Error("simulated lsof timeout"),
        }),
        cleanupCompose: () => ({ status: 0, stderr: "" }),
      });

      // CRITICAL: The verified supervisor host MUST have been stopped even though supplementary lsof failed!
      expect(isAlive(child.pid)).toBe(false);
      // CRITICAL: Overall cleanup MUST still report unconfirmed because supplementary lsof scan failed!
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toMatch(/orphan host discovery|lsof timeout/i);
    } finally {
      child.killHard();
    }
  });

  it("escalates standalone quickstart --stop from SIGTERM to identity-reverified SIGKILL for SIGTERM-ignoring hosts and refuses SIGKILL when PID identity changes before escalation", async () => {
    // Subcase A: Real child process trapping & ignoring SIGTERM -> escalated to SIGKILL after identity re-verification!
    const child = await spawnReadyChild(
      "process.on('SIGTERM', () => {}); process.stdout.write('READY\\n'); setInterval(() => {}, 60000);",
    );
    try {
      const repoDir = tmp("r10-04-qs-escalate");
      const dataDir = join(repoDir, "data");
      mkdirSync(dataDir, { recursive: true });
      const instanceId = "inst-r10-04-escalate";
      const startTime = "Sat Nov 28 13:10:00 2026";
      writeFileSync(join(dataDir, "quickstart.pid"), `${String(child.pid)}\n`);
      writeFileSync(
        join(dataDir, "quickstart.meta.json"),
        JSON.stringify({
          schema_version: 2,
          pid: child.pid,
          instance_id: instanceId,
          os_start_time: startTime,
          cwd: realpathSync(repoDir),
        }),
      );

      let identityChecks = 0;
      const res = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:4000" }),
        stopTimeoutMs: 700,
        readProcessIdentity: (pid) => {
          if (pid !== child.pid) return null;
          identityChecks += 1;
          return {
            command: `node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id ${instanceId} -- src/main.ts`,
            os_start_time: startTime,
            cwd: realpathSync(repoDir),
            instance_id: instanceId,
          };
        },
      });

      expect(res.exitCode, res.stderr).toBe(0);
      expect(isAlive(child.pid)).toBe(false);
      // Identity MUST have been checked again before escalating to SIGKILL!
      expect(identityChecks).toBeGreaterThanOrEqual(3);
      expect(existsSync(join(dataDir, "quickstart.pid"))).toBe(false);
      expect(existsSync(join(dataDir, "quickstart.meta.json"))).toBe(false);
    } finally {
      child.killHard();
    }

    // Subcase B: PID identity changes during grace wait after SIGTERM -> MUST REFUSE SIGKILL and preserve pidfile!
    {
      const repoDir = tmp("r10-04-qs-reuse-refuse");
      const dataDir = join(repoDir, "data");
      mkdirSync(dataDir, { recursive: true });
      const fakePid = 445566;
      const instanceId = "inst-r10-04-reuse";
      const startTime = "Sat Nov 28 13:11:00 2026";
      writeFileSync(join(dataDir, "quickstart.pid"), `${String(fakePid)}\n`);
      writeFileSync(
        join(dataDir, "quickstart.meta.json"),
        JSON.stringify({
          schema_version: 2,
          pid: fakePid,
          instance_id: instanceId,
          os_start_time: startTime,
          cwd: realpathSync(repoDir),
        }),
      );

      const signalsSent: Array<string | number> = [];
      let termSent = false;
      const res = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:4000" }),
        stopTimeoutMs: 120,
        isPidAlive: () => true,
        verifyPidIdentity: () => !termSent,
        killPid: ((_pid: number, signal?: string | number) => {
          signalsSent.push(signal ?? "SIGTERM");
          termSent = true;
        }) as (pid: number) => void,
      });

      expect(res.exitCode).toBe(1);
      expect(signalsSent).toEqual(["SIGTERM"]);
      expect(res.stderr).toMatch(/identity|refusing|SIGKILL/i);
      expect(existsSync(join(dataDir, "quickstart.pid"))).toBe(true);
    }
  });
});
