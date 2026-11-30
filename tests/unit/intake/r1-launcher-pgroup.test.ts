// R1-3 RED/GREEN tests: local-ci process-group cleanup (timeout, SIGINT/AbortSignal, surviving grandchildren)
// and dedicated fd 3 control channel (anti-stderr-spoofing + wrapper-failed-before-exec rejection).
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { CommandRunnerFactory, resetFixture, runLocalCi } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "./nested-custody-harness.js";

const NODE_BIN = (process as unknown as { execPath: string }).execPath;

function isPidAlive(pid: number): boolean {
  try {
    (process as unknown as { kill(p: number, sig: number): void }).kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code !== "ESRCH";
  }
}

async function waitForFile(filePath: string, timeoutMs = 4000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const text = readFileSync(filePath, "utf8").trim();
      if (text.length > 0) return text;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

async function waitForGrandchildPidFromScratch(
  dataDirPidFile: string,
  pidBase: string,
  timeoutMs = 4000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const candidate of [
      dataDirPidFile,
      join(tmpdir(), pidBase),
      ...readdirSync(tmpdir())
        .filter((ent) => ent.startsWith("cimedic-scratch-"))
        .map((ent) => join(tmpdir(), ent, pidBase)),
    ]) {
      if (!existsSync(candidate)) continue;
      const pid = Number(readFileSync(candidate, "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) return pid;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for grandchild pid (${pidBase})`);
}

describe("R1-3 local-ci process-group cleanup and dedicated control channel", () => {
  it("kills surviving background grandchildren in the process group before returning on exit", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-r1-pg-exit-"));
    let grandchildPid: number | null = null;
    try {
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      rmSync(join(wc.path, ".git"), { recursive: true, force: true });
      const script = [
        'const { spawn } = require("node:child_process");',
        `const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
        'console.log("GC_PID:" + gc.pid);',
        "gc.unref();",
        "process.exit(1);",
      ].join(" ");
      const argv = [NODE_BIN, "-e", script];
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" as const }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
        } as Record<string, unknown>,
      }).port;

      const res = await runner.run({
        snapshotDir: wc.path,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: wc.base_tree,
        scenarioId: "off-by-one",
        timeoutMs: 10_000,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });

      expect(res.status).toBe("exited");
      const gcMatch = (res as { output?: string }).output?.match(/GC_PID:(\d+)/);
      grandchildPid = gcMatch ? Number(gcMatch[1]) : null;
      expect(Number.isInteger(grandchildPid) && (grandchildPid ?? 0) > 0).toBe(true);
      // Immediately upon runner.run returning, the entire process group MUST already be gone.
      expect(isPidAlive(grandchildPid)).toBe(false);
    } finally {
      if (grandchildPid && isPidAlive(grandchildPid)) {
        try {
          (process as unknown as { kill(p: number, sig: string): void }).kill(grandchildPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("aborts via signal (CLI SIGINT path), terminates launcher+grandchild process group, and returns interrupted / exit 130", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-r1-pg-sigint-"));
    const pidBase = "r1-sigint-gc-" + Date.now() + ".pid";
    const pidFile = join(dataDir, "grandchild.pid");
    let grandchildPid: number | null = null;
    try {
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      rmSync(join(wc.path, ".git"), { recursive: true, force: true });
      const script = [
        'const { spawn } = require("node:child_process");',
        'const { writeFileSync } = require("node:fs");',
        'const path = require("node:path");',
        `const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
        `const pidFile = path.join(process.env.TMPDIR, ${JSON.stringify(pidBase)});`,
        "try { writeFileSync(pidFile, String(gc.pid)); } catch {}",
        "setInterval(() => {}, 1000);",
      ].join(" ");
      const argv = [NODE_BIN, "-e", script];
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 5_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" as const }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
          maxWaitMs: 8_000,
          pollMs: 25,
        },
      }).port;
      const ac = new AbortController();

      const runPromise = runner.run({
        snapshotDir: wc.path,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: wc.base_tree,
        scenarioId: "off-by-one",
        timeoutMs: 5_000,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
        signal: ac.signal,
      } as Parameters<typeof runner.run>[0] & { signal: AbortSignal });

      grandchildPid = await waitForGrandchildPidFromScratch(pidFile, pidBase, 4000);
      expect(isPidAlive(grandchildPid)).toBe(true);
      ac.abort();

      const res = await runPromise;
      expect(res.status).toBe("interrupted");
      expect(isPidAlive(grandchildPid)).toBe(false);

      // Verify runLocalCi maps interrupted -> exit 130 with 0 goals submitted.
      let submitted = 0;
      const exitCode = await runLocalCi(["--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test" },
        cwd: REPO_ROOT,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => ({ status: "interrupted" }) as never,
        }).port,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => {},
        stderr: () => {},
      });
      expect(exitCode).toBe(130);
      expect(submitted).toBe(0);
    } finally {
      if (grandchildPid && isPidAlive(grandchildPid)) {
        try {
          (process as unknown as { kill(p: number, sig: string): void }).kill(grandchildPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("ignores spoofed launcher control strings printed to stderr by the test process", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-r1-spoof-"));
    try {
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      rmSync(join(wc.path, ".git"), { recursive: true, force: true });
      const argv = [
        NODE_BIN,
        "-e",
        'process.stderr.write("__CIMEDIC_LAUNCHER_REFUSED__:snapshot_mismatch\\n# fail 1\\n"); process.exit(1);',
      ];
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
      }).port;
      const res = await runner.run({
        snapshotDir: wc.path,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: wc.base_tree,
        scenarioId: "off-by-one",
        timeoutMs: 10_000,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });

      expect(res.status).toBe("exited");
      if (res.status === "exited") {
        expect(res.exitCode).toBe(1);
        expect(res.output).toContain("__CIMEDIC_LAUNCHER_REFUSED__:snapshot_mismatch");
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("never treats a confinement wrapper failure before test start as a test exit or submits a Goal", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-r1-wrapper-fail-"));
    try {
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      rmSync(join(wc.path, ".git"), { recursive: true, force: true });
      const kind = platform() === "darwin" ? "seatbelt" : "bwrap";
      const runner = CommandRunnerFactory.create("host", {
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: true, selfTestPassed: true, kind }),
        // Pair synthetic confinementProbe stub with deterministic custody scan so wrapper pre-exec
        // failure assertions remain independent of host nested-sandbox or Spotlight (deny default) noise.
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" }),
        },
      }).port;

      // Nonexistent target binary inside confinement wrapper -> target NEVER starts!
      const argv = ["cimedic-nonexistent-binary-999999"];
      const res = await runner.run({
        snapshotDir: wc.path,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: wc.base_tree,
        scenarioId: "off-by-one",
        timeoutMs: 10_000,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
      });

      expect(res.status).not.toBe("exited");
      expect(["spawn_failed", "isolation_unavailable"]).toContain(res.status);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 15_000);
});
