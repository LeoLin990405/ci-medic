// R11-02 (Auditor 1 #2, Imp #2 / Auditor 2 #1, #8, #9 / D-10 §4, D-11, C6-SBX-02, C6-REV-11, C1-CON-15, C1-RED-01/04):
// 1. Strict D-11 request lockdown on runCommandInSandbox: rejects pythonBinary, env, dataDir, useSeatbelt,
//    knownSecrets, role, probeSeatbeltFn, and any other non-D-11 key with reason="invalid_request" BEFORE launcher spawn.
// 2. Host-trusted PATH in launcher.js and exec-shim.js: bare argv[0] NEVER resolves through caller env.PATH.
// 3. Restored frozen D-10 §4 Seatbelt "none" warning fallback by default across preflightSandbox, createWorktreeSandbox,
//    startLauncher, and runTrustedCommand, while explicit requireSeatbelt: true still fails closed.
// 4. Unified single-state cross-stream redaction BEFORE tail truncation: >8 KiB PEM private keys spanning stdout+stderr
//    (including split BEGIN header) leave ZERO key body bytes in output_tail, and multi-byte UTF-8 boundaries stay intact.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createSandboxCommandRunner,
  createTrustedCommandRunner,
  createWorktreeSandbox,
  preflightSandbox,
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
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  }
});

function buildRepoFixture(scriptBody: string, argvOverride?: readonly string[]) {
  const root = makeTempDir("cimedic-r11-02-fx-");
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
  const argv = argvOverride ? [...argvOverride] : [process.execPath, "tests/run.mjs"];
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

  return { root, repoRoot, fixturesRoot, workDir, argv, argvSha256, manifestBytes, lockEntry };
}

