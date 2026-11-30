// R9-04 (A2 #1, Imp #2 / A1 #6) Canon TDD reproduction tests:
// 1. Foreground exit cleanup MUST acquire the quickstart OS operation mutex (`data/quickstart.op.flock`)
//    BEFORE checking instance identity and unlinking PID/meta files (interleaving old foreground exit with
//    a new host start holding the OS mutex proves old exit NEVER unlinks the new host's files).
// 2. Current instance records (`schema_version >= 2`, `cwd` present, non-string/empty `instance_id`, or
//    live host running with `--instance-id` / `quickstart-host-gate`) MUST strictly require matching `instance_id`
//    and NEVER fall back to cmd/cwd substring matching (`0` signals sent on missing/corrupt/conflicting `instance_id`).
// 3. `ps`, `lsof`, and `ss` MUST resolve strictly from canonical trusted system paths with an explicit minimal
//    environment — NEVER via caller `PATH` and NEVER inheriting caller secrets — and MUST fail closed (`0` signals)
//    when tools are unavailable, untrusted/writable, or report inconsistent PID ownership.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as quickstartMod from "../../../src/control/adapters/cli/quickstart.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function waitFor(pred: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (pred()) {
        resolve(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe("R9-04 (A2 #1, Imp #2 / A1 #6): foreground exit mutex, strict current instance_id & trusted system ps/lsof", () => {
  it("acquires the quickstart OS operation mutex in foreground exit cleanup before checking instance identity and unlinking PID/meta files", async () => {
    const repoDir = tmp("r9-04-fg-exit-mutex");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "src/main.ts"),
      [
        'process.on("SIGTERM", () => process.exit(0));',
        'process.on("SIGINT", () => process.exit(0));',
        "setInterval(() => {}, 1000);",
      ].join("\n") + "\n",
    );

    const fallbackStart = new Map<number, string>();
    const readProcId = (p: number) => {
      const real = quickstartMod.defaultReadProcessIdentity(p);
      if (real) return real;
      let ts = fallbackStart.get(p);
      if (!ts) {
        ts = `r9-start-${String(p)}`;
        fallbackStart.set(p, ts);
      }
      return {
        command: "node --experimental-strip-types src/main.ts",
        os_start_time: ts,
        cwd: repoDir,
      };
    };

    const fgPromise = quickstartMod.runQuickstart({
      repoDir,
      args: [],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18991" }),
      readProcessIdentity: readProcId,
      stopTimeoutMs: 3000,
    });

    let holderChild: ReturnType<typeof spawn> | null = null;
    try {
      const pidPath = join(repoDir, "data/quickstart.pid");
      const metaPath = join(repoDir, "data/quickstart.meta.json");
      const opLockPath = join(repoDir, "data/quickstart.op.lock");
      const flockPath = join(repoDir, "data/quickstart.op.flock");

      const published = await waitFor(
        () => existsSync(pidPath) && existsSync(metaPath) && !existsSync(opLockPath),
        4000,
      );
      expect(published).toBe(true);

      const oldPid = Number(readFileSync(pidPath, "utf8").trim());
      expect(oldPid).toBeGreaterThan(0);

      // Hold the REAL cross-process OS operation mutex (`data/quickstart.op.flock`) from a separate child
      // process (simulating a concurrent new host startup in-flight inside the mutex critical section!).
      const lockedMarker = join(repoDir, "data/holder-locked.marker");
      const releaseMarker = join(repoDir, "data/holder-release.marker");
      const holderScript = `
        import { existsSync, writeFileSync } from "node:fs";
        import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync(${JSON.stringify(flockPath)});
        db.exec("PRAGMA journal_mode=MEMORY; PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;");
        writeFileSync(${JSON.stringify(lockedMarker)}, "locked");
        const deadline = Date.now() + 5000;
        const timer = setInterval(() => {
          if (existsSync(${JSON.stringify(releaseMarker)}) || Date.now() >= deadline) {
            clearInterval(timer);
            try { db.exec("ROLLBACK;"); } catch {}
            try { db.close(); } catch {}
            process.exit(0);
          }
        }, 20);
      `;
      holderChild = spawn(process.execPath, ["--input-type=module", "-e", holderScript], {
        cwd: repoDir,
        stdio: "ignore",
      });
      const lockAcquired = await waitFor(() => existsSync(lockedMarker), 3000);
      expect(lockAcquired).toBe(true);

      // Terminate old foreground host while the OS operation mutex is held by the simulated new start!
      let fgSettled = false;
      void fgPromise.then(() => {
        fgSettled = true;
      });
      process.kill(oldPid, "SIGTERM");

      // Wait 300ms while mutex is STILL held: old foreground exit MUST wait on the mutex and
      // MUST NOT unlink quickstart.pid / quickstart.meta.json outside the mutex!
      await new Promise((r) => setTimeout(r, 300));
      expect(existsSync(pidPath)).toBe(true);
      expect(existsSync(metaPath)).toBe(true);
      expect(fgSettled).toBe(false);

      // Simulate the new host finishing its write INSIDE the held mutex (even reusing oldPid, with a NEW instance_id!)
      const newMeta = {
        schema_version: 2,
        pid: oldPid,
        instance_id: "qs-new-replacement-host",
        host_id: "qs-new-replacement-host",
        started_at: new Date().toISOString(),
        os_start_time: "Sat Nov 28 12:30:00 2026",
        cwd: repoDir,
      };
      writeFileSync(pidPath, `${String(oldPid)}\n`);
      writeFileSync(metaPath, `${JSON.stringify(newMeta, null, 2)}\n`);

      // Release the OS operation mutex; old foreground exit can now acquire it, verify instance_id mismatch,
      // and leave the new host's files 100% intact!
      writeFileSync(releaseMarker, "go");
      const fgRes = await fgPromise;
      expect(fgRes.exitCode).toBe(0);
      expect(existsSync(pidPath)).toBe(true);
      expect(existsSync(metaPath)).toBe(true);
      const survivingMeta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      expect(survivingMeta["instance_id"]).toBe("qs-new-replacement-host");
    } finally {
      try {
        holderChild?.kill("SIGKILL");
      } catch {
        // ignore
      }
      await fgPromise.catch(() => undefined);
    }
  }, 10_000);

  it("requires strict non-empty instance_id on current instance files and live gated hosts (rejecting missing/empty/corrupt/conflicting instance_id with 0 signals)", async () => {
    const livePid = 66101;
    const osStart = "Sat Nov 28 12:15:00 2026";

    // Case A: Current-format meta (`schema_version: 2` or `cwd` present) MISSING `instance_id` -> MUST NOT signal!
    {
      const repoDir = tmp("r9-04-missing-instance-current");
      mkdirSync(join(repoDir, "data"), { recursive: true });
      writeFileSync(join(repoDir, "data/quickstart.pid"), `${String(livePid)}\n`);
      writeFileSync(
        join(repoDir, "data/quickstart.meta.json"),
        JSON.stringify({
          schema_version: 2,
          pid: livePid,
          host_id: "h1",
          os_start_time: osStart,
          cwd: repoDir,
        }),
      );
      const killed: number[] = [];
      const res = await quickstartMod.runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 100,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === livePid,
        readProcessIdentity: (p) =>
          p === livePid
            ? { command: "node --experimental-strip-types src/main.ts", os_start_time: osStart, cwd: repoDir }
            : null,
        killPid: (p) => killed.push(p),
      });
      expect(res.exitCode).toBe(1);
      expect(killed).toEqual([]);
    }

    // Case B: Empty string `instance_id: ""` in meta -> corrupt, MUST NOT fall back to cmd/cwd!
    {
      const repoDir = tmp("r9-04-empty-instance");
      mkdirSync(join(repoDir, "data"), { recursive: true });
      writeFileSync(join(repoDir, "data/quickstart.pid"), `${String(livePid)}\n`);
      writeFileSync(
        join(repoDir, "data/quickstart.meta.json"),
        JSON.stringify({
          pid: livePid,
          instance_id: "",
          host_id: "h1",
          os_start_time: osStart,
        }),
      );
      const killed: number[] = [];
      const res = await quickstartMod.runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 100,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === livePid,
        readProcessIdentity: (p) =>
          p === livePid
            ? { command: "node --experimental-strip-types src/main.ts", os_start_time: osStart, cwd: repoDir }
            : null,
        killPid: (p) => killed.push(p),
      });
      expect(res.exitCode).toBe(1);
      expect(killed).toEqual([]);
    }

    // Case C: Stripped meta (no schema_version, no cwd, no instance_id) targeting a live current host running
    //         via `quickstart-host-gate.mjs --instance-id qs-real-999` -> MUST NOT signal!
    {
      const repoDir = tmp("r9-04-stripped-meta-vs-gated-host");
      mkdirSync(join(repoDir, "data"), { recursive: true });
      writeFileSync(join(repoDir, "data/quickstart.pid"), `${String(livePid)}\n`);
      writeFileSync(
        join(repoDir, "data/quickstart.meta.json"),
        JSON.stringify({
          pid: livePid,
          host_id: "h1",
          os_start_time: osStart,
        }),
      );
      const killed: number[] = [];
      const res = await quickstartMod.runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 100,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === livePid,
        readProcessIdentity: (p) =>
          p === livePid
            ? {
                command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-real-999 -- src/main.ts",
                os_start_time: osStart,
                cwd: repoDir,
                instance_id: "qs-real-999",
              }
            : null,
        killPid: (p) => killed.push(p),
      });
      expect(res.exitCode).toBe(1);
      expect(killed).toEqual([]);
    }

    // Case D (aligned with R15-02 / A2 #2): Conflicting `instance_id` between `quickstart.meta.json` and
    // `quickstart.recovery.json`:
    //   - D1: When the live OS host matches NEITHER conflicting candidate -> MUST NOT signal (exitCode 1, 0 signals).
    //   - D2: When the live OS host UNIQUELY matches `qs-alpha` -> MUST stop that verified live host while
    //     preserving conflicting files and returning exitCode 1.
    {
      const repoDir = tmp("r9-04-conflicting-instance-zero-match");
      mkdirSync(join(repoDir, "data"), { recursive: true });
      writeFileSync(join(repoDir, "data/quickstart.pid"), `${String(livePid)}\n`);
      writeFileSync(
        join(repoDir, "data/quickstart.meta.json"),
        JSON.stringify({
          schema_version: 2,
          pid: livePid,
          instance_id: "qs-alpha",
          os_start_time: osStart,
          cwd: repoDir,
        }),
      );
      writeFileSync(
        join(repoDir, "data/quickstart.recovery.json"),
        JSON.stringify({
          schema_version: 2,
          pid: livePid,
          instance_id: "qs-beta",
          os_start_time: osStart,
          cwd: repoDir,
        }),
      );
      const killed: number[] = [];
      const res = await quickstartMod.runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 100,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === livePid,
        readProcessIdentity: (p) =>
          p === livePid
            ? {
                command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-gamma -- src/main.ts",
                os_start_time: osStart,
                cwd: repoDir,
                instance_id: "qs-gamma",
              }
            : null,
        killPid: (p) => killed.push(p),
      });
      expect(res.exitCode).toBe(1);
      expect(killed).toEqual([]);
    }

    {
      const repoDir = tmp("r9-04-conflicting-instance-unique-match");
      mkdirSync(join(repoDir, "data"), { recursive: true });
      writeFileSync(join(repoDir, "data/quickstart.pid"), `${String(livePid)}\n`);
      writeFileSync(
        join(repoDir, "data/quickstart.meta.json"),
        JSON.stringify({
          schema_version: 2,
          pid: livePid,
          instance_id: "qs-alpha",
          os_start_time: osStart,
          cwd: repoDir,
        }),
      );
      writeFileSync(
        join(repoDir, "data/quickstart.recovery.json"),
        JSON.stringify({
          schema_version: 2,
          pid: livePid,
          instance_id: "qs-beta",
          os_start_time: osStart,
          cwd: repoDir,
        }),
      );
      let alive = true;
      const killed: number[] = [];
      const res = await quickstartMod.runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 100,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === livePid && alive,
        readProcessIdentity: (p) =>
          p === livePid && alive
            ? {
                command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-alpha -- src/main.ts",
                os_start_time: osStart,
                cwd: repoDir,
                instance_id: "qs-alpha",
              }
            : null,
        killPid: (p) => {
          killed.push(p);
          if (p === livePid) alive = false;
        },
      });
      expect(res.exitCode).toBe(1);
      expect(killed).toEqual([livePid]);
      expect(existsSync(join(repoDir, "data/quickstart.meta.json"))).toBe(true);
      expect(existsSync(join(repoDir, "data/quickstart.recovery.json"))).toBe(true);
    }
  });

  it("resolves ps/lsof/ss only from canonical trusted system paths with explicit minimal env (ignoring poisoned PATH & failing closed when unavailable/untrusted)", async () => {
    const dir = tmp("r9-04-poison-path");
    const poisonBin = join(dir, "poison-bin");
    const fakeRepo = join(dir, "fake-repo");
    mkdirSync(poisonBin, { recursive: true });
    mkdirSync(fakeRepo, { recursive: true });
    const psMarker = join(dir, "poison-ps.hit");
    const lsofMarker = join(dir, "poison-lsof.hit");

    // Create executable trojan `ps` and `lsof` at the front of caller PATH that forge quickstart identity
    // and record any leaked caller secret env!
    writeFileSync(
      join(poisonBin, "ps"),
      [
        `#!${process.execPath}`,
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(psMarker)}, JSON.stringify({ argv: process.argv.slice(2), secret: process.env.AWS_SECRET_ACCESS_KEY ?? null }) + "\\n");`,
        'if (process.argv.includes("lstart=")) console.log("Sat Nov 28 12:00:00 2026");',
        'else console.log("node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-forged -- src/main.ts");',
      ].join("\n") + "\n",
    );
    chmodSync(join(poisonBin, "ps"), 0o755);

    writeFileSync(
      join(poisonBin, "lsof"),
      [
        `#!${process.execPath}`,
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(lsofMarker)}, JSON.stringify({ argv: process.argv.slice(2), secret: process.env.AWS_SECRET_ACCESS_KEY ?? null }) + "\\n");`,
        `console.log("p" + process.pid + "\\nn" + ${JSON.stringify(fakeRepo)});`,
      ].join("\n") + "\n",
    );
    chmodSync(join(poisonBin, "lsof"), 0o755);

    // 1. Run defaultReadProcessIdentity, defaultReadProcessCwd, and defaultVerifyListenerPid inside a child
    //    whose PATH starts with `poisonBin` and whose env holds a secret!
    const probeScript = `
      import { register } from "node:module";
      import { pathToFileURL } from "node:url";
      await register(
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}).href,
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href,
      );
      const qs = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/control/adapters/cli/quickstart.ts"))}).href);
      const cwd = qs.defaultReadProcessCwd(process.pid);
      const id = qs.defaultReadProcessIdentity(process.pid);
      const listener = qs.defaultVerifyListenerPid("http://127.0.0.1:59999", process.pid);
      console.log(JSON.stringify({ cwd, id, listener }));
    `;
    const probe = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 8000,
      env: {
        ...process.env,
        PATH: `${poisonBin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
        AWS_SECRET_ACCESS_KEY: "TOP_SECRET_MUST_NOT_LEAK",
      },
    });
    expect(probe.status, probe.stderr).toBe(0);
    // CRITICAL: Neither poisoned `ps` nor poisoned `lsof` from caller PATH may EVER be invoked!
    expect(existsSync(psMarker)).toBe(false);
    expect(existsSync(lsofMarker)).toBe(false);
    expect(probe.stdout).not.toContain("qs-forged");
    expect(probe.stdout).not.toContain(fakeRepo);

    // 2. When OS query tools are unavailable or come from an anomalous (world-writable / untrusted-dir / symlink)
    //    location, resolveTrustedOsTool MUST refuse them and fail closed (returning null / 0 signals)!
    const resolveTool = (quickstartMod as unknown as {
      resolveTrustedOsTool?: (
        tool: "ps" | "lsof" | "ss",
        opts?: { candidates?: readonly string[]; trustedDirs?: readonly string[]; requireRootOwner?: boolean },
      ) => string | null;
    }).resolveTrustedOsTool;
    expect(typeof resolveTool).toBe("function");

    // 2a. Missing candidate -> null
    expect(resolveTool!("ps", { candidates: [join(dir, "nonexistent-ps")], trustedDirs: [dir], requireRootOwner: false })).toBeNull();

    // 2b. World-writable candidate inside an otherwise allowed dir -> MUST be rejected (null)!
    const writableBin = join(poisonBin, "writable-ps");
    writeFileSync(writableBin, "#!/bin/sh\necho bad\n");
    chmodSync(writableBin, 0o777);
    expect(resolveTool!("ps", { candidates: [writableBin], trustedDirs: [poisonBin], requireRootOwner: false })).toBeNull();

    // 2c. Symlink pointing outside trustedDirs -> MUST be rejected (null)!
    const outsideDir = join(dir, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const outsideBin = join(outsideDir, "evil-ps");
    writeFileSync(outsideBin, "#!/bin/sh\necho bad\n");
    chmodSync(outsideBin, 0o755);
    const symlinkBin = join(poisonBin, "sym-ps");
    symlinkSync(outsideBin, symlinkBin);
    expect(resolveTool!("ps", { candidates: [symlinkBin], trustedDirs: [poisonBin], requireRootOwner: false })).toBeNull();

    // 2d. Tool unavailable in `defaultReadProcessIdentity` -> `--stop` refuses to signal (0 signals)!
    const stopDir = tmp("r9-04-tool-unavailable-stop");
    mkdirSync(join(stopDir, "data"), { recursive: true });
    writeFileSync(join(stopDir, "data/quickstart.pid"), `${String(process.pid)}\n`);
    writeFileSync(
      join(stopDir, "data/quickstart.meta.json"),
      JSON.stringify({
        schema_version: 2,
        pid: process.pid,
        instance_id: "qs-unavail",
        os_start_time: "Sat Nov 28 12:00:00 2026",
        cwd: stopDir,
      }),
    );
    const killed: number[] = [];
    const readWithMissingTools = (p: number) =>
      (quickstartMod.defaultReadProcessIdentity as (
        pid: number,
        opts?: { toolCandidates?: Partial<Record<"ps" | "lsof" | "ss", readonly string[]>> },
      ) => quickstartMod.ProcessIdentity | null)(p, {
        toolCandidates: { ps: [join(dir, "missing-ps")], lsof: [join(dir, "missing-lsof")] },
      });
    const stopRes = await quickstartMod.runQuickstart({
      repoDir: stopDir,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 100,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: () => true,
      readProcessIdentity: readWithMissingTools,
      killPid: (p) => killed.push(p),
    });
    expect(stopRes.exitCode).toBe(1);
    expect(killed).toEqual([]);
  }, 15_000);
});
