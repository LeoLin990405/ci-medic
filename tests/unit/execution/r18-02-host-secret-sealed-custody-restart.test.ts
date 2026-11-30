// R18-02 (Auditor 1 #2, Auditor 2 #3 / C6-TR-03a[d-e], C6-REV-08a[a,d,f], C6-SBX-02a[j], R44b):
// 1. Under Seatbelt write confinement, startLauncher seals `.host-custody-keys/<outboxId>.key` and
//    `.host-run-state/<outboxId>.json` with `host_seal_hmac` derived from host-only env material
//    (`CIMEDIC_CUSTODY_MASTER_KEY || DATABASE_URL`, auto-initialized in host RAM if unset), and
//    NEVER forwards `CIMEDIC_*` or `DATABASE_URL` into launcher.js or child env/argv.
// 2. Under `write_confinement === "none"`, startLauncher writes ZERO `.host-custody-keys` file and
//    ZERO `host_seal_hmac`.
// 3. Cross-process disk custody key fallback succeeds ONLY when `host_seal_hmac` verifies with
//    `timingSafeEqual` against the host master secret + Seatbelt confinement; any tampering or wrong/missing
//    host secret fails closed (`undefined` / `unauthenticated: true`).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as custodyRegistry from "../../../src/execution/adapters/process/custody-key-registry.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import { createFsExecutionRuntime } from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const savedEnv = {
  master: process.env["CIMEDIC_CUSTODY_MASTER_KEY"],
  dbUrl: process.env["DATABASE_URL"],
};

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function restoreEnv(): void {
  if (savedEnv.master === undefined) delete process.env["CIMEDIC_CUSTODY_MASTER_KEY"];
  else process.env["CIMEDIC_CUSTODY_MASTER_KEY"] = savedEnv.master;
  if (savedEnv.dbUrl === undefined) delete process.env["DATABASE_URL"];
  else process.env["DATABASE_URL"] = savedEnv.dbUrl;
}

function makeEmptyPc(): ProcessControl {
  return {
    async scanGroup() { return []; },
    async scanByOutbox() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
    async readProcIdentity() { return null; },
    async readProcStartTime() { return null; },
    async signalPid() {},
  };
}

/**
 * Deterministic launcher stub that records the exact launcher process.env + initMsg.env received
 * from launcher-client.ts and writes a real supervisor-HMAC-signed drained `descendants.jsonl`
 * (allowing deterministic Seatbelt seal verification even inside nested sandboxes where sandbox-exec cannot nest).
 */
function writeSealingStubLauncher(stubPath: string, dumpPath: string): void {
  fs.writeFileSync(
    stubPath,
    `import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

let buf = "";
let cfg = null;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "init") {
      cfg = msg;
      fs.writeFileSync(
        ${JSON.stringify(dumpPath)},
        JSON.stringify({ launcherEnv: process.env, initEnv: msg.env, argv: process.argv }),
        "utf8",
      );
      process.stdout.write(JSON.stringify({
        type: "ready",
        launcher_pid: process.pid,
        launcher_start: "1764332000.123456",
        pgid_A: process.pid,
      }) + "\\n");
    } else if (msg.type === "release" && cfg) {
      const keyBuf = Buffer.from(cfg.custodyHmacKey, "hex");
      const sign = (payload) => createHmac("sha256", keyBuf).update(payload).digest("hex");
      const rootPid = process.pid + 10000;
      const leaderStart = "1764332000.654321";
      const rows = [
        JSON.stringify({
          kind: "init",
          root_pid: rootPid,
          leader_start: leaderStart,
          hmac: sign(cfg.outboxId + ":init:" + rootPid + ":" + leaderStart),
        }),
        JSON.stringify({
          kind: "drained",
          count: 0,
          seq: 0,
          root_pid: rootPid,
          hmac: sign(cfg.outboxId + ":drained:0:0:" + rootPid),
        }),
      ].join("\\n") + "\\n";
      fs.writeFileSync(path.join(cfg.metaDir, "descendants.jsonl"), rows, "utf8");
      process.stdout.write(JSON.stringify({
        type: "started",
        pgid: rootPid,
        leader_pid: rootPid,
        leader_start: leaderStart,
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "exited",
        exitCode: 0,
        signal: null,
        groupEmptyConfirmed: true,
      }) + "\\n");
      process.exit(0);
    } else if (msg.type === "abort") {
      process.exit(0);
    }
  }
});
`,
    "utf8",
  );
}

