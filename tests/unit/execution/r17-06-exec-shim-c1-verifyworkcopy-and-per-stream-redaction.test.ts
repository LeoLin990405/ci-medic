// R17-06 (Auditor 1 C7 + Auditor 1 Imp #2 / C6-SBX-02, C1-CON-15, R44c①, C1-RED-01/03/04):
// 1. exec-shim.js MUST synchronously call C1's authoritative `verifyWorkCopy(lockEntry, scenarioId, checkDir, role)`
//    (in addition to verifyStrictExecutionSnapshotSync) right before `writeStatusByte("X"); process.execve(...)`.
//    When `expectedTrees` matches strict hash yet `lockEntry` fails C1 `verifyWorkCopy`, exec-shim MUST write 'M'
//    and exit 126 BEFORE `process.execve` (0 execution)!
// 2. trusted-command-held.ts MUST maintain independent stdout and stderr streaming redactors alongside combined
//    arrival-order redaction so a secret split across stdout chunks while stderr arrives in between leaks 0 bytes!
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSeatbeltPolicy } from "../../../src/execution/adapters/sandbox/seatbelt.js";
import {
  computeDirectoryTreeHashSync,
  createTrustedCommandRunner,
  type TrustedLockEntry,
} from "../../../src/execution/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

async function runExecShimDirect(opts: {
  readonly cwd: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly trustedVerify: Record<string, unknown>;
  readonly preloadFlag?: boolean;
}): Promise<{ readonly statusBytes: string; readonly exitCode: number | null; readonly stderr: string }> {
  const shimPath = path.resolve("src/execution/exec-shim.js");
  const nodeArgs = opts.preloadFlag
    ? ["--no-warnings", shimPath, "--trusted-verify"]
    : ["--no-warnings", shimPath];
  const proc = spawn(process.execPath, nodeArgs, {
    cwd: opts.cwd,
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    env: {
      PATH: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
      TMPDIR: os.tmpdir(),
    },
  });

  let statusBytes = "";
  let stderr = "";
  const statusStream = proc.stdio[4]!;
  const gateStream = proc.stdio[3]!;
  let sentGo = false;

  const done = new Promise<{ exitCode: number | null }>((resolve) => {
    proc.once("exit", (code) => resolve({ exitCode: code }));
  });

  statusStream.on("data", (buf: Buffer) => {
    statusBytes += buf.toString("utf8");
    if (!sentGo && statusBytes.includes("R")) {
      sentGo = true;
      gateStream.write(
        `${JSON.stringify({
          go: true,
          command: opts.command,
          args: opts.args,
          cwd: opts.cwd,
          env: { PATH: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin` },
          trustedPath: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
          trustedVerify: opts.trustedVerify,
        })}\n`,
      );
      gateStream.end();
    }
  });
  proc.stderr?.on("data", (buf: Buffer) => {
    stderr += buf.toString("utf8");
  });

  const { exitCode } = await done;
  return { statusBytes, exitCode, stderr };
}

describe("R17-06: Synchronous C1 verifyWorkCopy in exec-shim.js + per-stream interleaved redaction in runTrustedCommand", () => {
  it("exec-shim.js synchronously invokes C1 verifyWorkCopy before process.execve and refuses lockEntry mismatch with 'M' / exit 126 (0 execve!) even when expectedTrees matches (A1 C7)", async () => {
    const root = makeTempDir("cimedic-r17-06-shim-");
    const snapDir = path.join(root, "snap");
    const scratchDir = path.join(root, "scratch");
    const sentinel = path.join(root, "exec-ran.txt");
    fs.mkdirSync(snapDir, { recursive: true });
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(path.join(snapDir, "hello.txt"), "hello world\n", "utf8");

    const realTreeHash = computeDirectoryTreeHashSync(snapDir);

    // 1. expectedTrees matches strict hash, YET lockEntry.base_tree does NOT match ->
    //    ONLY an exec-shim that actually invokes C1 verifyWorkCopy(lockEntry, scenarioId, checkDir, role) refuses!
    const mismatchRes = await runExecShimDirect({
      cwd: snapDir,
      command: process.execPath,
      args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN")`],
      preloadFlag: true,
      trustedVerify: {
        cwd: snapDir,
        expectedTrees: [realTreeHash],
        lockEntry: {
          name: "shop",
          scenarios: [{ id: "s1", base_tree: "0".repeat(40), trusted_trees: ["0".repeat(40)] }],
        },
        scenarioId: "s1",
        role: "base",
        scratchDir,
      },
    });

    expect(mismatchRes.statusBytes).toBe("RM");
    expect(mismatchRes.exitCode).toBe(126);
    expect(fs.existsSync(sentinel)).toBe(false);

    // 2. When BOTH strict hash AND C1 verifyWorkCopy match -> exec-shim writes 'X' and execve runs cleanly with 0 warning noise!
    const matchRes = await runExecShimDirect({
      cwd: snapDir,
      command: process.execPath,
      args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN_OK")`],
      preloadFlag: true,
      trustedVerify: {
        cwd: snapDir,
        expectedTrees: [realTreeHash],
        lockEntry: {
          name: "shop",
          scenarios: [{ id: "s1", base_tree: realTreeHash, trusted_trees: [realTreeHash] }],
        },
        scenarioId: "s1",
        role: "base",
        scratchDir,
      },
    });

    expect(matchRes.statusBytes).toBe("RX");
    expect(matchRes.exitCode).toBe(0);
    expect(matchRes.stderr).toBe("");
    expect(fs.readFileSync(sentinel, "utf8")).toBe("RAN_OK");

    // 3. Seatbelt read allowlist explicitly covers repo src/, contracts/, node_modules/, package.json
    const repoRoot = process.cwd();
    const policy = buildSeatbeltPolicy({
      treeDir: snapDir,
      tempDir: scratchDir,
      probeLockPath: path.join(root, "probe.lock"),
      readOnlyTree: true,
      custodyKeyDir: path.join(root, ".host-custody-keys"),
      hostRunStateDir: path.join(root, ".host-run-state"),
      readAllowPaths: [
        path.join(repoRoot, "src"),
        path.join(repoRoot, "contracts"),
        path.join(repoRoot, "node_modules"),
        path.join(repoRoot, "package.json"),
      ],
    } as Parameters<typeof buildSeatbeltPolicy>[0]);
    expect(policy).toContain(path.join(repoRoot, "src"));
    expect(policy).toContain(path.join(repoRoot, "contracts"));
    expect(policy).toContain(path.join(repoRoot, "node_modules"));
    expect(policy).toContain(path.join(repoRoot, "package.json"));
    expect(policy).toContain("(deny file-read* file-write*");
  }, 15_000);

  it("runTrustedCommand redacts secrets split across stdout chunks when stderr chunks arrive in between (0 raw secret bytes leaked in output_tail) (A1 Imp #2)", async () => {
    const root = makeTempDir("cimedic-r17-06-redact-");
    const dataDir = path.join(root, "data");
    const repoRoot = path.join(root, "repo");
    const fixturesRoot = path.join(repoRoot, "fixtures");
    const fixtureDir = path.join(fixturesRoot, "shop");
    const workDir = path.join(root, "work");
    fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "tests"), { recursive: true });
    fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");

    const knownSecret = "R17_KNOWN_INTERLEAVED_SECRET_9988776655";
    const ghPart1 = "ghp_1234567890abcdef";
    const ghPart2 = "1234567890abcdef1234";
    const fullGh = `${ghPart1}${ghPart2}`;

    // Emit BOTH a knownSecret AND a GitHub PAT split across stdout chunks with stderr arriving in between!
    const emitScript = `
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.stdout.write("START_KNOWN:" + ${JSON.stringify(knownSecret.slice(0, 16))});
await sleep(30);
process.stderr.write(" [STDERR_INTERRUPTION_1] ");
await sleep(30);
process.stdout.write(${JSON.stringify(knownSecret.slice(16))} + "\\nSTART_GH:" + ${JSON.stringify(ghPart1)});
await sleep(30);
process.stderr.write(" [STDERR_INTERRUPTION_2] ");
await sleep(30);
process.stdout.write(${JSON.stringify(ghPart2)} + "\\nEND_INTERLEAVE\\n");
`;
    fs.writeFileSync(path.join(workDir, "tests", "emit.mjs"), emitScript, "utf8");

    const treeHash = computeDirectoryTreeHashSync(workDir);
    const argv = [process.execPath, "tests/emit.mjs"];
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
      scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: treeHash, trusted_trees: [treeHash] }],
    };
    fs.writeFileSync(path.join(fixturesRoot, "TRUSTED.lock"), JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");

    const runner = createTrustedCommandRunner({
      repoRoot,
      dataDir,
      useSeatbelt: false,
      knownSecrets: [knownSecret],
    });
    const res = await runner.runTrustedCommand({
      lockEntry,
      manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: argvSha256,
      role: "base",
      srcDir: workDir,
      sandbox: "worktree",
      goalId: "g_r17_06_red",
      taskId: "t_r17_06_red",
      outboxId: "o_r17_06_red",
      timeoutMs: 8000,
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.exit_code).toBe(0);
      expect(res.output_tail).toContain("END_INTERLEAVE");
      expect(res.output_tail).toContain("[REDACTED:");
      // ZERO raw bytes of either split secret may survive in output_tail!
      expect(res.output_tail).not.toContain(knownSecret);
      expect(res.output_tail).not.toContain("R17_KNOWN_INTERLEAVED");
      expect(res.output_tail).not.toContain("SECRET_9988776655");
      expect(res.output_tail).not.toContain(fullGh);
      expect(res.output_tail).not.toContain(ghPart1);
      expect(res.output_tail).not.toContain(ghPart2);
      expect(Buffer.byteLength(res.output_tail, "utf8")).toBeLessThanOrEqual(4096);
    }
  }, 15_000);
});
