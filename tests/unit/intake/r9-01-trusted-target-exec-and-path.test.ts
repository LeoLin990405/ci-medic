// R9-01 TDD regression tests (Auditor 1 C1 / Auditor 2 #1):
// 1. Malicious shadow `node` / `sh` / `git` binaries placed in caller PATH (both options.env.PATH and
//    process.env.PATH) and in caller cwd MUST NEVER be executed during `runLocalCi` or `runner.run`:
//    bare target commands resolve strictly via trusted startup toolchain directories to a canonical
//    absolute executable path BEFORE `chdir`, and target subprocesses inherit ONLY constrained trusted PATH.
// 2. Relative executable paths in `argv[0]` (e.g., `./shadow.sh`) MUST NEVER be resolved before `chdir`
//    against caller cwd and executed after `chdir`; they fail closed with `spawn_failed` and 0 executions.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import {
  CommandRunnerFactory,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
} from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "./nested-custody-harness.js";

const REPO_ROOT = resolve(process.cwd());

function writeShadowBin(dir: string, name: string, logPath: string, label: string): string {
  const target = join(dir, name);
  writeFileSync(
    target,
    `#!/bin/sh\necho "${label}:${name}:$*" >> ${JSON.stringify(logPath)}\nexit 99\n`,
    { mode: 0o755 },
  );
  chmodSync(target, 0o755);
  return target;
}

