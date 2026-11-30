// R4-6 (A1-#6 / C6-SBX-02a[h]):
// runTrustedCommand & runCommandInSandbox MUST enforce all frozen local admission checks
// (sandbox level, lockEntry, manifest digest/JSON, scenario, command_id, argv_sha256, verifyWorkCopy)
// returning structured { ok: false, code: "sandbox_unavailable", reason } BEFORE throwing HeldSpecError.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createTrustedCommandRunner,
  HeldSpecError,
  runCommandInSandbox,
  runTrustedCommand,
} from "../../../src/execution/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function buildTrustedFixtureInputs() {
  const root = makeTempDir("cimedic-r4-6-trusted-");
  const treeDir = path.join(root, "workcopy");
  fs.mkdirSync(path.join(treeDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(treeDir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(treeDir, "src/cart.ts"), "export const total = 1;\n", "utf8");
  fs.writeFileSync(
    path.join(treeDir, "tests/cart.test.mjs"),
    'console.log("TAP version 13\\n1..1\\nok 1 - cart\\n");\n',
    "utf8",
  );

  const baseTree = computeDirectoryTreeHashSync(treeDir);
  const argv = [process.execPath, "tests/cart.test.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestObj = {
    name: "shop",
    allowed_scope: ["src/**"],
    acceptance: {
      command_id: "test",
      argv,
    },
    scenarios: [
      {
        id: "off-by-one",
        base_commit: "a".repeat(40),
        script: "scripts/setup.sh",
        mock: "mocks/noop.json",
      },
    ],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  const lockEntry = {
    name: "shop",
    manifest_sha256: manifestSha256,
    scenarios: [
      {
        id: "off-by-one",
        base_commit: "a".repeat(40),
        base_tree: baseTree,
        trusted_trees: [],
      },
    ],
  };

  return { root, treeDir, baseTree, argv, argvSha256, manifestBytes, manifestSha256, lockEntry };
}

describe("R4-6: runTrustedCommand & runCommandInSandbox frozen admission checks (C6-SBX-02a[h])", () => {
  it("C6-SBX-02a[h] [argv-mismatch]: returns structured argv_mismatch / unknown_command with zero start before HeldSpecError", async () => {
    const fx = buildTrustedFixtureInputs();

    // 1. Registered tree + valid manifest/lock + valid command_id, WRONG argv_sha256 -> argv_mismatch
    const mismatchRes = await runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: "f".repeat(64),
      role: "base",
      srcDir: fx.treeDir,
      sandbox: "worktree",
    });
    expect(mismatchRes).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "argv_mismatch",
    });

    // 2. command_id not in manifest -> MUST ALSO map to argv_mismatch (R44a②, C6-SBX-02a[h])
    const unknownCmdRes = await runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "off-by-one",
      command_id: "lint",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.treeDir,
      sandbox: "worktree",
    });
    expect(unknownCmdRes).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "argv_mismatch",
    });

    // 3. Omitting srcDir MUST fail closed with tree_mismatch (NEVER skip verifyWorkCopy to HeldSpecError)
    const missingSrcDirRes = await runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      sandbox: "worktree",
    });
    expect(missingSrcDirRes).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "tree_mismatch",
    });
  });

  it("rejects missing lockEntry, tampered/corrupt manifest, unknown scenario, unregistered tree, and container sandbox before HeldSpecError", async () => {
    const fx = buildTrustedFixtureInputs();

    // Missing lock entry
    expect(
      await runTrustedCommand({
        manifestBytes: fx.manifestBytes,
        scenario: "off-by-one",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: fx.treeDir,
        sandbox: "worktree",
      }),
    ).toEqual({ ok: false, code: "sandbox_unavailable", reason: "missing_lock_entry" });

    // Tampered manifest bytes (digest != lockEntry.manifest_sha256)
    expect(
      await runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: Buffer.concat([fx.manifestBytes, Buffer.from(" ")]),
        scenario: "off-by-one",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: fx.treeDir,
        sandbox: "worktree",
      }),
    ).toEqual({ ok: false, code: "sandbox_unavailable", reason: "manifest_changed" });

    // Unknown scenario
    expect(
      await runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "nonexistent",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: fx.treeDir,
        sandbox: "worktree",
      }),
    ).toEqual({ ok: false, code: "sandbox_unavailable", reason: "unknown_scenario" });

    // Unregistered workcopy tree (tampered file inside srcDir)
    const dirtyDir = path.join(fx.root, "dirty");
    fs.mkdirSync(path.join(dirtyDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dirtyDir, "src/cart.ts"), "export const hacked = true;\n", "utf8");
    expect(
      await runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "off-by-one",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: dirtyDir,
        sandbox: "worktree",
      }),
    ).toEqual({ ok: false, code: "sandbox_unavailable", reason: "tree_mismatch" });

    // Container sandbox -> container_not_implemented
    expect(
      await runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "off-by-one",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: fx.treeDir,
        sandbox: "container",
      }),
    ).toEqual({ ok: false, code: "sandbox_unavailable", reason: "container_not_implemented" });
  });

  it("executes verified snapshot command when all frozen admission checks pass, and runCommandInSandbox enforces the same admission checks", async () => {
    const fx = buildTrustedFixtureInputs();
    const dataDir = makeTempDir("cimedic-r4-6-data-");

    const hostFixtures = path.join(fx.root, "fixtures");
    const hostShop = path.join(hostFixtures, "shop");
    fs.mkdirSync(path.join(hostShop, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(hostShop, "mocks"), { recursive: true });
    fs.writeFileSync(path.join(hostShop, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.writeFileSync(path.join(hostShop, "mocks", "noop.json"), JSON.stringify({ mode: "noop" }), "utf8");
    fs.writeFileSync(path.join(hostShop, "cimedic.json"), fx.manifestBytes);
    fs.writeFileSync(path.join(hostFixtures, "TRUSTED.lock"), JSON.stringify({ entries: [fx.lockEntry] }), "utf8");

    // R8-04 / R12-02 / R14-01: All admission checks pass -> executes via snapshotWorkCopy + two-stage launcher/shim (host config + repoRoot bound at runner assembly)!
    const hostRunner = createTrustedCommandRunner({ repoRoot: fx.root, dataDir, useSeatbelt: false });
    const runRes = await hostRunner.runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.treeDir,
      sandbox: "worktree",
    });
    expect(runRes.ok).toBe(true);
    if (runRes.ok) {
      expect(runRes.exit_code).toBe(0);
    }

    // HeldSpecError remains exported for compatibility
    expect(typeof HeldSpecError).toBe("function");

    // runCommandInSandbox: container -> container_not_implemented; worktree resolves host <cwd>/fixtures with wrong argv_sha256 -> argv_mismatch
    expect(
      await runCommandInSandbox({ sandbox: "container" }),
    ).toEqual({ ok: false, code: "sandbox_unavailable", reason: "container_not_implemented" });

    vi.spyOn(process, "cwd").mockReturnValue(fx.root);

    expect(
      await runCommandInSandbox({
        sandbox: "worktree",
        fixture: "shop",
        scenario: "off-by-one",
        command_id: "test",
        argv_sha256: "0".repeat(64),
        work_dir: fx.treeDir,
      }),
    ).toEqual({ ok: false, code: "sandbox_unavailable", reason: "argv_mismatch" });
  });

  it("R5-05: hashes raw manifest bytes directly (rejecting UTF-8 replacement collision) and blocks symlinked fixture escape in runCommandInSandbox", async () => {
    const fx = buildTrustedFixtureInputs();
    // Construct raw manifest bytes with invalid UTF-8 byte 0xff; UTF-8 decode replaces 0xff with U+FFFD,
    // yielding a DIFFERENT SHA-256 than raw bytes! Locking the UTF-8-decoded digest MUST fail as manifest_changed.
    const rawNonUtf8 = Buffer.concat([fx.manifestBytes, Buffer.from([0xff])]);
    const decodedSha = createHash("sha256").update(rawNonUtf8.toString("utf8"), "utf8").digest("hex");
    const rawSha = createHash("sha256").update(rawNonUtf8).digest("hex");
    expect(decodedSha).not.toBe(rawSha);

    const rawRes = await runTrustedCommand({
      lockEntry: { ...fx.lockEntry, manifest_sha256: decodedSha },
      manifestBytes: rawNonUtf8,
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.treeDir,
      sandbox: "worktree",
    });
    expect(rawRes).toEqual({ ok: false, code: "sandbox_unavailable", reason: "manifest_changed" });

    // Symlinked fixture directory escaping host <cwd>/fixtures MUST be rejected before reaching HeldSpecError
    const fixturesRoot = path.join(fx.root, "fixtures");
    const outsideFixture = path.join(fx.root, "outside-shop");
    fs.mkdirSync(fixturesRoot, { recursive: true });
    fs.mkdirSync(outsideFixture, { recursive: true });
    fs.writeFileSync(path.join(outsideFixture, "cimedic.json"), fx.manifestBytes);
    fs.symlinkSync(outsideFixture, path.join(fixturesRoot, "shop"));
    fs.writeFileSync(
      path.join(fixturesRoot, "TRUSTED.lock"),
      JSON.stringify({ entries: [fx.lockEntry] }),
      "utf8",
    );
    vi.spyOn(process, "cwd").mockReturnValue(fx.root);

    const symRes = await runCommandInSandbox({
      sandbox: "worktree",
      fixture: "shop",
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      work_dir: fx.treeDir,
    });
    expect(symRes.ok).toBe(false);
    if (!symRes.ok) {
      expect(symRes.code).toBe("sandbox_unavailable");
    }
  });
});
