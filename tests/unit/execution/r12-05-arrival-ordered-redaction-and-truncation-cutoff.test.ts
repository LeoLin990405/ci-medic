// R12-05 (Auditor 1 C6; Auditor 2 #7 / C1-RED-01, C1-RED-03, C1-RED-04, D-11):
// 1. Reverse cross-stream PEM private key (stderr -> stdout): arrival-ordered unified redactor MUST redact
//    every PEM body byte with ZERO leakage into public output_tail.
// 2. Interleaved stdout / stderr secret & PEM chunks: arrival-ordered unified redactor MUST preserve emission
//    order and redact secrets spanning interleaved chunks.
// 3. Launcher truncation (outputLines > 2000 and outputBytes > 4 MiB) mid-PEM spanning stdout -> stderr:
//    MUST NOT create a fresh stateless stderrRedactor; MUST maintain unified state and fail closed at the
//    truncation cutoff so ZERO raw PEM body lines leak into output_tail!
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createSandboxCommandRunner,
  type TrustedLockEntry,
} from "../../../src/execution/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function forceCleanupDir(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(dir);
      return;
    }
    if (st.isDirectory()) {
      fs.chmodSync(dir, 0o700);
      for (const name of fs.readdirSync(dir)) {
        forceCleanupDir(path.join(dir, name));
      }
    } else if (st.isFile()) {
      fs.chmodSync(dir, 0o600);
    }
  } catch {
    // ignore cleanup races
  }
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    forceCleanupDir(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  }
});

function buildFixture(scriptBody: string) {
  const root = makeTempDir("cimedic-r12-05-redact-");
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
  const manifestBytes = Buffer.from(
    JSON.stringify({
      name: "shop",
      allowed_scope: ["src/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [{ id: "s1", base_commit: "a".repeat(40), script: "scripts/setup.sh", mock: "mocks/noop.json" }],
    }),
    "utf8",
  );
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

  const lockEntry: TrustedLockEntry = {
    name: "shop",
    manifest_sha256: createHash("sha256").update(manifestBytes).digest("hex"),
    scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: baseTree, trusted_trees: [baseTree] }],
  };
  fs.writeFileSync(path.join(fixturesRoot, "TRUSTED.lock"), JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");

  return { root, repoRoot, workDir, argvSha256 };
}

describe("R12-05: Arrival-ordered single-state cross-stream redaction and fail-closed truncation cutoff (A1 C6, A2 #7)", () => {
  it("redacts reverse-order (stderr -> stdout) PEM private key without reordering stdout ahead of stderr (A1 C6)", async () => {
    const bodyLines = Array.from(
      { length: 60 },
      (_, idx) => `REV_PEM_BODY_${String(idx).padStart(4, "0")}_QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2`,
    ).join("\n");
    const fx = buildFixture(
      [
        'process.stderr.write("ERR_BANNER\\n-----BEGIN PRIVATE KEY-----\\n");',
        "await new Promise((r) => setTimeout(r, 40));",
        `process.stdout.write(${JSON.stringify(bodyLines + "\n")} + "-----END PRIVATE KEY-----\\nAFTER_REV_PEM\\n");`,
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
    expect(res.output_tail).toContain("AFTER_REV_PEM");
    expect(res.output_tail).not.toContain("REV_PEM_BODY_");
  }, 15_000);

  it("redacts secrets and PEM blocks split across interleaved stderr -> stdout -> stderr chunks in arrival order (A1 C6)", async () => {
    const secretA = "INTERLEAVED_TOKEN_PART1_";
    const secretB = "PART2_9988776655_END";
    const fullSecret = secretA + secretB;

    const fx = buildFixture(
      [
        `process.stderr.write("STEP1:" + ${JSON.stringify(secretA)});`,
        "await new Promise((r) => setTimeout(r, 35));",
        `process.stdout.write(${JSON.stringify(secretB)} + "\\n-----BEGIN PRIVATE");`,
        "await new Promise((r) => setTimeout(r, 35));",
        'process.stderr.write(" KEY-----\\nINTERLEAVED_PEM_BODY_LINE_01\\n");',
        "await new Promise((r) => setTimeout(r, 35));",
        'process.stdout.write("INTERLEAVED_PEM_BODY_LINE_02\\n-----END PRIVATE KEY-----\\nAFTER_INTERLEAVED\\n");',
      ].join("\n"),
    );

    const runner = createSandboxCommandRunner({
      repoRoot: fx.repoRoot,
      knownSecrets: [fullSecret],
      useSeatbelt: false,
    });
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
    expect(res.output_tail).toContain("AFTER_INTERLEAVED");
    expect(res.output_tail).not.toContain(fullSecret);
    expect(res.output_tail).not.toContain("PART2_9988776655");
    expect(res.output_tail).not.toContain("INTERLEAVED_PEM_BODY_LINE_");
  }, 15_000);

  it("NEVER resets to a stateless stderr redactor when launcher line/byte truncation hits mid-PEM across stdout -> stderr (A1 C6, A2 #7)", async () => {
    // Subcase A: Line-limit truncation (> 2000 lines) with PEM header on stdout and 2200 PEM body lines on stderr!
    {
      const fx = buildFixture(
        [
          'process.stdout.write("LINE_TRUNC_START\\n-----BEGIN PRIVATE KEY-----\\n");',
          "await new Promise((r) => setTimeout(r, 40));",
          "const lines = [];",
          'for (let i = 0; i < 2200; i += 1) lines.push("LINETRUNC_PEMBODY_" + String(i).padStart(4, "0") + "_QUJDREVGR0hJSktMTU5P");',
          'process.stderr.write(lines.join("\\n") + "\\n");',
          "await new Promise((r) => setTimeout(r, 150));",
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
      // ZERO raw PEM body lines may leak into output_tail under launcher line truncation!
      expect(res.output_tail).not.toContain("LINETRUNC_PEMBODY_");
      expect(res.output_tail).not.toContain("QUJDREVGR0hJSktMTU5P");
    }

    // Subcase B: Byte-limit truncation (> 4 MiB) with PEM header on stdout and > 4.2 MiB PEM body on stderr!
    {
      const fx = buildFixture(
        [
          'process.stdout.write("BYTE_TRUNC_START\\n-----BEGIN PRIVATE KEY-----\\n");',
          "await new Promise((r) => setTimeout(r, 40));",
          'const bigLine = "BYTETRUNC_PEMBODY_" + "A".repeat(4000) + "\\n";',
          "for (let i = 0; i < 1150; i += 1) process.stderr.write(bigLine);",
          "await new Promise((r) => setTimeout(r, 150));",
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
        timeout_ms: 15_000,
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      // ZERO raw PEM body lines may leak into output_tail under launcher byte truncation!
      expect(res.output_tail).not.toContain("BYTETRUNC_PEMBODY_");
      expect(res.output_tail).not.toContain("AAAA".repeat(20));
    }
  }, 25_000);
});
