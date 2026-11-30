// R8-01 (A1 #5, #7 + A2 #1, #2) Canon TDD reproduction tests:
// 1. Detached gate (`scripts/quickstart-host-gate.mjs`) rewrites process.argv[1] to `resolve(targetEntry)`
//    (without duplicate conflicting loader registration) so real `src/main.ts` loads cleanly after `GO <instanceId>\n`
//    and emits JSON `msg: "config"` with 0 `ERR_MODULE_NOT_FOUND`, while pre-`GO` EOF still kills immediately.
// 2. Foreground `quickstart` ALSO uses the two-phase `GO <instanceId>` gate: killing the foreground launcher
//    before metadata fsync causes the child to exit cleanly on gate EOF with 0 orphan hosts.
// 3. Mandatory OS `instance_id` match before signaling in BOTH `quickstart --stop` AND `onboarding-check`
//    (`terminateVerifiedOrphanPid` + `runOnboardingCheck`): missing or mismatched OS `instance_id` -> 0 signals.
// 4. Non-blocking pidfile reads (`O_RDONLY | O_NONBLOCK | O_NOFOLLOW` + regular-file check): a POSIX FIFO at
//    `data/quickstart.pid` never blocks `--stop` or `onboarding-check` Compose cleanup.
// 5. Sticky-failure fix in `onboarding-check`: record a PID in `handledHostPids` ONLY after confirmed exit (`ESRCH`),
//    so valid supervisor logs still take over and stop the host after a corrupt metadata / pidfile attempt fails.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runOnboardingCheck, terminateVerifiedOrphanPid } from "../../../src/control/adapters/cli/onboarding-check.js";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { aHostEnv, aScript } from "../../helpers/builders.js";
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

const VALID_README = [
  "## Quickstart",
  "",
  "```bash onboarding",
  "npm ci",
  "npm run setup",
  "docker compose up -d postgres migrate",
  "npm run quickstart -- --detach",
  "npm run cli -- demo --scenario off-by-one",
  "```",
].join("\n");

