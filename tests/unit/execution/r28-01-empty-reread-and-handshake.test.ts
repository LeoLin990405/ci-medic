// R28-01: an empty fresh group reread never authorizes SIGKILL(-pgid) from the
// previous outbox scan. A reused PGID that is still alive is unconfirmed with
// zero whole-group signals. A handshake that never reaches Group A verification
// signals only the direct child, never -pid.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type { ProcessControl, ScannedProcess } from "../../../src/execution/ports/process-control.js";

const START = "1764200000.000701";
const OUTBOX = "o_r28_01";
const tmpDirs: string[] = [];
const strayPids: number[] = [];

function makeTemp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const pid of strayPids.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function member(pid: number, pgid: number): ScannedProcess {
  return {
    pid,
    pgid,
    startTime: START,
    cpuSeconds: 0,
    rssMib: 1,
    command: `node --outbox ${OUTBOX}`,
    hasEnvMarker: true,
    envReadable: true,
  };
}

describe("R28-01 empty reread and handshake group signals", () => {
  it("sends zero SIGKILL when the fresh reread is empty and the PGID is alive again", async () => {
    const signaled: number[] = [];
    let finalScan = false;
    const pc: ProcessControl = {
      async scanByOutbox() {
        finalScan = true;
        return [member(41000, 41000), member(42000, 42000)];
      },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return !finalScan; },
      async signalGroup(pgid) { signaled.push(pgid); },
      async isPidAlive() { return false; },
    };
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: OUTBOX,
      pidRecord: {
        pgid_B: 42000,
        leader_pid: 42000,
        leader_start: START,
        outbox_id: OUTBOX,
      },
      launcherRecord: {
        launcher_pid: 41000,
        launcher_start: START,
        pgid_A: 41000,
        outbox_id: OUTBOX,
      },
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMs: Date.now() + 2_000,
    });
    expect(signaled).toEqual([]);
    expect(res.confirmedGone).toBe(false);
    expect(res.reason).toBe("unconfirmed_ownership");
  }, 10_000);

  it("signals only the direct child when the launcher handshake never verifies Group A", async () => {
    const root = makeTemp("cimedic-r28-01-hs-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    const siblingFile = path.join(root, "sibling.pid");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    const hangLauncher = path.join(root, "hang-launcher.mjs");
    fs.writeFileSync(
      hangLauncher,
      [
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        "const child = spawn(process.execPath, [\"-e\", \"process.on('SIGHUP', () => {}); setInterval(() => {}, 1e9);\"], { stdio: \"ignore\" });",
        `fs.writeFileSync(${JSON.stringify(siblingFile)}, String(child.pid));`,
        "setInterval(() => {}, 1e9);",
        "",
      ].join("\n"),
      "utf8",
    );
    const groupKills: number[] = [];
    const originalKill = process.kill.bind(process);
    const wrapped = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (typeof pid === "number" && pid < 0) groupKills.push(pid);
      return originalKill(pid, signal);
    }) as typeof process.kill;
    process.kill = wrapped;
    try {
      await expect(
        startLauncher({
          dataDir,
          metaDir,
          treeDir,
          tempDir,
          goalId: "g_r28_01_hs",
          taskId: "t_r28_01_hs",
          outboxId: "o_r28_01_hs",
          role: "worker",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          launcherScriptPath: hangLauncher,
          handshakeTimeoutMs: 400,
          useSeatbelt: false,
        }),
      ).rejects.toThrow(/handshake timeout/i);
      expect(groupKills, "whole-group SIGKILL").toEqual([]);
      const sibling = Number(fs.readFileSync(siblingFile, "utf8").trim());
      strayPids.push(sibling);
      let alive = true;
      try { originalKill(sibling, 0); } catch { alive = false; }
      expect(alive, "sibling in the unverified group must survive").toBe(true);
    } finally {
      process.kill = originalKill;
    }
  }, 10_000);
});
