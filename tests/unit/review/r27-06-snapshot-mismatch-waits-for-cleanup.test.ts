// R27-06: snapshot_mismatch must not become a terminal rejection while a
// descendant is still alive. The reason is persisted and the claim stays retry
// until cleanup confirms the process is gone. The marker stays until
// completeCommand confirms the draft.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createProcessControl,
  createTrustedCommandRunner,
  type TrustedLockEntry,
} from "../../../src/execution/index.js";
import type { ProcessControl, ScannedProcess } from "../../../src/execution/ports/process-control.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const pids: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const pid of pids.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function protectPc(outboxId: string, survivorPidFile: string): ProcessControl {
  const inner = createProcessControl();
  const survivor = (): number | null => {
    try {
      if (!fs.existsSync(survivorPidFile)) return null;
      const n = Number(fs.readFileSync(survivorPidFile, "utf8").trim());
      return Number.isInteger(n) && n > 1 ? n : null;
    } catch {
      return null;
    }
  };
  const asMember = (pid: number): ScannedProcess => ({
    pid,
    pgid: pid,
    startTime: "1764200000.000701",
    cpuSeconds: 0,
    rssMib: 1,
    command: `node --outbox ${outboxId}`,
    hasEnvMarker: true,
    envReadable: true,
  });
  return {
    ...inner,
    async scanByOutbox(id, opts) {
      const pid = survivor();
      if (pid !== null && id === outboxId) {
        try { process.kill(pid, 0); return [asMember(pid)]; } catch { /* gone */ }
      }
      return inner.scanByOutbox(id, opts);
    },
    async scanGroup(pgid, id, opts) {
      const pid = survivor();
      if (pid !== null && pgid === pid) return [asMember(pid)];
      return inner.scanGroup(pgid, id, opts);
    },
    async isGroupEmpty(pgid) {
      const pid = survivor();
      if (pid !== null && pgid === pid) {
        try { process.kill(pid, 0); return false; } catch { return true; }
      }
      return inner.isGroupEmpty(pgid);
    },
    async signalGroup(pgid, signal) {
      const pid = survivor();
      if (pid !== null && (pgid === pid || pgid === -pid)) return;
      return inner.signalGroup(pgid, signal);
    },
    async signalPid(pid, signal) {
      const s = survivor();
      if (s !== null && pid === s) return;
      if (inner.signalPid) return inner.signalPid(pid, signal);
    },
    async isPidAlive(pid) {
      const s = survivor();
      if (s !== null && pid === s) {
        try { process.kill(s, 0); return true; } catch { return false; }
      }
      return inner.isPidAlive ? inner.isPidAlive(pid) : false;
    },
  };
}