describe("R8-01 (A1 #5, #7 + A2 #1, #2): real src/main.ts gate loading, foreground handoff, strict OS instance_id, non-blocking FIFO pidfiles & sticky-failure fix", () => {
  it("loads REAL src/main.ts cleanly via scripts/quickstart-host-gate.mjs after GO <instanceId> emitting msg:config (0 ERR_MODULE_NOT_FOUND) and still dies on pre-GO EOF", async () => {
    const dir = tmp("r8-01-real-main-gate");
    const scriptPath = join(dir, "script.json");
    writeFileSync(scriptPath, JSON.stringify(aScript()));
    const gatePath = join(REPO_ROOT, "scripts/quickstart-host-gate.mjs");
    const hostEnv = aHostEnv(scriptPath);

    // 1. Pre-GO EOF death regression against REAL src/main.ts:
    {
      const eofRes = spawnSync(
        process.execPath,
        ["--experimental-strip-types", gatePath, "--instance-id", "qs-r8-eof", "--", "src/main.ts"],
        {
          cwd: REPO_ROOT,
          env: hostEnv,
          input: "",
          encoding: "utf8",
          timeout: 5000,
        },
      );
      expect(eofRes.status).toBe(1);
      expect(eofRes.stdout).not.toContain('"msg":"config"');
    }

    // 2. Sending exact `GO <instanceId>\n` loads REAL `src/main.ts` cleanly and emits JSON `msg: "config"`:
    const instanceId = "qs-r8-real-main";
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", gatePath, "--instance-id", instanceId, "--", "src/main.ts"],
      {
        cwd: REPO_ROOT,
        env: hostEnv,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    let exited = false;
    let exitCode: number | null = null;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.once("exit", (code) => {
      exited = true;
      exitCode = code;
    });

    try {
      child.stdin?.write(`GO ${instanceId}\n`);
      child.stdin?.end();

      const deadline = Date.now() + 8_000;
      let sawConfigLine = false;
      while (!sawConfigLine && !exited && Date.now() < deadline) {
        for (const line of stdout.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("{")) continue;
          try {
            const parsed = JSON.parse(trimmed) as { msg?: unknown };
            if (parsed.msg === "config") {
              sawConfigLine = true;
              break;
            }
          } catch {
            // partial line
          }
        }
        if (!sawConfigLine) {
          await new Promise((r) => setTimeout(r, 25));
        }
      }

      expect(stderr).not.toContain("ERR_MODULE_NOT_FOUND");
      expect(
        sawConfigLine,
        `expected real src/main.ts to emit msg:"config"; exited=${String(exited)} code=${String(exitCode)} stdout=${stdout} stderr=${stderr}`,
      ).toBe(true);

      child.kill("SIGTERM");
      const stopDeadline = Date.now() + 3_000;
      while (!exited && Date.now() < stopDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(exited).toBe(true);
    } finally {
      if (!exited) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  }, 15_000);

  it("foreground quickstart uses two-phase GO gate: killing foreground launcher BEFORE metadata persist causes child to exit immediately on gate EOF (0 orphans)", async () => {
    const repoDir = tmp("r8-01-fg-handoff");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    mkdirSync(join(repoDir, "data"), { recursive: true });
    const startedMarker = join(repoDir, "data", "fg-main-started.marker");
    writeFileSync(
      join(repoDir, "src/main.ts"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(startedMarker)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    writeFileSync(
      join(repoDir, ".env"),
      "CIMEDIC_LLM_PROVIDER=scripted\nDATABASE_URL=postgres://cimedic_app:AppPass123456789012345678@127.0.0.1:55433/cimedic\n",
    );

    const childPidFile = join(repoDir, "data", "fg-spawned-child.pid");
    const launcherScript = `
      import { renameSync, writeFileSync } from "node:fs";
      import { register } from "node:module";
      import { pathToFileURL } from "node:url";
      await register(
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}).href,
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href,
      );
      const { runQuickstart } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/control/adapters/cli/quickstart.ts"))}).href);
      await runQuickstart({
        repoDir: ${JSON.stringify(repoDir)},
        args: [],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:59992" }),
        onAfterSpawnBeforePersist: (spawnedPid) => {
          const tmpFile = ${JSON.stringify(`${childPidFile}.tmp`)};
          writeFileSync(tmpFile, String(spawnedPid));
          renameSync(tmpFile, ${JSON.stringify(childPidFile)});
          const start = Date.now();
          while (Date.now() - start < 15000) {}
        },
      });
    `;
    const launcherPath = join(tmp("r8-01-fg-launcher"), "fg-launcher.mjs");
    writeFileSync(launcherPath, launcherScript);

    let launcherStderr = "";
    let launcherExited = false;
    const launcher = spawn(process.execPath, [launcherPath], {
      cwd: repoDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    launcher.stderr?.on("data", (chunk: Buffer | string) => {
      launcherStderr += chunk.toString();
    });
    launcher.once("exit", () => {
      launcherExited = true;
    });

    const waitDeadline = Date.now() + 8_000;
    while (!existsSync(childPidFile) && !launcherExited && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    let fgChildPid = 0;
    try {
      expect(
        existsSync(childPidFile),
        `foreground launcher did not invoke two-phase pre-persist hook; exited=${String(launcherExited)} stderr=${launcherStderr}`,
      ).toBe(true);
      fgChildPid = Number(readFileSync(childPidFile, "utf8").trim());
      expect(fgChildPid).toBeGreaterThan(0);

      launcher.kill("SIGKILL");
      await new Promise<void>((r) => {
        if (launcherExited) r();
        else launcher.once("exit", () => r());
      });

      const exitDeadline = Date.now() + 2_500;
      while (isAlive(fgChildPid) && Date.now() < exitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(isAlive(fgChildPid)).toBe(false);
      expect(existsSync(startedMarker)).toBe(false);
      expect(existsSync(join(repoDir, "data/quickstart.pid"))).toBe(false);
    } finally {
      if (!launcherExited) {
        try {
          launcher.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      if (fgChildPid > 0) {
        try {
          process.kill(fgChildPid, "SIGKILL");
        } catch {
          // already exited
        }
      }
      if (existsSync(startedMarker)) {
        const leakedPid = Number(readFileSync(startedMarker, "utf8").trim());
        if (leakedPid > 0) {
          try {
            process.kill(leakedPid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
  }, 15_000);

  it("requires readable & matching OS instance_id before signaling in BOTH quickstart --stop and onboarding-check (same cwd, missing or mismatched instance_id -> 0 signals)", async () => {
    // 1. quickstart --stop with matching command + os_start_time + cwd, but MISSING OS instance_id -> 0 signals!
    const checkout = tmp("r8-01-strict-instance");
    mkdirSync(join(checkout, "data"), { recursive: true });
    const hostPid = 56781;
    writeFileSync(join(checkout, "data/quickstart.pid"), `${String(hostPid)}\n`);
    writeFileSync(
      join(checkout, "data/quickstart.meta.json"),
      JSON.stringify({
        pid: hostPid,
        instance_id: "qs-strict-expected",
        host_id: "qs-strict-expected",
        os_start_time: "Sat Nov 28 10:00:00 2026",
        cwd: checkout,
      }),
    );

    const killedQs: number[] = [];
    const stopMissingInstance = await runQuickstart({
      repoDir: checkout,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 100,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: (p) => p === hostPid,
      readProcessIdentity: (p) =>
        p === hostPid
          ? {
              command: "node --experimental-strip-types src/main.ts", // NO --instance-id!
              os_start_time: "Sat Nov 28 10:00:00 2026",
              cwd: checkout,
            }
          : null,
      killPid: (p) => killedQs.push(p),
    });
    expect(stopMissingInstance.exitCode).toBe(1);
    expect(killedQs).toEqual([]);
    expect(existsSync(join(checkout, "data/quickstart.pid"))).toBe(true);

    // 2. onboarding-check terminateVerifiedOrphanPid with expected instance_id: missing & mismatched OS instance_id -> 0 signals!
    const onbSignals: Array<string | number> = [];
    const missingOk = await terminateVerifiedOrphanPid(
      hostPid,
      {
        pid: hostPid,
        os_start_time: "Sat Nov 28 10:00:00 2026",
        instance_id: "qs-onb-expected",
        fromSupervisor: true,
      } as Parameters<typeof terminateVerifiedOrphanPid>[1],
      () => ({
        command: "node --experimental-strip-types src/main.ts", // missing --instance-id
        os_start_time: "Sat Nov 28 10:00:00 2026",
        cwd: checkout,
      }),
      150,
      {
        killFn: (_p, sig) => {
          onbSignals.push(sig);
          return true;
        },
        isAliveFn: () => true,
        expectedCwd: checkout,
      },
    );
    expect(missingOk).toBe(false);
    expect(onbSignals).toEqual([]);

    const mismatchOk = await terminateVerifiedOrphanPid(
      hostPid,
      {
        pid: hostPid,
        os_start_time: "Sat Nov 28 10:00:00 2026",
        instance_id: "qs-onb-expected",
        fromSupervisor: true,
      } as Parameters<typeof terminateVerifiedOrphanPid>[1],
      () => ({
        command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-onb-WRONG -- src/main.ts",
        os_start_time: "Sat Nov 28 10:00:00 2026",
        cwd: checkout,
      }),
      150,
      {
        killFn: (_p, sig) => {
          onbSignals.push(sig);
          return true;
        },
        isAliveFn: () => true,
        expectedCwd: checkout,
      },
    );
    expect(mismatchOk).toBe(false);
    expect(onbSignals).toEqual([]);

    // 3. Full runOnboardingCheck with supervisor-hosts.jsonl carrying instance_id while live process in same cloneDir has mismatched instance_id -> 0 signals!
    const repoDir = tmp("r8-01-onb-instance-repo");
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
      detached: true,
      stdio: "ignore",
    });
    sleeper.unref();
    const sleeperPid = sleeper.pid!;
    let clonePath = "";
    try {
      const res = await runOnboardingCheck({
        repoDir,
        readmeText: VALID_README,
        offline: true,
        cloneRepo: (_src, dest) => {
          clonePath = dest;
          mkdirSync(join(dest, "data"), { recursive: true });
        },
        execScript: async ({ cwd, env }) => {
          const journal = env["CIMEDIC_SUPERVISOR_HOST_RECORD"];
          if (journal) {
            appendFileSync(
              journal,
              `${JSON.stringify({ pid: sleeperPid, os_start_time: "T-SAME", cwd, instance_id: "qs-onb-recorded" })}\n`,
            );
          }
          return { exitCode: 1, timedOut: false, sigint: false, stdout: "", stderr: "failed" };
        },
        cleanupCompose: () => ({ status: 0 }),
        runOrphanScanCmd: () => ({ status: 0, stdout: "", stderr: "" }),
        readProcessIdentity: (p) =>
          p === sleeperPid
            ? {
                command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-onb-DIFFERENT -- src/main.ts",
                os_start_time: "T-SAME",
                cwd: clonePath,
              }
            : null,
      });
      expect(res.exitCode).not.toBe(0);
      expect(isAlive(sleeperPid)).toBe(true);
      expect(existsSync(clonePath)).toBe(true);
    } finally {
      try {
        process.kill(sleeperPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  });

  it("never blocks on a POSIX FIFO at data/quickstart.pid in quickstart --stop or onboarding-check (Compose cleanup still runs)", () => {
    const repoDir = tmp("r8-01-fifo-qs");
    mkdirSync(join(repoDir, "data"), { recursive: true });
    const fifoPath = join(repoDir, "data/quickstart.pid");
    const mk = spawnSync("mkfifo", [fifoPath], { encoding: "utf8", timeout: 2000 });
    expect(mk.status).toBe(0);

    // Run quickstart --stop in a short-timeout child so a blocking readFileSync(fifo) fails cleanly via timeout instead of hanging Vitest!
    const qsProbePath = join(tmp("r8-01-fifo-probes"), "qs-fifo-probe.mjs");
    writeFileSync(
      qsProbePath,
      `
      import { register } from "node:module";
      import { pathToFileURL } from "node:url";
      await register(
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}).href,
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href,
      );
      const { runQuickstart } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/control/adapters/cli/quickstart.ts"))}).href);
      const res = await runQuickstart({
        repoDir: ${JSON.stringify(repoDir)},
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      });
      process.stdout.write(JSON.stringify(res));
      `,
    );
    const qsProbe = spawnSync(process.execPath, [qsProbePath], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 2500,
    });
    expect(qsProbe.error, `quickstart --stop blocked on FIFO: ${String(qsProbe.error)}`).toBeUndefined();
    expect(qsProbe.status).toBe(0);
    const qsRes = JSON.parse(qsProbe.stdout) as { exitCode: number; stderr: string };
    expect(qsRes.exitCode).toBe(1);
    expect(qsRes.stderr).toMatch(/regular file|fifo|corrupt/i);

    // Now test onboarding-check with a FIFO at <cloneDir>/data/quickstart.pid: must NOT block AND must still run cleanupCompose!
    const onbProbePath = join(tmp("r8-01-fifo-onb-probe"), "onb-fifo-probe.mjs");
    writeFileSync(
      onbProbePath,
      `
      import { spawnSync } from "node:child_process";
      import { mkdirSync } from "node:fs";
      import { join } from "node:path";
      import { register } from "node:module";
      import { pathToFileURL } from "node:url";
      await register(
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}).href,
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href,
      );
      const { runOnboardingCheck } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/control/adapters/cli/onboarding-check.ts"))}).href);
      let composeCalls = 0;
      const res = await runOnboardingCheck({
        repoDir: ${JSON.stringify(REPO_ROOT)},
        readmeText: ${JSON.stringify(VALID_README)},
        offline: true,
        cloneRepo: (_src, dest) => {
          mkdirSync(join(dest, "data"), { recursive: true });
          const r = spawnSync("mkfifo", [join(dest, "data/quickstart.pid")], { encoding: "utf8" });
          if (r.status !== 0) throw new Error("mkfifo failed");
        },
        execScript: async () => ({ exitCode: 1, timedOut: false, sigint: false, stdout: "", stderr: "fail" }),
        cleanupCompose: () => {
          composeCalls += 1;
          return { status: 0 };
        },
        runOrphanScanCmd: () => ({ status: 0, stdout: "", stderr: "" }),
      });
      process.stdout.write(JSON.stringify({ exitCode: res.exitCode, stderr: res.stderr, composeCalls }));
      `,
    );
    const onbProbe = spawnSync(process.execPath, [onbProbePath], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 3000,
    });
    expect(onbProbe.error, `onboarding-check blocked on FIFO pidfile: ${String(onbProbe.error)}`).toBeUndefined();
    expect(onbProbe.status).toBe(0);
    const onbRes = JSON.parse(onbProbe.stdout) as { exitCode: number; stderr: string; composeCalls: number };
    expect(onbRes.exitCode).toBe(1);
    expect(onbRes.composeCalls).toBe(1);
  }, 15_000);

  it("onboarding-check records PID in handledHostPids ONLY after confirmed exit so valid supervisor journal still takes over after corrupt metadata fails pidfile stop", async () => {
    const repoDir = tmp("r8-01-sticky-handled");
    const sleeper = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);'], {
      detached: true,
      stdio: "ignore",
    });
    sleeper.unref();
    const hostPid = sleeper.pid!;
    let clonePath = "";

    try {
      await runOnboardingCheck({
        repoDir,
        readmeText: VALID_README,
        offline: true,
        cloneRepo: (_src, dest) => {
          clonePath = dest;
          mkdirSync(join(dest, "data"), { recursive: true });
        },
        execScript: async ({ cwd, env }) => {
          // Valid pidfile, CORRUPT meta file (so initial pidfile stop attempt FAILS),
          // PLUS valid supervisor-hosts.jsonl with complete identity!
          writeFileSync(join(cwd, "data/quickstart.pid"), `${String(hostPid)}\n`);
          writeFileSync(join(cwd, "data/quickstart.meta.json"), "{corrupt-json");
          const journal = env["CIMEDIC_SUPERVISOR_HOST_RECORD"];
          if (journal) {
            appendFileSync(
              journal,
              `${JSON.stringify({ pid: hostPid, os_start_time: "T-STICKY", cwd, instance_id: "qs-sticky-ok" })}\n`,
            );
          }
          return { exitCode: 1, timedOut: false, sigint: false, stdout: "", stderr: "script failed" };
        },
        cleanupCompose: () => ({ status: 0 }),
        runOrphanScanCmd: () => ({ status: 0, stdout: "", stderr: "" }),
        readProcessIdentity: (p) =>
          p === hostPid
            ? {
                command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-sticky-ok -- src/main.ts",
                os_start_time: "T-STICKY",
                cwd: clonePath,
              }
            : null,
      });

      // CRITICAL: supervisor journal takeover MUST have stopped hostPid (NOT skipped due to sticky handledHostPids)!
      expect(isAlive(hostPid)).toBe(false);
    } finally {
      if (isAlive(hostPid)) {
        try {
          process.kill(hostPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  });
});
