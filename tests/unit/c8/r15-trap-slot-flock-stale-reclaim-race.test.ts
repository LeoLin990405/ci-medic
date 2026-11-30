// R15-03 (A2 #3) Canon TDD regression tests:
// Serialize trap slot `.lock` inspection, stale-lock unlink, and atomic recreation under a single
// per-slot cross-process kernel exclusive lock (`.lock.flock`), eliminating the `.lock.reclaim`
// rename/unlink race while preserving spec `.lock` semantics and O_NOFOLLOW confinement.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { acquireSlotLock } from "../../../src/control/adapters/cli/trap/slots.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const REGISTER_TS_URL = pathToFileURL(join(REPO_ROOT, "src/register-ts.mjs")).href;
const CLI_MAIN_URL = pathToFileURL(join(REPO_ROOT, "src/cli-main.ts")).href;
const SLOTS_MOD_URL = pathToFileURL(join(REPO_ROOT, "src/control/adapters/cli/trap/slots.ts")).href;
const TS = "2026-11-28T10:00:00.000Z";

function spawnScriptFile(scriptPath: string, env: Record<string, string> = {}) {
  return spawn(process.execPath, [scriptPath], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function waitForLine(stream: NodeJS.ReadableStream, pattern: RegExp, timeoutMs = 5000): Promise<string> {
  return await new Promise<string>((resolvePromise, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for ${String(pattern)}; got: ${buf}`));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buf += String(chunk);
      if (pattern.test(buf)) {
        cleanup();
        resolvePromise(buf);
      }
    };
    const onEnd = () => {
      cleanup();
      reject(new Error(`stream closed before matching ${String(pattern)}; got: ${buf}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
  });
}

describe("R15-03 (A2 #3): cross-process kernel flock serialization for trap slot stale-lock reclamation", () => {
  it("rejects symlinked .lock.flock fail-closed without following or modifying victim", () => {
    const base = tmp("r15-03-flock-symlink");
    const slotDir = join(base, "slot");
    const victim = join(base, "victim.txt");
    mkdirSync(slotDir, { recursive: true });
    writeFileSync(victim, "FLOCK_VICTIM\n");
    symlinkSync(victim, join(slotDir, ".lock.flock"));

    const res = acquireSlotLock(slotDir, process.pid);
    try {
      expect(res.ok, "symlinked .lock.flock must be refused fail-closed").toBe(false);
      expect(res.exitCode).toBe(2);
      expect(res.message).toMatch(/symlink/i);
      expect(lstatSync(join(slotDir, ".lock.flock")).isSymbolicLink()).toBe(true);
      expect(readFileSync(victim, "utf8")).toBe("FLOCK_VICTIM\n");
    } finally {
      res.release?.();
    }
  });

  it("serializes stale .lock reclaim behind per-slot kernel .lock.flock so a competing caller cannot overtake an active reclaimer", async () => {
    const base = tmp("r15-03-flock-serialize");
    const slotDir = join(base, "slot");
    mkdirSync(slotDir, { recursive: true });
    const lockPath = join(slotDir, ".lock");
    const flockPath = join(slotDir, ".lock.flock");
    writeFileSync(lockPath, JSON.stringify({ pid: 999991, owner_token: "dead-lock", started_at: TS }) + "\n");
    writeFileSync(flockPath, "", { mode: 0o600 });

    const holderScript = join(base, "holder.mjs");
    writeFileSync(
      holderScript,
      `
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
const db = new DatabaseSync(process.env.FLOCK_PATH);
db.exec("PRAGMA busy_timeout=50; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE;");
process.stdout.write("HELD\\n");
await new Promise((r) => setTimeout(r, 150));
writeFileSync(
  process.env.LOCK_PATH,
  JSON.stringify({ pid: process.pid, owner_token: "winner-under-flock", started_at: ${JSON.stringify(TS)} }) + "\\n",
);
db.exec("ROLLBACK;");
db.close();
process.stdout.write("PUBLISHED\\n");
await new Promise((r) => setTimeout(r, 800));
process.exit(0);
`,
    );
    const holder = spawnScriptFile(holderScript, { FLOCK_PATH: flockPath, LOCK_PATH: lockPath });
    try {
      await waitForLine(holder.stdout, /HELD/);
      const contender = acquireSlotLock(slotDir, process.pid);
      try {
        expect(
          contender.ok,
          "contender MUST wait on .lock.flock and observe winner's live .lock rather than racing ahead",
        ).toBe(false);
        expect(contender.exitCode).toBe(2);
        const onDisk = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; owner_token: string };
        expect(onDisk.pid).toBe(holder.pid);
        expect(onDisk.owner_token).toBe("winner-under-flock");
      } finally {
        contender.release?.();
      }
    } finally {
      holder.kill("SIGKILL");
      await new Promise((r) => holder.once("close", r));
    }
  });

  it("allows exactly ONE winner across 8 concurrent OS processes racing to reclaim a dead .lock + legacy dead .lock.reclaim, and recovers cleanly after mid-reclaim SIGKILL", async () => {
    const scriptsDir = tmp("r15-03-scripts");
    const workerScript = join(scriptsDir, "worker.mjs");
    writeFileSync(
      workerScript,
      `
import { existsSync } from "node:fs";
import { register } from "node:module";
register(${JSON.stringify(REGISTER_TS_URL)}, ${JSON.stringify(CLI_MAIN_URL)});
const { acquireSlotLock } = await import(${JSON.stringify(SLOTS_MOD_URL)});
const barrier = process.env.BARRIER_FILE;
if (barrier) {
  process.stdout.write("READY\\n");
  while (!existsSync(barrier)) {
    await new Promise((r) => setTimeout(r, 5));
  }
}
const res = acquireSlotLock(process.env.SLOT_DIR, process.pid);
if (res.ok) {
  const acquiredAt = Date.now();
  process.stdout.write("OUTCOME:ACQUIRED\\n");
  const releaseFile = process.env.RELEASE_FILE;
  if (releaseFile) {
    const deadline = Date.now() + 15_000;
    while (!existsSync(releaseFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
  } else {
    await new Promise((r) => setTimeout(r, 250));
  }
  const releasedAt = Date.now();
  res.release?.();
  process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, exitCode: res.exitCode, acquiredAt, releasedAt }) + "\\n");
} else {
  process.stdout.write("OUTCOME:LOST\\n");
  process.stdout.write(JSON.stringify({ ok: false, pid: process.pid, exitCode: res.exitCode, busy: res.busy ?? false, message: res.message }) + "\\n");
}
process.exit(0);
`,
    );

    // Part A: 3 waves x 8 concurrent OS processes synchronized at start & release barriers racing on dead `.lock` + dead legacy `.lock.reclaim`.
    {
      const slotDir = tmp("r15-03-multiproc-race");
      mkdirSync(slotDir, { recursive: true });
      const lockPath = join(slotDir, ".lock");
      const legacyReclaimPath = join(slotDir, ".lock.reclaim");

      for (let wave = 0; wave < 3; wave += 1) {
        const barrierFile = join(scriptsDir, `go-wave-${String(wave)}.flag`);
        const releaseFile = join(scriptsDir, `release-wave-${String(wave)}.flag`);
        writeFileSync(
          lockPath,
          JSON.stringify({ pid: 999980 + wave, owner_token: `dead-${String(wave)}`, started_at: TS }) + "\n",
        );
        writeFileSync(
          legacyReclaimPath,
          JSON.stringify({ pid: 999970 + wave, owner_token: `dead-rec-${String(wave)}`, started_at: TS }) + "\n",
        );

        const children = Array.from({ length: 8 }, () =>
          spawnScriptFile(workerScript, {
            SLOT_DIR: slotDir,
            BARRIER_FILE: barrierFile,
            RELEASE_FILE: releaseFile,
          }),
        );
        const readyPromises = children.map((c) => waitForLine(c.stdout, /READY/, 15_000));
        const outcomePromises = children.map((c) => waitForLine(c.stdout, /OUTCOME:(ACQUIRED|LOST)/, 15_000));
        const resultsPromise = Promise.all(
          children.map(
            (child) =>
              new Promise<{
                ok: boolean;
                pid: number;
                exitCode: number;
                acquiredAt?: number;
                releasedAt?: number;
                message?: string;
              }>((resolvePromise, reject) => {
                let out = "";
                let err = "";
                child.stdout.on("data", (d) => {
                  out += String(d);
                });
                child.stderr.on("data", (d) => {
                  err += String(d);
                });
                child.once("close", (code) => {
                  if (code !== 0) {
                    reject(new Error(`worker exited ${String(code)}: ${err}`));
                    return;
                  }
                  const lines = out
                    .split("\n")
                    .map((l) => l.trim())
                    .filter((l) => l.startsWith("{"));
                  resolvePromise(
                    JSON.parse(lines[lines.length - 1] ?? "{}") as {
                      ok: boolean;
                      pid: number;
                      exitCode: number;
                      acquiredAt?: number;
                      releasedAt?: number;
                      message?: string;
                    },
                  );
                });
              }),
          ),
        );
        // Wait until all 8 Node workers have finished module loading BEFORE releasing the start barrier!
        await Promise.all(readyPromises);
        writeFileSync(barrierFile, "go\n");
        // Wait until ALL 8 workers have finished `acquireSlotLock` BEFORE allowing the winner to release!
        await Promise.all(outcomePromises);
        writeFileSync(releaseFile, "release\n");
        const results = await resultsPromise;

        const winners = results.filter((r) => r.ok);
        const losers = results.filter((r) => !r.ok);
        expect(winners.length, `wave ${String(wave)}: exactly 1 process must acquire slot lock`).toBe(1);
        expect(losers.length).toBe(7);
        for (const loser of losers) {
          expect(loser.exitCode).toBe(2);
        }
        expect(existsSync(lockPath)).toBe(false);
        expect(existsSync(legacyReclaimPath)).toBe(false);
        const leftoverReclaims = readdirSync(slotDir).filter((n) => n.startsWith(".lock.reclaim"));
        expect(leftoverReclaims).toEqual([]);
      }
    }

    // Part B: Crashed reclaimer (`SIGKILL` while holding `.lock.flock`) with 4 concurrent contenders.
    {
      const base = tmp("r15-03-sigkill-mid-reclaim");
      const slotDir = join(base, "slot");
      mkdirSync(slotDir, { recursive: true });
      const lockPath = join(slotDir, ".lock");
      const flockPath = join(slotDir, ".lock.flock");
      writeFileSync(lockPath, JSON.stringify({ pid: 999961, owner_token: "dead-before-kill", started_at: TS }) + "\n");
      writeFileSync(flockPath, "", { mode: 0o600 });

      const crasherScript = join(base, "crasher.mjs");
      writeFileSync(
        crasherScript,
        `
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.FLOCK_PATH);
db.exec("PRAGMA busy_timeout=50; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE;");
process.stdout.write("CRASHER_HELD\\n");
await new Promise((r) => setTimeout(r, 10_000));
`,
      );
      const crasher = spawnScriptFile(crasherScript, { FLOCK_PATH: flockPath });
      try {
        await waitForLine(crasher.stdout, /CRASHER_HELD/);
        const partBReleaseFile = join(base, "release-part-b.flag");
        const contenders = Array.from({ length: 4 }, () =>
          spawnScriptFile(workerScript, { SLOT_DIR: slotDir, RELEASE_FILE: partBReleaseFile }),
        );
        const partBOutcomes = contenders.map((c) => waitForLine(c.stdout, /OUTCOME:(ACQUIRED|LOST)/, 15_000));
        const resultsPromise = Promise.all(
          contenders.map(
            (child) =>
              new Promise<{ ok: boolean; pid: number; exitCode: number; acquiredAt?: number; message?: string }>(
                (resolvePromise, reject) => {
                  let out = "";
                  let err = "";
                  child.stdout.on("data", (d) => {
                    out += String(d);
                  });
                  child.stderr.on("data", (d) => {
                    err += String(d);
                  });
                  child.once("close", (code) => {
                    if (code !== 0) {
                      reject(new Error(`contender exited ${String(code)}: ${err}`));
                      return;
                    }
                    const lines = out
                      .split("\n")
                      .map((l) => l.trim())
                      .filter((l) => l.startsWith("{"));
                    resolvePromise(
                      JSON.parse(lines[lines.length - 1] ?? "{}") as {
                        ok: boolean;
                        pid: number;
                        exitCode: number;
                        acquiredAt?: number;
                        message?: string;
                      },
                    );
                  });
                },
              ),
          ),
        );
        await new Promise((r) => setTimeout(r, 600));
        const killedAt = Date.now();
        crasher.kill("SIGKILL");
        await new Promise((r) => crasher.once("close", r));
        await Promise.all(partBOutcomes);
        writeFileSync(partBReleaseFile, "release\n");

        const results = await resultsPromise;

        const winners = results.filter((r) => r.ok);
        expect(winners.length, "after crasher SIGKILL, exactly 1 contender must enter the slot").toBe(1);
        expect(
          winners[0]?.acquiredAt ?? 0,
          "winner MUST NOT enter the slot before the kernel lock holder exits via SIGKILL",
        ).toBeGreaterThanOrEqual(killedAt - 5);
        for (const loser of results.filter((r) => !r.ok)) {
          expect(loser.exitCode).toBe(2);
        }
        expect(existsSync(lockPath)).toBe(false);
      } finally {
        try {
          crasher.kill("SIGKILL");
        } catch {
          // already dead
        }
      }
    }
  }, 20_000);
});
