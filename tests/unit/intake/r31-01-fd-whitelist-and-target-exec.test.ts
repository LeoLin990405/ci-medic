// R31-01: the Linux subreaper child keeps only the bootstrap FDs, and exec proof is the
// target execve inside exec-helper — not the Python exec of the Node shim.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LINUX_SUBREAPER_PY } from "../../../src/intake/index.js";

const NODE_BIN = (process as unknown as { execPath: string }).execPath;
const HELPER = join(import.meta.dirname, "../../../src/intake/adapters/local-ci/exec-helper.mjs");

function runPy(env: Record<string, string>) {
  const tmp = mkdtempSync(join(tmpdir(), "cimedic-r31-01-"));
  try {
    return spawnSync("python3", ["-I", "-S", "-c", LINUX_SUBREAPER_PY], {
      env: { ...process.env, ...env },
      encoding: "utf8",
      cwd: tmp,
      timeout: 20_000,
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("R31-01 FD whitelist and target execve proof", () => {
  it("the forked child sees FD 6 and FD 7 closed, and the supervisor close is the status-pipe EOF", () => {
    const ran = runPy({ CIMEDIC_SUBREAPER_FD_WHITELIST_SELFTEST: "1" });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    expect(ran.stdout).toContain("FD6_CLOSED");
    expect(ran.stdout).toContain("FD7_CLOSED");
    expect(ran.stdout).toContain("STATUS_EOF");
  }, 25_000);

  it("rapid exit 200 after the target execve is exec_started", () => {
    const ran = runPy({
      CIMEDIC_SUBREAPER_TWO_STAGE_SELFTEST: "1",
      CIMEDIC_TWO_STAGE_MODE: "exit200",
      CIMEDIC_NODE: NODE_BIN,
      CIMEDIC_EXEC_HELPER: HELPER,
    });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    expect(ran.stdout).toContain("TWO_STAGE exit200 exec_started");
  }, 25_000);

  it("a failed target execve is spawn_failed", () => {
    const ran = runPy({
      CIMEDIC_SUBREAPER_TWO_STAGE_SELFTEST: "1",
      CIMEDIC_TWO_STAGE_MODE: "fail",
      CIMEDIC_NODE: NODE_BIN,
      CIMEDIC_EXEC_HELPER: HELPER,
    });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    expect(ran.stdout).toContain("TWO_STAGE fail spawn_failed");
  }, 25_000);

  it("a kill after shim X and before the target execve is spawn_failed", () => {
    const ran = runPy({
      CIMEDIC_SUBREAPER_TWO_STAGE_SELFTEST: "1",
      CIMEDIC_TWO_STAGE_MODE: "killgap",
      CIMEDIC_NODE: NODE_BIN,
      CIMEDIC_EXEC_HELPER: HELPER,
    });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    expect(ran.stdout).toContain("TWO_STAGE killgap spawn_failed");
  }, 25_000);
});