afterEach(async () => {
  restoreEnv();
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R18-02: Host-secret-sealed custody key & run-state persistence across Seatbelt host restarts", () => {
  it("auto-initializes CIMEDIC_CUSTODY_MASTER_KEY on Seatbelt startLauncher, writes host_seal_hmac, never forwards host secrets to launcher/child, and omits seal under write_confinement=none (A1 #2, A2 #3)", async () => {
    const root = makeTempDir("cimedic-r18-02-auto-");
    const dataDir = path.join(root, "data");
    const runtime = createFsExecutionRuntime(dataDir);
    const stubPath = path.join(root, "stub-launcher.mjs");
    const dumpPath = path.join(root, "launcher-env-dump.json");
    writeSealingStubLauncher(stubPath, dumpPath);

    // Case 1: Neither env var set -> Seatbelt startLauncher auto-initializes CIMEDIC_CUSTODY_MASTER_KEY in host RAM,
    // writes host_seal_hmac, and NEVER forwards CIMEDIC_* or DATABASE_URL into launcher.js or initMsg.env!
    delete process.env["CIMEDIC_CUSTODY_MASTER_KEY"];
    delete process.env["DATABASE_URL"];

    const sbOutbox = `o_r18_02_sb_${Date.now()}_${process.pid}`;
    const sbTask = "t_r18_02_sb";
    const sbMeta = runtime.metaDirForTask(sbTask, sbOutbox);
    const sbTree = path.join(dataDir, "workspaces", sbTask, "tree");
    const sbTmp = path.join(dataDir, "workspaces", sbTask, "tmp");
    fs.mkdirSync(sbMeta, { recursive: true });
    fs.mkdirSync(sbTree, { recursive: true });
    fs.mkdirSync(sbTmp, { recursive: true });

    const sbSession = await startLauncher({
      dataDir,
      metaDir: sbMeta,
      treeDir: sbTree,
      tempDir: sbTmp,
      goalId: "g_r18_02_sb",
      taskId: sbTask,
      outboxId: sbOutbox,
      role: "worker",
      useSeatbelt: true,
      preResolvedWriteConfinement: "seatbelt",
      launcherScriptPath: stubPath,
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {
        CIMEDIC_CUSTODY_MASTER_KEY: "should-never-forward",
        CIMEDIC_SECRET_EXTRA: "should-never-forward-2",
        DATABASE_URL: "postgres://should-never-forward/db",
      },
    });
    sessionsToClean.push(sbSession);
    await sbSession.release();
    await sbSession.wait();
    await sbSession.waitLauncherExit();

    const dumpRaw = fs.readFileSync(dumpPath, "utf8");
    expect(dumpRaw).not.toContain("CIMEDIC_CUSTODY_MASTER_KEY");
    expect(dumpRaw).not.toContain("CIMEDIC_SECRET_EXTRA");
    expect(dumpRaw).not.toContain("DATABASE_URL");
    expect(dumpRaw).not.toContain("should-never-forward");

    const sbHostStateRaw = JSON.parse(
      fs.readFileSync(path.join(dataDir, ".host-run-state", `${sbOutbox}.json`), "utf8"),
    ) as Record<string, unknown>;

    if (process.platform === "darwin") {
      expect(typeof process.env["CIMEDIC_CUSTODY_MASTER_KEY"]).toBe("string");
      expect(process.env["CIMEDIC_CUSTODY_MASTER_KEY"]!).toMatch(/^[0-9a-f]{64}$/);
      expect(dumpRaw).not.toContain(process.env["CIMEDIC_CUSTODY_MASTER_KEY"]!);
      expect(typeof sbHostStateRaw["host_seal_hmac"]).toBe("string");
      expect(String(sbHostStateRaw["host_seal_hmac"])).toMatch(/^[0-9a-f]{64}$/);
      expect(fs.existsSync(path.join(dataDir, ".host-custody-keys", `${sbOutbox}.key`))).toBe(true);
    }

    // Case 2: write_confinement="none" -> NEVER writes .host-custody-keys/<outboxId>.key OR host_seal_hmac!
    const noneOutbox = `o_r18_02_none_${Date.now()}_${process.pid}`;
    const noneTask = "t_r18_02_none";
    const noneMeta = runtime.metaDirForTask(noneTask, noneOutbox);
    const noneTree = path.join(dataDir, "workspaces", noneTask, "tree");
    const noneTmp = path.join(dataDir, "workspaces", noneTask, "tmp");
    fs.mkdirSync(noneMeta, { recursive: true });
    fs.mkdirSync(noneTree, { recursive: true });
    fs.mkdirSync(noneTmp, { recursive: true });

    const noneSession = await startLauncher({
      dataDir,
      metaDir: noneMeta,
      treeDir: noneTree,
      tempDir: noneTmp,
      goalId: "g_r18_02_none",
      taskId: noneTask,
      outboxId: noneOutbox,
      role: "worker",
      useSeatbelt: true,
      preResolvedWriteConfinement: "none",
      launcherScriptPath: stubPath,
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {},
    });
    sessionsToClean.push(noneSession);
    await noneSession.release();
    await noneSession.wait();
    await noneSession.waitLauncherExit();

    expect(fs.existsSync(path.join(dataDir, ".host-custody-keys", `${noneOutbox}.key`))).toBe(false);
    const noneHostStateRaw = JSON.parse(
      fs.readFileSync(path.join(dataDir, ".host-run-state", `${noneOutbox}.json`), "utf8"),
    ) as Record<string, unknown>;
    expect(noneHostStateRaw["host_seal_hmac"]).toBeUndefined();
  }, 15_000);

  it("verifies DATABASE_URL-sealed Seatbelt custody keys after memory eviction through registry, fs-runtime, and stopAndConfirmGroupB, while failing closed on wrong/missing secret or tampered state (A1 #2, A2 #3)", async () => {
    if (process.platform !== "darwin") {
      return;
    }

    const root = makeTempDir("cimedic-r18-02-dburl-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r18_02_dburl";
    const taskId = "t_r18_02_dburl";
    const outboxId = `o_r18_02_dburl_${Date.now()}_${process.pid}`;
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const stubPath = path.join(root, "stub-launcher-dburl.mjs");
    const dumpPath = path.join(root, "dump-dburl.json");
    writeSealingStubLauncher(stubPath, dumpPath);

    delete process.env["CIMEDIC_CUSTODY_MASTER_KEY"];
    process.env["DATABASE_URL"] = "postgres://host:secret-pass-r18@127.0.0.1:5432/cimedic";

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId,
      outboxId,
      role: "worker",
      useSeatbelt: true,
      preResolvedWriteConfinement: "seatbelt",
      launcherScriptPath: stubPath,
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {},
    });
    sessionsToClean.push(session);
    const started = await session.release();
    await session.wait();
    await session.waitLauncherExit();

    // Evict in-memory key to simulate cross-process host restart!
    custodyRegistry.evictSupervisorCustodyMemoryKey(outboxId, dataDir);

    // 1. Matching DATABASE_URL -> succeeds in registry, fs-runtime, AND stopAndConfirmGroupB!
    const validKeyInfo = custodyRegistry.getSupervisorCustodyKeyInfo(outboxId, dataDir, {
      allowDiskFallback: true,
      probeSeatbeltFn: () => "seatbelt",
    });
    expect(validKeyInfo).toBeDefined();
    expect(validKeyInfo?.source).toBe("disk");
    expect(validKeyInfo?.key).toBe(session.custodyHmacKey);

    const validSnap = runtime.readTrackedDescendants!(metaDir, {
      outboxId,
      expectedRootPid: started.leaderPid,
      probeSeatbeltFn: () => "seatbelt",
      requireLedger: true,
      requireDrained: true,
    });
    expect(validSnap.unauthenticated).not.toBe(true);
    expect(validSnap.corrupt).not.toBe(true);
    expect(validSnap.drained).toBe(true);

    const stopOk = await stopAndConfirmGroupB({
      processControl: makeEmptyPc(),
      outboxId,
      pidRecord: null,
      launcherRecord: null,
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      readTrackedDescendants: () =>
        runtime.readTrackedDescendants!(metaDir, {
          outboxId,
          expectedRootPid: started.leaderPid,
          probeSeatbeltFn: () => "seatbelt",
          requireLedger: true,
          requireDrained: true,
        }),
    });
    expect(stopOk.confirmedGone).toBe(true);

    // 2. Wrong host secret -> fails closed!
    process.env["DATABASE_URL"] = "postgres://host:DIFFERENT-secret@127.0.0.1:5432/cimedic";
    expect(
      custodyRegistry.getSupervisorCustodyKeyInfo(outboxId, dataDir, {
        allowDiskFallback: true,
        probeSeatbeltFn: () => "seatbelt",
      }),
    ).toBeUndefined();

    // 3. Missing host secret -> fails closed!
    delete process.env["DATABASE_URL"];
    expect(
      custodyRegistry.getSupervisorCustodyKeyInfo(outboxId, dataDir, {
        allowDiskFallback: true,
        probeSeatbeltFn: () => "seatbelt",
      }),
    ).toBeUndefined();

    // 4. Restored secret + tampered bound field (`task_id`) in .host-run-state -> fails closed!
    process.env["DATABASE_URL"] = "postgres://host:secret-pass-r18@127.0.0.1:5432/cimedic";
    const hostStatePath = path.join(dataDir, ".host-run-state", `${outboxId}.json`);
    const tampered = JSON.parse(fs.readFileSync(hostStatePath, "utf8")) as Record<string, unknown>;
    tampered["task_id"] = "t_tampered_other";
    fs.writeFileSync(hostStatePath, `${JSON.stringify(tampered)}\n`, { mode: 0o600 });
    expect(
      custodyRegistry.getSupervisorCustodyKeyInfo(outboxId, dataDir, {
        allowDiskFallback: true,
        probeSeatbeltFn: () => "seatbelt",
      }),
    ).toBeUndefined();
    const tamperedSnap = runtime.readTrackedDescendants!(metaDir, {
      outboxId,
      expectedRootPid: started.leaderPid,
      probeSeatbeltFn: () => "seatbelt",
      requireLedger: true,
      requireDrained: true,
    });
    expect(tamperedSnap.unauthenticated).toBe(true);
  }, 15_000);
});
