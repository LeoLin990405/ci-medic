// R10-04 (Auditor 2 #4, Auditor 2 #7 / C6-TR-09, C6-SBX-02, C1-CON-15, C1-RED-01/04, D-11, R44c①):
// 1. Fail-closed macOS Seatbelt: when Seatbelt write confinement is unavailable on darwin, preflightSandbox,
//    startLauncher(useSeatbelt: true), and runTrustedCommand MUST fail closed instead of silently degrading to "none".
// 2. Post-policy pre-exec verification order: launcher.js applies sandbox-exec AROUND exec-shim.js so
//    exec-shim.js runs INSIDE the applied Seatbelt policy and directly execve's the manifest command after verify
//    (zero sandbox-exec wrapper after verification).
// 3. Combined stdout + stderr redaction: runCommandInSandbox re-redacts the combined stdout+stderr text
//    BEFORE UTF-8 tail truncation so a secret split across stdout and stderr cannot reassemble unredacted.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createSandboxCommandRunner,
  createTrustedCommandRunner,
  preflightSandbox,
  probeSeatbelt,
  runCommandInSandbox,
  type TrustedLockEntry,
} from "../../../src/execution/index.js";
import {
  LauncherStartFailedError,
  startLauncher,
} from "../../../src/execution/adapters/process/launcher-client.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function chmodWritableRecursive(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      fs.chmodSync(dir, 0o700);
      for (const name of fs.readdirSync(dir)) {
        chmodWritableRecursive(path.join(dir, name));
      }
    } else if (st.isFile()) {
      fs.chmodSync(dir, 0o600);
    }
  } catch {
    // ignore cleanup races
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    chmodWritableRecursive(dir);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function buildFixtureForSandbox(scriptBody: string) {
  const root = makeTempDir("cimedic-r10-04-fx-");
  const repoRoot = path.join(root, "repo");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  const workDir = path.join(root, "workcopy");
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "tests"), { recursive: true });

  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
  fs.writeFileSync(path.join(workDir, "tests", "run.mjs"), scriptBody, "utf8");

  const baseTree = computeDirectoryTreeHashSync(workDir);
  const argv = [process.execPath, "tests/run.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestObj = {
    name: "shop",
    allowed_scope: ["src/**"],
    acceptance: { command_id: "test", argv },
    scenarios: [{ id: "s1", base_commit: "a".repeat(40), script: "scripts/setup.sh", mock: "mocks/noop.json" }],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

  const lockEntry: TrustedLockEntry = {
    name: "shop",
    manifest_sha256: manifestSha,
    scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: baseTree, trusted_trees: [baseTree] }],
  };
  fs.writeFileSync(path.join(fixturesRoot, "TRUSTED.lock"), JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");

  return { root, repoRoot, fixturesRoot, workDir, argvSha256, manifestBytes, lockEntry };
}

