// R13-06 (A1 #6 / A2 #6) Canon TDD reproduction tests:
// 1. `setup.ts` MUST read `.env`, `.env.example`, and lock files via dirfd-anchored, non-blocking, bounded
//    regular-file operations (`O_NOFOLLOW | O_NONBLOCK`) so POSIX FIFOs NEVER hang and a TOCTOU symlink
//    swap right after lock acquisition NEVER escapes `repoDir` or reads external files.
// 2. `setup.ts` MUST manage its lock via process-lifetime OS kernel locking (or verifiable dead-process
//    reclamation): concurrent live `runSetup` calls are blocked (`already in progress`), while a real
//    `SIGKILL` mid-setup OR a stale leftover `.env.lock` from a crashed run NEVER wedges the next `runSetup`.
// 3. `setup.ts` MUST write `.env` using a dedicated `.env.tmp-*` atomic temp prefix (`safe-path.ts`
//    `tempPrefix`) so if `setup` is `SIGKILL`'d between temp write and rename AND `onboarding-check`
//    preserves the clone on cleanup failure, `scrubCloneSecretsOnPreservedFailure` scrubs the unrenamed
//    `.env.tmp-*` credential file via its pinned directory handle while preserving `.env.example` and
//    recovery metadata (`data/quickstart.*`).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { runOnboardingCheck } from "../../../src/control/adapters/cli/onboarding-check.js";
import { runSetup } from "../../../src/control/adapters/cli/setup.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const SETUP_URL = pathToFileURL(resolve(REPO_ROOT, "src/control/adapters/cli/setup.ts")).href;
const REGISTER_URL = pathToFileURL(resolve(REPO_ROOT, "src/register-ts.mjs")).href;

const SAMPLE_EXAMPLE = [
  "CIMEDIC_LLM_PROVIDER=anthropic",
  "PG_OWNER_PASSWORD=",
  "PG_APP_PASSWORD=",
  "DATABASE_URL=",
  "MIGRATION_DATABASE_URL=",
  "CIMEDIC_TOKEN_VIEWER=",
  "CIMEDIC_TOKEN_OPERATOR=",
  "CIMEDIC_TOKEN_ADMIN=",
].join("\n") + "\n";

const VALID_README = [
  "# Demo",
  "",
  "## Quickstart",
  "",
  "```bash onboarding",
  "npm run setup",
  "docker compose up -d postgres migrate",
  "npm run quickstart -- --detach",
  "npm run cli -- demo --scenario off-by-one",
  "```",
  "",
].join("\n");