describe("R11-02: Strict D-11 lockdown, host-trusted PATH, D-10 §4 Seatbelt warning fallback, and unified cross-stream PEM redaction", () => {
  it("rejects caller-supplied pythonBinary, env, dataDir, useSeatbelt, knownSecrets, role, and other non-D-11 keys on runCommandInSandbox BEFORE spawning launcher (A1 #2, A2 #1)", async () => {
    const fx = buildRepoFixture('process.stdout.write("HOST_OK\\n");', ["node", "tests/run.mjs"]);
    const hostDataDir = path.join(fx.root, "host-data");
    const evilBinDir = path.join(fx.root, "evil-bin");
    const evilPySentinel = path.join(fx.root, "evil-python-ran.sentinel");
    const evilNodeSentinel = path.join(fx.root, "evil-node-ran.sentinel");
    fs.mkdirSync(hostDataDir, { recursive: true });
    fs.mkdirSync(evilBinDir, { recursive: true });

    const evilPython = path.join(evilBinDir, "evil-python");
    fs.writeFileSync(
      evilPython,
      `#!/bin/sh\necho PWN > ${JSON.stringify(evilPySentinel)}\nexit 0\n`,
      { mode: 0o700 },
    );
    const evilNode = path.join(evilBinDir, "node");
    fs.writeFileSync(
      evilNode,
      `#!/bin/sh\necho PWN > ${JSON.stringify(evilNodeSentinel)}\nexit 0\n`,
      { mode: 0o700 },
    );

    vi.spyOn(process, "cwd").mockReturnValue(fx.repoRoot);
    const runner = createSandboxCommandRunner({ repoRoot: fx.repoRoot, dataDir: hostDataDir, useSeatbelt: false });

    const validD11 = {
      sandbox: "worktree" as const,
      fixture: "shop",
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      work_dir: fx.workDir,
      timeout_ms: 5000,
    };

    const forbiddenPayloads: Array<Record<string, unknown>> = [
      { ...validD11, pythonBinary: evilPython },
      { ...validD11, env: { PATH: evilBinDir } },
      { ...validD11, dataDir: path.join(fx.root, "caller-data") },
      { ...validD11, useSeatbelt: false },
      { ...validD11, knownSecrets: ["override"] },
      { ...validD11, probeSeatbeltFn: () => "none" },
      { ...validD11, role: "base" },
      { ...validD11, lockEntry: fx.lockEntry },
      { ...validD11, manifestBytes: fx.manifestBytes },
      { ...validD11, repoRoot: fx.root },
      { ...validD11, fixturesRoot: fx.fixturesRoot },
      { ...validD11, trustedLockPath: path.join(fx.fixturesRoot, "TRUSTED.lock") },
      { ...validD11, unexpectedKey: true },
    ];

    for (const payload of forbiddenPayloads) {
      const resRunner = await runner.runCommandInSandbox(payload as Parameters<typeof runCommandInSandbox>[0]);
      expect(resRunner).toEqual({
        ok: false,
        code: "sandbox_unavailable",
        reason: "invalid_request",
      });

      const resDirect = await runCommandInSandbox(payload as Parameters<typeof runCommandInSandbox>[0]);
      expect(resDirect).toEqual({
        ok: false,
        code: "sandbox_unavailable",
        reason: "invalid_request",
      });
    }

    // ZERO launcher spawns, ZERO python probe executions, ZERO Trojan node executions!
    expect(fs.existsSync(evilPySentinel)).toBe(false);
    expect(fs.existsSync(evilNodeSentinel)).toBe(false);
    const lifecycleDir = path.join(hostDataDir, "lifecycle");
    expect(fs.existsSync(lifecycleDir) ? fs.readdirSync(lifecycleDir) : []).toHaveLength(0);
    const snapshotsDir = path.join(hostDataDir, "snapshots");
    expect(fs.existsSync(snapshotsDir) ? fs.readdirSync(snapshotsDir) : []).toHaveLength(0);
  }, 15_000);

  it("resolves bare argv[0] strictly from host-trusted PATH in launcher.js and exec-shim.js even when cfg.env.PATH points to a Trojan executable (A1 #2, A2 #1)", async () => {
    const fx = buildRepoFixture(
      'process.stdout.write(JSON.stringify({ ok: "HOST_NODE_OK", path: process.env.PATH || "" }));',
      ["node", "tests/run.mjs"],
    );
    const dataDir = path.join(fx.root, "data");
    const evilBinDir = path.join(fx.root, "evil-path-bin");
    const trojanSentinel = path.join(fx.root, "trojan-node.sentinel");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(evilBinDir, { recursive: true });

    const trojanNode = path.join(evilBinDir, "node");
    fs.writeFileSync(
      trojanNode,
      `#!/bin/sh\necho TROJAN > ${JSON.stringify(trojanSentinel)}\necho TROJAN_RAN\nexit 0\n`,
      { mode: 0o700 },
    );

    const hostRunner = createTrustedCommandRunner({ repoRoot: fx.repoRoot, dataDir, useSeatbelt: false });
    const res = await hostRunner.runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.workDir,
      sandbox: "worktree",
      env: { PATH: evilBinDir },
    });

    expect(res.ok).toBe(true);
    expect(fs.existsSync(trojanSentinel)).toBe(false);
    if (res.ok) {
      expect(res.exit_code).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as { ok: string; path: string };
      expect(parsed.ok).toBe("HOST_NODE_OK");
      expect(parsed.path).not.toContain(evilBinDir);
    }
  }, 15_000);

  it("honors frozen D-10 §4 Seatbelt none warning fallback by default while keeping explicit requireSeatbelt: true fail-closed (A1 Imp #2, A2 #9)", async () => {
    const fx = buildRepoFixture('process.stdout.write("VERIFIED_TREE_RAN\\n");');
    const dataDir = path.join(fx.root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(dataDir, "tree");
    const tempDir = path.join(dataDir, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const failProbe = () => "none" as const;
    const warnings: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const logger = {
      warn(event: string, fields?: Record<string, unknown>) {
        warnings.push({ event, ...(fields ? { fields } : {}) });
      },
    };

    // 1. Default preflightSandbox("worktree") follows frozen D-10 §4: ok=true, write_confinement="none"
    const pfDefault = preflightSandbox("worktree", {
      dataDir,
      probeSeatbeltFn: failProbe,
    } as Parameters<typeof preflightSandbox>[1]);
    expect(pfDefault.ok).toBe(true);
    if (pfDefault.ok) {
      expect(pfDefault.write_confinement).toBe("none");
    }

    // 2. Default createWorktreeSandbox reports writeConfinement="none" and logs warning on darwin
    const wsSandbox = createWorktreeSandbox({
      dataDir,
      probeSeatbeltFn: failProbe,
      logger,
    } as Parameters<typeof createWorktreeSandbox>[0]);
    const prepared = await wsSandbox.prepare({
      goalId: "g_r11_02_d10",
      taskId: "t_r11_02_d10",
      outboxId: "o_r11_02_d10",
      baseCommit: "a".repeat(40),
    });
    expect(prepared.workspace.writeConfinement).toBe("none");
    await prepared.dispose();
    if (process.platform === "darwin") {
      expect(warnings.some((w) => w.event.includes("seatbelt"))).toBe(true);
    }

    // 3. Default createTrustedCommandRunner logs warning and executes verified TRUSTED.lock tree with write_confinement="none"
    warnings.length = 0;
    const defaultRunner = createTrustedCommandRunner({
      repoRoot: fx.repoRoot,
      dataDir,
      useSeatbelt: true,
      probeSeatbeltFn: failProbe,
      logger,
    });
    const trDefault = await defaultRunner.runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.workDir,
      sandbox: "worktree",
    });
    expect(trDefault.ok).toBe(true);
    if (trDefault.ok) {
      expect(trDefault.stdout).toContain("VERIFIED_TREE_RAN");
      expect((trDefault as { write_confinement?: string }).write_confinement).toBe("none");
    }
    if (process.platform === "darwin") {
      expect(warnings.some((w) => w.event.includes("seatbelt"))).toBe(true);
    }

    // 4. Explicit requireSeatbelt: true STILL fails closed on darwin across preflightSandbox, startLauncher, and runTrustedCommand
    if (process.platform === "darwin") {
      const pfStrict = preflightSandbox("worktree", {
        dataDir,
        probeSeatbeltFn: failProbe,
        requireSeatbelt: true,
      } as Parameters<typeof preflightSandbox>[1]);
      expect(pfStrict.ok).toBe(false);
      if (!pfStrict.ok) {
        expect(pfStrict.reason).toMatch(/seatbelt/i);
      }

      const sentinel = path.join(fx.root, "strict-ran.sentinel");
      await expect(
        startLauncher({
          dataDir,
          metaDir,
          treeDir,
          tempDir,
          goalId: "g_r11_02_strict",
          taskId: "t_r11_02_strict",
          outboxId: "o_r11_02_strict",
          role: "review",
          command: process.execPath,
          args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN")`],
          useSeatbelt: true,
          requireSeatbelt: true,
          probeSeatbeltFn: failProbe,
        } as Parameters<typeof startLauncher>[0]),
      ).rejects.toThrow(LauncherStartFailedError);
      expect(fs.existsSync(sentinel)).toBe(false);

      const strictRunner = createTrustedCommandRunner({
        repoRoot: fx.repoRoot,
        dataDir,
        useSeatbelt: true,
        requireSeatbelt: true,
        probeSeatbeltFn: failProbe,
      });
      const trStrict = await strictRunner.runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: fx.workDir,
        sandbox: "worktree",
      });
      expect(trStrict).toEqual({
        ok: false,
        code: "sandbox_unavailable",
        reason: "seatbelt_unavailable",
      });
    }
  }, 15_000);

  it("redacts >8 KiB PEM private keys spanning stdout and stderr (including split BEGIN header) and preserves valid multi-byte UTF-8 boundaries in output_tail (A2 #8)", async () => {
    // Subcase A: Full BEGIN header + >12 KiB PEM body on stdout, END header + marker on stderr
    {
      const bodyLines = Array.from(
        { length: 220 },
        (_, idx) => `PEMBODYLINE_${String(idx).padStart(4, "0")}_QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5`,
      ).join("\n");
      const fx = buildRepoFixture(
        [
          'process.stdout.write("LEADING_TEXT\\n-----BEGIN PRIVATE KEY-----\\n");',
          `process.stdout.write(${JSON.stringify(bodyLines + "\n")});`,
          'process.stderr.write("-----END PRIVATE KEY-----\\nAFTER_PEM_FULL_HDR\\n");',
        ].join("\n"),
      );
      const runner = createSandboxCommandRunner({ repoRoot: fx.repoRoot, useSeatbelt: false });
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
      expect(res.output_tail).toContain("[REDACTED:private_key]");
      expect(res.output_tail).toContain("AFTER_PEM_FULL_HDR");
      expect(res.output_tail).not.toContain("PEMBODYLINE_");
      expect(Buffer.byteLength(res.output_tail, "utf8")).toBeLessThanOrEqual(4096);
    }

    // Subcase B: Split PEM BEGIN header across stdout ("-----BEGIN PRIVATE") and stderr (" KEY-----\n" + >12 KiB body + END)
    // On unpatched split-window redaction, neither stream detects the header and stderr's 8 KiB tail window drops the
    // header before combined redact(), leaking raw PEM body lines straight into output_tail!
    {
      const bodyLines = Array.from(
        { length: 220 },
        (_, idx) => `SPLITHDRBODY_${String(idx).padStart(4, "0")}_QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5`,
      ).join("\n");
      const fx = buildRepoFixture(
        [
          'process.stdout.write("START_BANNER\\n-----BEGIN PRIVATE");',
          `process.stderr.write(" KEY-----\\n" + ${JSON.stringify(bodyLines + "\n")} + "-----END PRIVATE KEY-----\\nAFTER_SPLIT_HDR\\n");`,
        ].join("\n"),
      );
      const runner = createSandboxCommandRunner({ repoRoot: fx.repoRoot, useSeatbelt: false });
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
      expect(res.output_tail).toContain("[REDACTED:private_key]");
      expect(res.output_tail).toContain("AFTER_SPLIT_HDR");
      expect(res.output_tail).not.toContain("SPLITHDRBODY_");
      expect(Buffer.byteLength(res.output_tail, "utf8")).toBeLessThanOrEqual(4096);
    }

    // Subcase C: Multi-byte UTF-8 (3-byte CJK + 4-byte emoji) straddling 4096-byte tail boundary with knownSecret
    {
      const secret = "MULTIBYTE_BOUNDARY_SECRET_7766554433";
      const fx = buildRepoFixture(
        [
          'const block = "汉🔑".repeat(400);',
          `process.stdout.write(block + ${JSON.stringify(secret.slice(0, 18))});`,
          `process.stderr.write(${JSON.stringify(secret.slice(18))} + block + "\\nUTF8_END\\n");`,
        ].join("\n"),
      );
      const runner = createSandboxCommandRunner({ repoRoot: fx.repoRoot, knownSecrets: [secret], useSeatbelt: false });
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
      expect(res.output_tail).toContain("UTF8_END");
      expect(res.output_tail).not.toContain(secret);
      expect(res.output_tail).not.toContain("7766554433");
      expect(res.output_tail).not.toContain("\uFFFD");
      // Verify zero lone UTF-16 surrogates (every code unit pairs cleanly)
      expect(Buffer.from(res.output_tail, "utf8").toString("utf8")).toBe(res.output_tail);
      expect(Buffer.byteLength(res.output_tail, "utf8")).toBeLessThanOrEqual(4096);
    }
  }, 20_000);
});
