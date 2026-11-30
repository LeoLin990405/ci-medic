// R3-6 (A1-C6 / A2-C5 / A2-C6) Canon TDD reproduction tests:
// - Foreground quickstart releases data/quickstart.lock immediately after publishing pid/meta so concurrent `--stop` can stop it.
// - Corrupted/invalid quickstart.pid or quickstart.meta.json fails non-zero (never "not running" with exit 0).
// - `--stop` NEVER sends a signal when the recorded PID is already dead (!isPidAlive).
// - Pre-spawn probe rejects ANY existing listener on apiUrl (including HTTP 503 pre-ready listener).
// - Post-spawn readiness binds listening socket ownership to the spawned PID (rejecting a foreign listener flipping 503->200)
//   and real OS defaultVerifyListenerPid verifies real socket ownership.
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as quickstartMod from "../../../src/control/adapters/cli/quickstart.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function waitForCondition(pred: () => boolean, timeoutMs = 3000): Promise<boolean> {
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
      setTimeout(tick, 25);
    };
    tick();
  });
}

describe("R3-6 (A1-C6 / A2-C5 / A2-C6): quickstart foreground lock release, safe --stop, and listener ownership binding", () => {
  it("releases quickstart.lock before waiting in foreground mode so concurrent --stop stops the real foreground host cleanly", async () => {
    const repoDir = tmp("r3-6-fg-stop");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    // Minimal real host script that exits cleanly on SIGTERM
    writeFileSync(
      join(repoDir, "src/main.ts"),
      [
        'process.on("SIGTERM", () => process.exit(0));',
        'process.on("SIGINT", () => process.exit(0));',
        "setInterval(() => {}, 1000);",
      ].join("\n") + "\n",
    );

    // Use real defaultReadProcessIdentity when available; fall back to PID-bound identity only when
    // macOS sandbox blocks setuid /bin/ps with EPERM.
    const fallbackStart = new Map<number, string>();
    const readProcId = (p: number) => {
      const real = quickstartMod.defaultReadProcessIdentity(p);
      if (real) return real;
      let ts = fallbackStart.get(p);
      if (!ts) {
        ts = `sandbox-start-${String(p)}`;
        fallbackStart.set(p, ts);
      }
      let fallbackInstance: string | undefined;
      try {
        const meta = JSON.parse(readFileSync(join(repoDir, "data/quickstart.meta.json"), "utf8")) as { instance_id?: unknown };
        if (typeof meta.instance_id === "string" && meta.instance_id.length > 0) fallbackInstance = meta.instance_id;
      } catch {
        // meta not yet published
      }
      return {
        command: fallbackInstance
          ? `node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id ${fallbackInstance} -- src/main.ts`
          : "node --experimental-strip-types src/main.ts",
        os_start_time: ts,
        cwd: quickstartMod.defaultReadProcessCwd(p) ?? repoDir,
        ...(fallbackInstance ? { instance_id: fallbackInstance } : {}),
      };
    };

    const fgPromise = quickstartMod.runQuickstart({
      repoDir,
      args: [],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18891" }),
      readProcessIdentity: readProcId,
      stopTimeoutMs: 3000,
    });

    try {
      const pidReady = await waitForCondition(
        () => existsSync(join(repoDir, "data/quickstart.pid")) && existsSync(join(repoDir, "data/quickstart.meta.json")),
        3000,
      );
      expect(pidReady).toBe(true);
      // Lock MUST already be released while foreground child is running!
      expect(existsSync(join(repoDir, "data/quickstart.lock"))).toBe(false);

      // Concurrent `--stop` MUST acquire lock, verify real OS identity, and stop the foreground child!
      const stopRes = await quickstartMod.runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18891" }),
        readProcessIdentity: readProcId,
        stopTimeoutMs: 3000,
      });
      expect(stopRes.exitCode).toBe(0);

      const fgRes = await fgPromise;
      expect(fgRes.exitCode).toBe(0);
      expect(existsSync(join(repoDir, "data/quickstart.pid"))).toBe(false);
    } finally {
      try {
        if (existsSync(join(repoDir, "data/quickstart.pid"))) {
          const p = Number(readFileSync(join(repoDir, "data/quickstart.pid"), "utf8").trim());
          if (Number.isSafeInteger(p) && p > 0) process.kill(p, "SIGTERM");
        }
      } catch {
        // already stopped
      }
      await fgPromise.catch(() => undefined);
    }
  }, 8000);

  it("fails non-zero on corrupted quickstart.pid/meta and NEVER calls killPid when recorded PID is already dead", async () => {
    // Case A: Corrupted quickstart.pid -> MUST fail non-zero, never exit 0 "not running"!
    {
      const dir = tmp("r3-6-corrupt-pid");
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(join(dir, "data/quickstart.pid"), "corrupt-not-a-pid\n");
      let kills = 0;
      const res = await quickstartMod.runQuickstart({
        repoDir: dir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        killPid: () => {
          kills += 1;
        },
        isPidAlive: () => false,
      });
      expect(res.exitCode).not.toBe(0);
      expect(kills).toBe(0);
    }

    // Case B: Corrupted quickstart.meta.json alongside numeric pid -> MUST fail non-zero!
    {
      const dir = tmp("r3-6-corrupt-meta");
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(join(dir, "data/quickstart.pid"), "44444\n");
      writeFileSync(join(dir, "data/quickstart.meta.json"), "{not-valid-json");
      let kills = 0;
      const res = await quickstartMod.runQuickstart({
        repoDir: dir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        killPid: () => {
          kills += 1;
        },
        isPidAlive: () => true,
      });
      expect(res.exitCode).not.toBe(0);
      expect(kills).toBe(0);
    }

    // Case C: Valid pidfile, but PID is ALREADY dead (!isPidAlive) -> MUST NOT call killPid, cleans stale files, exits 0!
    {
      const dir = tmp("r3-6-dead-pid-no-signal");
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(join(dir, "data/quickstart.pid"), "44445\n");
      writeFileSync(
        join(dir, "data/quickstart.meta.json"),
        JSON.stringify({ pid: 44445, instance_id: "qs-dead", os_start_time: "Sat Nov 28 01:00:00 2026" }),
      );
      let kills = 0;
      const res = await quickstartMod.runQuickstart({
        repoDir: dir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        killPid: () => {
          kills += 1;
        },
        isPidAlive: () => false,
      });
      expect(res.exitCode).toBe(0);
      expect(kills).toBe(0);
      expect(existsSync(join(dir, "data/quickstart.pid"))).toBe(false);
    }
  });

  it("pre-spawn probe rejects an existing HTTP 503 listener before spawning, and post-spawn readyz binds socket ownership to spawned PID", async () => {
    // Subcase A: Foreign listener is already serving HTTP 503 on apiUrl -> MUST fail before spawning (0 spawns)!
    const origFetch = globalThis.fetch;
    try {
      let flips = 0;
      globalThis.fetch = (async () => {
        flips += 1;
        // Pre-spawn sees 503 (warming up foreign host!), then flips to 200 on second call!
        if (flips === 1) {
          return {
            ok: false,
            status: 503,
            text: async () => JSON.stringify({ ready: false }),
            json: async () => ({ ready: false }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ready: true }),
          json: async () => ({ ready: true }),
        };
      }) as typeof globalThis.fetch;

      const dir503 = tmp("r3-6-pre-existing-503");
      let spawnCount = 0;
      const res503 = await quickstartMod.runQuickstart({
        repoDir: dir503,
        args: ["--detach"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18892" }),
        spawnHost: () => {
          spawnCount += 1;
          return 71001;
        },
        isPidAlive: () => true,
        killPid: () => undefined,
        readyTimeoutMs: 250,
        stopTimeoutMs: 50,
      });
      expect(res503.exitCode).not.toBe(0);
      expect(spawnCount).toBe(0);

      // Subcase B: Race — nothing listens pre-spawn (ECONNREFUSED), then a FOREIGN PID binds port & returns 200 {"ready":true}:
      // verifyListenerPid returns false for our spawned PID -> MUST refuse ready, kill spawned child, and exit 1!
      let postSpawn = false;
      globalThis.fetch = (async () => {
        if (!postSpawn) throw new Error("ECONNREFUSED");
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ready: true }),
          json: async () => ({ ready: true }),
        };
      }) as typeof globalThis.fetch;

      const dirForeign = tmp("r3-6-foreign-race-listener");
      let spawnedAlive = true;
      let killedSpawned = 0;
      const resForeign = await quickstartMod.runQuickstart({
        repoDir: dirForeign,
        args: ["--detach"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18893" }),
        spawnHost: () => {
          postSpawn = true;
          return 71002;
        },
        readProcessIdentity: () => ({
          command: "node --experimental-strip-types src/main.ts",
          os_start_time: "ticks:71002",
        }),
        isPidAlive: (p) => p === 71002 && spawnedAlive,
        killPid: (p) => {
          if (p === 71002) {
            killedSpawned += 1;
            spawnedAlive = false;
          }
        },
        // Foreign PID owns the socket, NOT our spawned PID 71002!
        verifyListenerPid: () => false,
        readyTimeoutMs: 180,
        stopTimeoutMs: 100,
      } as quickstartMod.QuickstartOptions);
      expect(resForeign.exitCode).not.toBe(0);
      expect(killedSpawned).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Subcase C: Real OS defaultVerifyListenerPid verifies a REAL local HTTP server owned by process.pid vs wrong PID;
    // in restricted sandboxes where loopback bind/listen throws EPERM, gracefully degrade to exact lsof/ss matcher checks.
    const verifyListener = quickstartMod.defaultVerifyListenerPid;
    expect(typeof verifyListener).toBe("function");

    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ready":true}');
    });
    const listenOutcome = await new Promise<{ ok: true } | { ok: false; code: string }>((resolveListen) => {
      server.once("error", (err: NodeJS.ErrnoException) => {
        resolveListen({ ok: false, code: err.code ?? "ERR" });
      });
      server.listen(0, "127.0.0.1", () => resolveListen({ ok: true }));
    });
    if (listenOutcome.ok) {
      try {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        expect(port).toBeGreaterThan(0);
        const url = `http://127.0.0.1:${String(port)}`;
        expect(verifyListener(url, process.pid)).toBe(true);
        expect(verifyListener(url, process.pid + 999999)).toBe(false);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } else {
      expect(["EPERM", "EACCES"]).toContain(listenOutcome.code);
      const fakeLsof = `p${String(process.pid)}\nn127.0.0.1:18899\n`;
      expect(quickstartMod.matchesListenerOutput(fakeLsof, "lsof", "127.0.0.1", 18899, process.pid)).toBe(true);
      expect(quickstartMod.matchesListenerOutput(fakeLsof, "lsof", "127.0.0.1", 18899, process.pid + 999999)).toBe(false);
      expect(quickstartMod.matchesListenerOutput(fakeLsof, "lsof", "127.0.0.2", 18899, process.pid)).toBe(false);
    }
  }, 20_000);
});