describe("R13-06 (A1 #6 / A2 #6): non-blocking anchored setup reads, process-lifetime lock recovery, and .env.tmp-* scrub", () => {
  it("never hangs on POSIX FIFOs at .env or .env.example and blocks TOCTOU symlink swaps after lock acquisition", () => {
    // Subcase A: POSIX FIFO at `.env` (no writer) MUST fail non-blocking inside bounded child process!
    const dirFifoEnv = tmp("r13-06-fifo-env");
    writeFileSync(join(dirFifoEnv, ".env.example"), SAMPLE_EXAMPLE);
    execFileSync("mkfifo", [join(dirFifoEnv, ".env")]);

    const fifoEnvScript = `
      import { register } from "node:module";
      register(${JSON.stringify(REGISTER_URL)});
      const { runSetup } = await import(${JSON.stringify(SETUP_URL)});
      const res = runSetup({ repoDir: ${JSON.stringify(dirFifoEnv)} });
      process.stdout.write(JSON.stringify(res));
    `;
    const fifoEnvRun = spawnSync(process.execPath, ["--input-type=module", "-e", fifoEnvScript], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 2500,
    });
    expect(fifoEnvRun.signal, "runSetup MUST NOT hang on a POSIX FIFO at .env").toBeNull();
    expect(fifoEnvRun.status).toBe(0);
    const fifoEnvParsed = JSON.parse(fifoEnvRun.stdout) as { ok: boolean; message: string };
    expect(fifoEnvParsed.ok).toBe(false);
    expect(fifoEnvParsed.message).toMatch(/regular|fifo|non-regular|not a regular/i);

    // Subcase B: POSIX FIFO at `.env.example` (when `.env` is absent) MUST fail non-blocking too!
    const dirFifoEx = tmp("r13-06-fifo-example");
    execFileSync("mkfifo", [join(dirFifoEx, ".env.example")]);

    const fifoExScript = `
      import { register } from "node:module";
      register(${JSON.stringify(REGISTER_URL)});
      const { runSetup } = await import(${JSON.stringify(SETUP_URL)});
      const res = runSetup({ repoDir: ${JSON.stringify(dirFifoEx)} });
      process.stdout.write(JSON.stringify(res));
    `;
    const fifoExRun = spawnSync(process.execPath, ["--input-type=module", "-e", fifoExScript], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 2500,
    });
    expect(fifoExRun.signal, "runSetup MUST NOT hang on a POSIX FIFO at .env.example").toBeNull();
    expect(fifoExRun.status).toBe(0);
    const fifoExParsed = JSON.parse(fifoExRun.stdout) as { ok: boolean; message: string };
    expect(fifoExParsed.ok).toBe(false);
    expect(fifoExParsed.message).toMatch(/regular|fifo|non-regular|not a regular/i);

    // Subcase C: TOCTOU symlink swap right AFTER lock acquisition and BEFORE reading `.env.example`!
    const dirToctou = tmp("r13-06-toctou-sym");
    const outsideDir = tmp("r13-06-outside");
    const outsideSecret = join(outsideDir, "secret.txt");
    writeFileSync(outsideSecret, "OUTSIDE_SECRET=SHOULD_NEVER_BE_READ_OR_COPIED\n");
    writeFileSync(join(dirToctou, ".env.example"), SAMPLE_EXAMPLE);

    const toctouScript = `
      import { symlinkSync, unlinkSync } from "node:fs";
      import { join } from "node:path";
      import { register } from "node:module";
      register(${JSON.stringify(REGISTER_URL)});
      const { runSetup } = await import(${JSON.stringify(SETUP_URL)});
      let hookRan = false;
      const res = runSetup({
        repoDir: ${JSON.stringify(dirToctou)},
        onAfterLockBeforeRead: () => {
          hookRan = true;
          unlinkSync(join(${JSON.stringify(dirToctou)}, ".env.example"));
          symlinkSync(${JSON.stringify(outsideSecret)}, join(${JSON.stringify(dirToctou)}, ".env.example"));
        },
      });
      process.stdout.write(JSON.stringify({ hookRan, res }));
    `;
    const toctouRun = spawnSync(process.execPath, ["--input-type=module", "-e", toctouScript], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 3000,
    });
    expect(toctouRun.status).toBe(0);
    const toctouOut = JSON.parse(toctouRun.stdout) as {
      hookRan: boolean;
      res: { ok: boolean; message: string };
    };
    expect(toctouOut.hookRan, "runSetup must support anchored post-lock read boundary").toBe(true);
    expect(toctouOut.res.ok, "TOCTOU symlink swap on .env.example MUST be rejected").toBe(false);
    expect(existsSync(join(dirToctou, ".env")), "must NEVER copy external symlink target into .env").toBe(false);
    expect(readFileSync(outsideSecret, "utf8")).toBe("OUTSIDE_SECRET=SHOULD_NEVER_BE_READ_OR_COPIED\n");
  });

  it("blocks concurrent live setup while automatically recovering after SIGKILL mid-setup or stale .env.lock", async () => {
    // Subcase A: Real child process holds setup lock -> concurrent runSetup in parent fails with
    // `already in progress`, then SIGKILL on child releases the OS kernel lock so the next runSetup succeeds!
    const dirLive = tmp("r13-06-lock-sigkill");
    writeFileSync(join(dirLive, ".env.example"), SAMPLE_EXAMPLE);

    const holderScript = `
      import { register } from "node:module";
      register(${JSON.stringify(REGISTER_URL)});
      const { runSetup } = await import(${JSON.stringify(SETUP_URL)});
      runSetup({
        repoDir: ${JSON.stringify(dirLive)},
        onAfterLockBeforeRead: () => {
          process.stdout.write("LOCKED\\n");
          // Busy-wait synchronously while holding the setup lock until parent sends SIGKILL!
          const deadline = Date.now() + 15000;
          while (Date.now() < deadline) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          }
        },
      });
    `;

    const holder = spawn(process.execPath, ["--input-type=module", "-e", holderScript], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        let buf = "";
        const timer = setTimeout(() => rejectReady(new Error("holder did not report LOCKED in time")), 4000);
        holder.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          if (buf.includes("LOCKED")) {
            clearTimeout(timer);
            resolveReady();
          }
        });
        holder.on("exit", (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`holder exited early with code ${String(code)}`));
        });
      });

      // While holder is live, a concurrent runSetup MUST fail immediately!
      const concurrent = runSetup({ repoDir: dirLive });
      expect(concurrent.ok).toBe(false);
      expect(concurrent.message).toMatch(/already in progress/i);

      // Now forcefully SIGKILL the lock holder (simulating hard crash / timeout kill)!
      holder.kill("SIGKILL");
      await new Promise<void>((res) => holder.on("exit", () => res()));

      // Immediately after SIGKILL, the next runSetup MUST recover cleanly and create mode-0600 .env!
      const afterKill = runSetup({ repoDir: dirLive });
      expect(afterKill.ok, `runSetup after SIGKILL must succeed, got: ${afterKill.message}`).toBe(true);
      expect(existsSync(join(dirLive, ".env"))).toBe(true);
      expect(statSync(join(dirLive, ".env")).mode & 0o777).toBe(0o600);
    } finally {
      try {
        holder.kill("SIGKILL");
      } catch {
        // already dead
      }
    }

    // Subcase B: Stale leftover `.env.lock` file from a prior dead process MUST NOT permanently wedge setup!
    const dirStale = tmp("r13-06-stale-lock");
    writeFileSync(join(dirStale, ".env.example"), SAMPLE_EXAMPLE);
    writeFileSync(join(dirStale, ".env.lock"), "999999:deadbeefdeadbeef\n");

    const staleRes = runSetup({ repoDir: dirStale });
    expect(staleRes.ok, `stale .env.lock must not wedge runSetup, got: ${staleRes.message}`).toBe(true);
    expect(existsSync(join(dirStale, ".env"))).toBe(true);
  });

  it("writes .env via dedicated .env.tmp-* prefix so SIGKILL before rename leaves a scrubbable temp file that onboarding-check removes on preserved-clone failure", async () => {
    const repoSrc = tmp("r13-06-onb-src");
    writeFileSync(join(repoSrc, "README.md"), VALID_README);
    writeFileSync(join(repoSrc, ".env.example"), SAMPLE_EXAMPLE);

    let preservedCloneDir = "";
    let observedTempName = "";

    try {
      const res = await runOnboardingCheck({
        repoDir: repoSrc,
        env: { CIMEDIC_LLM_PROVIDER: "scripted" },
        cloneRepo: (_src, dest) => {
          preservedCloneDir = dest;
          mkdirSync(join(dest, "data"), { recursive: true });
          writeFileSync(join(dest, "README.md"), VALID_README);
          writeFileSync(join(dest, ".env.example"), SAMPLE_EXAMPLE);
          writeFileSync(
            join(dest, "data/quickstart.recovery.json"),
            `${JSON.stringify({ pid: 99998, instance_id: "inst-r13-06", os_start_time: "Sat Nov 28 17:00:00 2026" })}\n`,
          );
        },
        execScript: async ({ cwd }) => {
          // Run REAL `runSetup` inside a child process that SIGKILLs itself right after writing the atomic
          // temp file and BEFORE rename to `.env`!
          const killBeforeRenameScript = `
            import { register } from "node:module";
            register(${JSON.stringify(REGISTER_URL)});
            const { runSetup } = await import(${JSON.stringify(SETUP_URL)});
            runSetup({
              repoDir: ${JSON.stringify(cwd)},
              onBeforeRename: () => {
                process.kill(process.pid, "SIGKILL");
              },
            });
          `;
          const killedRun = spawnSync(process.execPath, ["--input-type=module", "-e", killBeforeRenameScript], {
            cwd: REPO_ROOT,
            encoding: "utf8",
            timeout: 4000,
          });
          const leftEntries = readdirSync(cwd).filter((n) => n.includes("tmp"));
          observedTempName = leftEntries[0] ?? "";
          return {
            exitCode: killedRun.signal === "SIGKILL" ? 137 : 1,
            timedOut: false,
            sigint: false,
            stdout: "",
            stderr: "setup killed before rename\n",
            groupExited: true,
          };
        },
        cleanupCompose: () => ({ status: 1, stderr: "compose down failed (preserving clone)" }),
        stopHostPid: async () => false,
        runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
      });

      expect(res.exitCode).toBe(1);
      expect(preservedCloneDir.length).toBeGreaterThan(0);
      expect(existsSync(preservedCloneDir), "preserved clone dir must remain on compose cleanup failure").toBe(true);
      // 1. The temp file left behind by SIGKILL before rename MUST have dedicated `.env.tmp-*` prefix!
      expect(observedTempName).toMatch(/^\.env\.tmp-/);
      // 2. Onboarding preserved-clone scrub MUST have deleted that real `.env.tmp-*` file (and any `.env.*` except `.env.example`)!
      const remainingEntries = readdirSync(preservedCloneDir);
      expect(remainingEntries).not.toContain(observedTempName);
      expect(remainingEntries.filter((n) => n === ".env" || (n.startsWith(".env.") && n !== ".env.example"))).toEqual([]);
      expect(remainingEntries.filter((n) => n.startsWith(".tmp-"))).toEqual([]);
      // 3. `.env.example` and recovery metadata MUST remain intact!
      expect(existsSync(join(preservedCloneDir, ".env.example"))).toBe(true);
      expect(existsSync(join(preservedCloneDir, "data/quickstart.recovery.json"))).toBe(true);
    } finally {
      if (preservedCloneDir && existsSync(dirname(preservedCloneDir))) {
        rmSync(dirname(preservedCloneDir), { recursive: true, force: true });
      }
    }
  });
});
