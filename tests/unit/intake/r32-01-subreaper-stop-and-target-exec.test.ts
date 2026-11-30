// R32-01: the production subreaper poll loop and the launcher RX+EOF convergence.
// SIGTERM must enter terminate+reap immediately. Exec proof is the target execve
// (empty CLOEXEC proof), never a Python->Node /proc cmdline change, and never a
// failed proof handle. The S5 status bytes stay R / X / E:.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LINUX_SUBREAPER_PY } from "../../../src/intake/index.js";

const NODE_BIN = (process as unknown as { execPath: string }).execPath;
const HELPER = join(import.meta.dirname, "../../../src/intake/adapters/local-ci/exec-helper.mjs");

function runPy(env: Record<string, string>) {
  const tmp = mkdtempSync(join(tmpdir(), "cimedic-r32-01-"));
  try {
    return spawnSync("python3", ["-I", "-S", "-c", LINUX_SUBREAPER_PY], {
      env: { ...process.env, ...env, CIMEDIC_SUBREAPER_PROD_WATCH_SELFTEST: "1" },
      encoding: "utf8",
      cwd: tmp,
      timeout: 20_000,
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("R32-01 production subreaper loop and launcher convergence", () => {
  it("rapid exit 200 after the target execve is exec_started through the production watch loop", async () => {
    const ran = runPy({
      CIMEDIC_PROD_WATCH_MODE: "exit200",
      CIMEDIC_NODE: NODE_BIN,
      CIMEDIC_EXEC_HELPER: HELPER,
    });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    expect(ran.stdout).toContain("PROD_LOOP");
    expect(ran.stdout).toContain("PROD_WATCH exit200 exec_started");
    expect(ran.stdout).toContain("WORKER_EXEC_CONFIRMED");
    const { linuxSubreaperCountsAsStarted } = await import(
      "../../../src/intake/adapters/local-ci/launcher.mjs"
    );
    expect(
      linuxSubreaperCountsAsStarted({
        execStatusBuf: "RX",
        execStatusEnded: true,
        workerExecConfirmed: true,
        workerExitSignal: null,
        childExitSignal: null,
        failureReported: false,
        execStarted: false,
        isLinuxSubreaper: true,
        childExited: true,
        childExitCode: 200,
      }),
    ).toBe(true);
  }, 25_000);

  it("a failed target execve is spawn_failed and does not confirm", async () => {
    const ran = runPy({
      CIMEDIC_PROD_WATCH_MODE: "fail",
      CIMEDIC_NODE: NODE_BIN,
      CIMEDIC_EXEC_HELPER: HELPER,
    });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    expect(ran.stdout).toContain("PROD_LOOP");
    expect(ran.stdout).toContain("PROD_WATCH fail spawn_failed");
    expect(ran.stdout).not.toContain("WORKER_EXEC_CONFIRMED");
    const { linuxSubreaperCountsAsStarted } = await import(
      "../../../src/intake/adapters/local-ci/launcher.mjs"
    );
    expect(
      linuxSubreaperCountsAsStarted({
        execStatusBuf: "RXE:exec",
        execStatusEnded: true,
        workerExecConfirmed: false,
        workerExitSignal: null,
        childExitSignal: null,
        failureReported: true,
        execStarted: false,
        isLinuxSubreaper: true,
        childExited: true,
        childExitCode: 127,
      }),
    ).toBe(false);
  }, 25_000);

  it("a kill after shim X and before the target execve is not exec_started", async () => {
    const ran = runPy({
      CIMEDIC_PROD_WATCH_MODE: "killgap",
      CIMEDIC_NODE: NODE_BIN,
      CIMEDIC_EXEC_HELPER: HELPER,
    });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    expect(ran.stdout).toContain("PROD_LOOP");
    expect(ran.stdout).toContain("PROD_WATCH killgap spawn_failed");
    expect(ran.stdout).not.toContain("WORKER_EXEC_CONFIRMED");
    const { linuxSubreaperCountsAsStarted } = await import(
      "../../../src/intake/adapters/local-ci/launcher.mjs"
    );
    // FD 4 has already delivered RX+EOF. The signal frame has not been applied yet.
    // A shim-transition confirmation must not make the launcher count the run as started.
    expect(
      linuxSubreaperCountsAsStarted({
        execStatusBuf: "RX",
        execStatusEnded: true,
        workerExecConfirmed: ran.stdout.includes("WORKER_EXEC_CONFIRMED"),
        workerExitSignal: null,
        childExitSignal: null,
        failureReported: false,
        execStarted: false,
        isLinuxSubreaper: true,
        childExited: false,
        childExitCode: null,
      }),
    ).toBe(false);
  }, 25_000);

  it("a proof-handle failure never confirms, even if the cmdline changed", () => {
    const ran = runPy({ CIMEDIC_PROD_WATCH_MODE: "prooffail" });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    expect(ran.stdout).toContain("PROD_LOOP");
    expect(ran.stdout).toContain("PROD_WATCH prooffail spawn_failed");
    expect(ran.stdout).not.toContain("WORKER_EXEC_CONFIRMED");
  }, 25_000);

  it("SIGTERM enters terminate+reap immediately and writes the durable receipt before the supervisor pipe closes", () => {
    const ran = runPy({ CIMEDIC_PROD_WATCH_MODE: "sigterm" });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    expect(ran.stdout).toContain("PROD_LOOP");
    expect(ran.stdout).toContain("PROD_WATCH sigterm confirmed");
    expect(ran.stdout).toContain("REAP_RECEIPT");
    expect(ran.stdout).toContain("CHILD_DEAD");
    expect(ran.stdout).not.toContain("WORKER_EXEC_CONFIRMED");
  }, 25_000);
});