describe("R10-04: Fail-closed macOS Seatbelt, post-policy exec-shim verification, and cross-stream output_tail redaction", () => {
  it("fails closed on macOS when Seatbelt write confinement is unavailable across preflightSandbox, startLauncher, and runTrustedCommand (A2 #4)", async () => {
    const root = makeTempDir("cimedic-r10-04-sbx-fail-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(dataDir, "tree");
    const tempDir = path.join(dataDir, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const failProbe = () => "none" as const;

    // 1. preflightSandbox("worktree", { dataDir, requireSeatbelt: true }) MUST fail closed on macOS when Seatbelt probe returns "none"
    const pfRes = preflightSandbox("worktree", {
      dataDir,
      requireSeatbelt: true,
      probeSeatbeltFn: failProbe,
    } as Parameters<typeof preflightSandbox>[1]);
    if (process.platform === "darwin") {
      expect(pfRes.ok).toBe(false);
      if (!pfRes.ok) {
        expect(pfRes.reason).toMatch(/seatbelt/i);
      }
    } else {
      expect(pfRes.ok).toBe(true);
    }

    // 2. startLauncher({ useSeatbelt: true, requireSeatbelt: true }) MUST fail closed on macOS BEFORE spawning launcher.js
    const sentinel = path.join(root, "ran.txt");
    if (process.platform === "darwin") {
      await expect(
        startLauncher({
          dataDir,
          metaDir,
          treeDir,
          tempDir,
          goalId: "g_r10_04_sbx",
          taskId: "t_r10_04_sbx",
          outboxId: "o_r10_04_sbx",
          role: "review",
          command: process.execPath,
          args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN")`],
          useSeatbelt: true,
          requireSeatbelt: true,
          probeSeatbeltFn: failProbe,
        } as Parameters<typeof startLauncher>[0]),
      ).rejects.toThrow(LauncherStartFailedError);
      expect(fs.existsSync(sentinel)).toBe(false);
      expect(fs.existsSync(path.join(metaDir, "launcher.json"))).toBe(false);

      // 3. createTrustedCommandRunner({ useSeatbelt: true, requireSeatbelt: true }) MUST return structured sandbox_unavailable with 0 execution
      const fx = buildFixtureForSandbox(`import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinel)}, "RAN");`);
      const strictRunner = createTrustedCommandRunner({
        repoRoot: fx.repoRoot,
        dataDir,
        useSeatbelt: true,
        requireSeatbelt: true,
        probeSeatbeltFn: failProbe,
      });
      const trRes = await strictRunner.runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: fx.workDir,
        sandbox: "worktree",
      });
      expect(trRes).toEqual({
        ok: false,
        code: "sandbox_unavailable",
        reason: "seatbelt_unavailable",
      });
      expect(fs.existsSync(sentinel)).toBe(false);
    }
  }, 15_000);

  it("applies Seatbelt around exec-shim.js in launcher.js so exec-shim verifies snapshot inside the applied policy and directly execve's the manifest command (A2 #4)", async () => {
    const execShimSource = fs.readFileSync(path.resolve("src/execution/exec-shim.js"), "utf8");
    const launcherSource = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");

    // 1. exec-shim.js MUST NOT wrap the target command in /usr/bin/sandbox-exec after verification!
    expect(execShimSource).not.toContain("/usr/bin/sandbox-exec");
    expect(execShimSource).not.toContain("payload.seatbeltPolicy");

    // 2. launcher.js MUST apply /usr/bin/sandbox-exec around the exec-shim launch (not inside EXEC_SHIM_PROBE_PY after verify)!
    expect(launcherSource).toContain('"/usr/bin/sandbox-exec"');
    expect(launcherSource).not.toContain('payload.get("seatbeltPolicy")');

    // 3. Behavioral E2E on non-nested macOS Seatbelt: runTrustedCommand(useSeatbelt: true) enforces read-only snapshot
    //    AND allows TMPDIR write while running exec-shim inside Seatbelt and directly execve'ing the manifest command!
    if (process.platform === "darwin" && probeSeatbelt() === "seatbelt") {
      const fx = buildFixtureForSandbox(
        [
          'import fs from "node:fs";',
          'import path from "node:path";',
          "let snapBlocked = false;",
          "try {",
          '  fs.writeFileSync("tests/evil.txt", "blocked");',
          "} catch (e) {",
          "  snapBlocked = true;",
          "}",
          'const tmpOkPath = path.join(process.env.TMPDIR || "/tmp", "shim-tmp-ok.txt");',
          'fs.writeFileSync(tmpOkPath, "ok", "utf8");',
          'console.log(JSON.stringify({ snapBlocked, tmpOk: fs.readFileSync(tmpOkPath, "utf8") === "ok" }));',
        ].join("\n"),
      );
      const dataDir = makeTempDir("cimedic-r10-04-live-sbx-");
      const liveRunner = createTrustedCommandRunner({ repoRoot: fx.repoRoot, dataDir, useSeatbelt: true });
      const res = await liveRunner.runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: fx.workDir,
        sandbox: "worktree",
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const parsed = JSON.parse(res.stdout.trim()) as { snapBlocked: boolean; tmpOk: boolean };
        expect(parsed.snapBlocked).toBe(true);
        expect(parsed.tmpOk).toBe(true);
      }
    }
  }, 15_000);

  it("redacts secrets split across stdout and stderr boundary BEFORE UTF-8 byte tail truncation in runCommandInSandbox (A2 #7)", async () => {
    const crossSecret = "CROSS_STREAM_SECRET_ALPHA_9988776655";
    const splitA = "CROSS_STREAM_SECRET_";
    const splitB = "ALPHA_9988776655";

    // Subcase A: knownSecret split across end of stdout + start of stderr
    {
      const fx = buildFixtureForSandbox(
        [
          `process.stdout.write("OUT_START:" + ${JSON.stringify(splitA)});`,
          `process.stderr.write(${JSON.stringify(splitB)} + ":ERR_END");`,
        ].join("\n"),
      );
      vi.spyOn(process, "cwd").mockReturnValue(fx.repoRoot);

      const runner = createSandboxCommandRunner({ repoRoot: fx.repoRoot, knownSecrets: [crossSecret] });
      const res = await runner.runCommandInSandbox({
        sandbox: "worktree",
        fixture: "shop",
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        work_dir: fx.workDir,
        timeout_ms: 10_000,
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect("stdout" in res).toBe(false);
      expect("stderr" in res).toBe(false);
      expect(res.output_tail).not.toContain(crossSecret);
      expect(res.output_tail).toContain("[REDACTED:");
      expect(Buffer.byteLength(res.output_tail, "utf8")).toBeLessThanOrEqual(4096);
    }

    // Subcase B: pattern-based secret (Anthropic key format) split across end of stdout + start of stderr
    {
      const synthAnthropicA = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAA";
      const synthAnthropicB = "BBBBBBBBBBBBBBBBBBBBBBBBB";
      const fullAnthropic = synthAnthropicA + synthAnthropicB;
      const fx = buildFixtureForSandbox(
        [
          `process.stdout.write("PREFIX:" + ${JSON.stringify(synthAnthropicA)});`,
          `process.stderr.write(${JSON.stringify(synthAnthropicB)} + ":SUFFIX");`,
        ].join("\n"),
      );
      vi.spyOn(process, "cwd").mockReturnValue(fx.repoRoot);

      const res = await runCommandInSandbox({
        sandbox: "worktree",
        fixture: "shop",
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        work_dir: fx.workDir,
        timeout_ms: 10_000,
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect(res.output_tail).not.toContain(fullAnthropic);
      expect(res.output_tail).toContain("[REDACTED:");
      expect(Buffer.byteLength(res.output_tail, "utf8")).toBeLessThanOrEqual(4096);
    }
  }, 15_000);
});