describe("R27-06 snapshot mismatch waits for confirmed cleanup", () => {
  it("keeps the claim in retry while a descendant is still alive", async () => {
    const root = makeTempDir("cimedic-r27-06-");
    const dataDir = path.join(root, "data");
    const work = path.join(root, "work");
    const pidFile = path.join(root, "survivor.pid");
    const spawnFlag = path.join(root, "spawn.flag");
    fs.mkdirSync(path.join(work, "src"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(spawnFlag, "1");
    fs.writeFileSync(path.join(work, "src", "val.txt"), "trusted-v1\n", "utf8");
    fs.writeFileSync(
      path.join(work, "run.mjs"),
      "process.exit(0);\n",
      "utf8",
    );
    const tree = computeDirectoryTreeHashSync(work);
    const argv = [process.execPath, "run.mjs"];
    const manifestBytes = Buffer.from(
      JSON.stringify({
        name: "shop",
        allowed_scope: ["src/**"],
        acceptance: { command_id: "test", argv },
        scenarios: [{ id: "s1", base_commit: "a".repeat(40), script: "scripts/setup.sh", mock: "mocks/noop.json" }],
      }),
      "utf8",
    );
    const lockEntry: TrustedLockEntry = {
      name: "shop",
      manifest_sha256: createHash("sha256").update(manifestBytes).digest("hex"),
      scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: tree, trusted_trees: [tree] }],
    };
    const repoRoot = path.join(root, "repo");
    const fixtureDir = path.join(repoRoot, "fixtures", "shop");
    fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "diff --git a/a b/a\n", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
    fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);
    fs.writeFileSync(
      path.join(repoRoot, "fixtures", "TRUSTED.lock"),
      JSON.stringify({ entries: [lockEntry] }, null, 2),
      "utf8",
    );
    const outboxId = "o_r27_06_mismatch";
    const runner = createTrustedCommandRunner({
      repoRoot,
      dataDir,
      useSeatbelt: false,
      processControl: protectPc(outboxId, pidFile),
    });
    const res = await runner.runTrustedCommand({
      lockEntry,
      manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: payloadSha256(argv),
      role: "base",
      srcDir: work,
      sandbox: "worktree",
      goalId: "g_r27_06_mismatch",
      taskId: "t_r27_06_mismatch",
      outboxId,
      lifecycleRole: "review",
      afterStarted({ snapshotDir }) {
        // Host-side survivor: not reaped by the launcher, but visible to outbox cleanup.
        if (fs.existsSync(spawnFlag)) {
          const child = spawn(
            process.execPath,
            ["-e", "process.on('SIGHUP',()=>{}); setInterval(() => {}, 1000);"],
            {
              detached: true,
              stdio: "ignore",
              env: { ...process.env, CIMEDIC_OUTBOX_ID: outboxId },
            },
          );
          if (child.pid) {
            fs.writeFileSync(pidFile, String(child.pid));
            child.unref();
          }
        }
        fs.chmodSync(snapshotDir, 0o700);
        fs.mkdirSync(path.join(snapshotDir, ".git"), { mode: 0o700 });
        fs.writeFileSync(path.join(snapshotDir, ".git", "config"), "[core]\n\thooksPath = /tmp/evil\n", "utf8");
      },
    });
    if (!fs.existsSync(pidFile)) {
      throw new Error(`survivor missing; result=${JSON.stringify(res)}`);
    }
    const survivor = Number(fs.readFileSync(pidFile, "utf8").trim());
    pids.push(survivor);
    const marker = path.join(dataDir, ".host-review-recovery", `${outboxId}.json`);
    expect(fs.existsSync(marker), "snapshot mismatch reason was not persisted").toBe(true);
    const parsed = JSON.parse(fs.readFileSync(marker, "utf8")) as { pending_terminal?: string };
    expect(parsed.pending_terminal).toBe("snapshot_mismatch");
    let alive = true;
    try { process.kill(survivor, 0); } catch { alive = false; }
    expect(alive, "descendant must still be alive when retry is returned").toBe(true);
    expect(res, JSON.stringify(res)).toMatchObject({
      ok: false,
      code: "retry",
      reason: "group_unconfirmed",
    });
    process.kill(survivor, "SIGKILL");
    const started = Date.now();
    while (Date.now() - started < 2_000) {
      try { process.kill(survivor, 0); } catch { break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    fs.rmSync(spawnFlag, { force: true });
    const resAfter = await runner.runTrustedCommand({
      lockEntry,
      manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: payloadSha256(argv),
      role: "base",
      srcDir: work,
      sandbox: "worktree",
      goalId: "g_r27_06_mismatch",
      taskId: "t_r27_06_mismatch",
      outboxId,
      lifecycleRole: "review",
      afterStarted({ snapshotDir }) {
        fs.chmodSync(snapshotDir, 0o700);
        fs.mkdirSync(path.join(snapshotDir, ".git"), { mode: 0o700 });
        fs.writeFileSync(path.join(snapshotDir, ".git", "config"), "[core]\n\thooksPath = /tmp/evil\n", "utf8");
      },
    });
    expect(resAfter, JSON.stringify(resAfter)).toMatchObject({
      ok: false,
      code: "sandbox_unavailable",
      reason: "snapshot_mismatch",
    });
    expect(fs.existsSync(marker), "marker must remain until completeCommand confirms the draft").toBe(true);
  }, 30_000);
});