describe("R9-01 trusted target executable resolution and constrained PATH", () => {
  it("A1 C1 / A2 #1: runLocalCi ignores malicious shadow node/sh/git in caller PATH and caller cwd (0 shadow executions)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-01-localci-"));
    const poisonBin = join(tmp, "poison-bin");
    const callerCwd = join(tmp, "caller-cwd");
    const dataDir = join(tmp, "data");
    const shadowLog = join(tmp, "shadow-executed.log");
    mkdirSync(poisonBin, { recursive: true });
    mkdirSync(callerCwd, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    for (const tool of ["node", "sh", "git"]) {
      writeShadowBin(poisonBin, tool, shadowLog, "poison-path");
      writeShadowBin(callerCwd, tool, shadowLog, "caller-cwd");
    }

    const origPath = process.env["PATH"];
    const poisonedPath = `${poisonBin}:.:${callerCwd}:${origPath ?? "/usr/bin:/bin"}`;
    let submitted = 0;
    let errOut = "";

    try {
      process.env["PATH"] = poisonedPath;
      const exitCode = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: poisonedPath,
          LANG: "C.UTF-8",
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: callerCwd,
        runner: CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: 15_000,
          ...nestedCustodyHostConfig(),
        }).port,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => undefined,
        stderr: (chunk) => {
          errOut += chunk;
        },
      });

      expect(existsSync(shadowLog), `shadow binary ran: ${existsSync(shadowLog) ? readFileSync(shadowLog, "utf8") : ""}`).toBe(
        false,
      );
      expect(exitCode, `stderr=${errOut}`).toBe(0);
      expect(submitted).toBe(1);
      expect(process.env["PATH"]).toBe(poisonedPath);
    } finally {
      if (origPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = origPath;
      removeReadOnlyTree(tmp);
    }
  }, 20_000);

  it("A1 C1 / A2 #1: host runner constrains target subprocess PATH so bare commands and helper sub-invocations ignore caller PATH", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-01-runner-path-"));
    const poisonBin = join(tmp, "poison-bin");
    const callerCwd = join(tmp, "caller-cwd");
    const dataDir = join(tmp, "data");
    const shadowLog = join(tmp, "shadow-runner.log");
    mkdirSync(poisonBin, { recursive: true });
    mkdirSync(callerCwd, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    for (const tool of ["node", "sh", "git"]) {
      writeShadowBin(poisonBin, tool, shadowLog, "poison-path");
      writeShadowBin(callerCwd, tool, shadowLog, "caller-cwd");
    }

    let snapParent: string | null = null;
    try {
      const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
        entries: Array<{
          name: string;
          manifest_sha256: string;
          scenarios: Array<{ id: string; base_commit: string; base_tree: string; trusted_trees: string[] }>;
        }>;
      };
      const shopEntry = lock.entries.find((e) => e.name === "shop")!;
      const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
      expect(snap.ok && snap.dir).toBeTruthy();
      snapParent = dirname(snap.dir!);

      // Bare "node" in argv[0] + poisoned caller PATH
      const argv = [
        "node",
        "-e",
        'const { spawnSync } = require("node:child_process"); const shRes = spawnSync("sh", ["-c", "echo trusted-sh"], { encoding: "utf8" }); const nodeRes = spawnSync("node", ["-e", "process.stdout.write(process.execPath)"], { encoding: "utf8" }); console.log("REPORT_JSON:" + JSON.stringify({ execPath: process.execPath, pathEnv: process.env.PATH ?? "", shStatus: shRes.status, shOut: (shRes.stdout || "").trim(), nodeStatus: nodeRes.status, nodeOut: (nodeRes.stdout || "").trim() }));',
      ];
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
      } as Record<string, unknown>).port;

      const poisonedPath = `${poisonBin}:.:${callerCwd}:${process.env["PATH"] ?? "/usr/bin:/bin"}`;
      const res = await runner.run({
        snapshotDir: snap.dir!,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shopEntry,
        env: { PATH: poisonedPath, LANG: "C.UTF-8" },
        timeoutMs: 10_000,
        allowUnconfined: true,
        dataDir,
      });

      expect(existsSync(shadowLog), `shadow binary ran: ${existsSync(shadowLog) ? readFileSync(shadowLog, "utf8") : ""}`).toBe(
        false,
      );
      expect(res.status, `res=${JSON.stringify(res)}`).toBe("exited");
      if (res.status === "exited") {
        expect(res.exitCode).toBe(0);
      }

      const reportLine = ((res as { output?: string }).output ?? "")
        .split("\n")
        .find((line) => line.startsWith("REPORT_JSON:"));
      expect(reportLine, `missing REPORT_JSON line in res=${JSON.stringify(res)}`).toBeTruthy();
      const report = JSON.parse(reportLine!.slice("REPORT_JSON:".length)) as {
        execPath: string;
        pathEnv: string;
        shStatus: number;
        shOut: string;
        nodeStatus: number;
        nodeOut: string;
      };
      const segments = report.pathEnv.split(":");
      expect(segments.length).toBeGreaterThan(0);
      expect(segments).not.toContain(poisonBin);
      expect(segments).not.toContain(callerCwd);
      expect(segments).not.toContain("");
      expect(segments).not.toContain(".");
      for (const seg of segments) {
        expect(seg.startsWith("/")).toBe(true);
      }
      expect(report.shStatus).toBe(0);
      expect(report.shOut).toBe("trusted-sh");
      expect(report.nodeStatus).toBe(0);
      expect(report.nodeOut.startsWith("/")).toBe(true);
    } finally {
      if (snapParent) removeReadOnlyTree(snapParent);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A1 C1 / A2 #1: relative argv[0] (./shadow.sh) is refused before chdir with spawn_failed and 0 executions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-01-rel-exec-"));
    const dataDir = join(tmp, "data");
    const shadowLog = join(tmp, "rel-shadow.log");
    mkdirSync(dataDir, { recursive: true });

    let snapParent: string | null = null;
    const origCwd = process.cwd();
    try {
      const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
        entries: Array<{
          name: string;
          manifest_sha256: string;
          scenarios: Array<{ id: string; base_commit: string; base_tree: string; trusted_trees: string[] }>;
        }>;
      };
      const shopEntry = lock.entries.find((e) => e.name === "shop")!;
      const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
      expect(snap.ok && snap.dir).toBeTruthy();
      snapParent = dirname(snap.dir!);

      // Even if a relative script exists at `./shadow.sh` in tmp (or anywhere relative),
      // exec-helper MUST refuse relative argv[0] before chdir rather than passing a relative path to execve.
      writeShadowBin(tmp, "shadow.sh", shadowLog, "relative-cwd");
      const argv = ["./shadow.sh"];
      const startedPids: Array<number | null> = [];
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
      }).port;

      const res = await runner.run({
        snapshotDir: snap.dir!,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shopEntry,
        env: { PATH: `${tmp}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, LANG: "C.UTF-8" },
        timeoutMs: 10_000,
        allowUnconfined: true,
        dataDir,
        onExecStarted: (pid) => {
          startedPids.push(pid);
        },
      });

      expect(res.status, `res=${JSON.stringify(res)}`).toBe("spawn_failed");
      if (res.status === "spawn_failed") {
        expect(res.message.toLowerCase()).toContain("relative");
      }
      expect(startedPids).toEqual([]);
      expect(existsSync(shadowLog)).toBe(false);
    } finally {
      process.chdir(origCwd);
      if (snapParent) removeReadOnlyTree(snapParent);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
