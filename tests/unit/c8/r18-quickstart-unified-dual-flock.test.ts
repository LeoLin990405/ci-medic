// R19-01: --stop must hold authoritative repo-root flock; corrupt root flock still refuses signals (0 POST-equivalent: 0 signals).
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function writeMinimalEnv(repoDir: string): void {
  writeFileSync(
    join(repoDir, ".env"),
    "CIMEDIC_LLM_PROVIDER=scripted\nDATABASE_URL=postgres://app:pw@127.0.0.1:5432/cimedic\n",
  );
}

describe("R19-01: root-authoritative quickstart --stop with corrupt root flock", () => {
  it("emits 0 signals when repo-root .quickstart.op.flock is symlinked even if data/quickstart.op.flock is healthy", async () => {
    const repoDir = tmp("r18-04-stop-symlink-root-flock");
    writeMinimalEnv(repoDir);
    mkdirSync(join(repoDir, "data"), { recursive: true });
    writeFileSync(join(repoDir, "data", "quickstart.pid"), `${String(process.pid)}\n`);
    writeFileSync(
      join(repoDir, "data", "quickstart.meta.json"),
      `${JSON.stringify({ pid: process.pid, instance_id: "r18-04-inst", os_start_time: "Sat Nov 28 22:00:00 2026" })}\n`,
    );
    const outside = tmp("r18-04-victim");
    const victimFlock = join(outside, "victim-root-flock.txt");
    writeFileSync(victimFlock, "ROOT_FLOCK_VICTIM\n");
    symlinkSync(victimFlock, join(repoDir, ".quickstart.op.flock"));
    const signals: Array<{ pid: number; sig: string }> = [];
    const res = await runQuickstart({
      repoDir,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 100,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: () => true,
      readProcessIdentity: (p) =>
        p === process.pid
          ? {
              command: "node src/main.ts",
              os_start_time: "Sat Nov 28 22:00:00 2026",
              cwd: repoDir,
              instance_id: "r18-04-inst",
            }
          : null,
      killPid: (p, sig) => {
        signals.push({ pid: p, sig });
      },
    });
    expect(res.exitCode).toBe(1);
    expect(signals).toEqual([]);
  });
});