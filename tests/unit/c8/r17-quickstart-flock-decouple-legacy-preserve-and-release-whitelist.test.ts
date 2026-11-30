// R17-05 (A1 C4, A2 Imp #1, A2 #6) Canon TDD reproduction tests:
// 1. quickstart.ts (A1 C4): Decouple authoritative kernel `.flock` acquisition from observational `.op.lock`
//    marker files so corrupt/symlinked `.op.lock` files NEVER block kernel `.flock` acquisition, NEVER allow
//    sending termination signals without holding kernel `.flock`, still serialize against real concurrent `.flock`
//    holders, and still stop verified live hosts even when both `.op.lock` files AND legacy `data/quickstart.lock`
//    (reused live PID) are simultaneously abnormal.
// 2. quickstart.ts (A2 Imp #1): Preserve abnormal/corrupt legacy `data/quickstart.lock` byte-for-byte untouched
//    even when another verified host fails to stop (`unresolvedHost !== null`, never overwritten by
//    `writeDurableSurvivingLock`).
// 3. release-check.ts (A2 #6): Remove direct unconfined child-process TCP/write probes before the restricted
//    command runner / execution whitelist; consume verified read-only trusted-gate isolation attestation evidence
//    with 0 probe spawns, strictly inside the frozen `C8-REL-01` whitelist while preserving H-18 S11 HOLD.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import * as releaseCheckMod from "../../../src/control/adapters/cli/release-check.js";
import { createPmIsolationKeypair, signIsolationAttestationJson } from "./_pm-isolation-attestation.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function writeMinimalEnv(repoDir: string): void {
  writeFileSync(
    join(repoDir, ".env"),
    "CIMEDIC_LLM_PROVIDER=scripted\nDATABASE_URL=postgres://app:pw@127.0.0.1:5432/cimedic\n",
  );
}

async function startTrackedDetachedHost(name: string, hostPid: number, osStart: string) {
  const repoDir = tmp(name);
  writeMinimalEnv(repoDir);
  mkdirSync(join(repoDir, "data"), { recursive: true });
  let alive = true;
  let spawnedInstanceId = "";

  const startRes = await runQuickstart({
    repoDir,
    args: ["--detach"],
    env: {},
    stopTimeoutMs: 150,
    validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
    spawnHost: (childEnv) => {
      spawnedInstanceId = childEnv["CIMEDIC_HOST_ID"] ?? "";
      return {
        pid: hostPid,
        kill: () => {
          alive = false;
        },
        waitExit: async () => !alive,
      };
    },
    readProcessIdentity: (p) =>
      p === hostPid && alive
        ? {
            command: "node src/main.ts",
            os_start_time: osStart,
            cwd: repoDir,
            instance_id: spawnedInstanceId,
          }
        : null,
    isPidAlive: (p) => p === hostPid && alive,
    pollReady: async () => true,
  });
  expect(startRes.exitCode, startRes.stderr).toBe(0);
  expect(spawnedInstanceId.length).toBeGreaterThan(0);

  return {
    repoDir,
    hostPid,
    osStart,
    getAlive: () => alive,
    setAlive: (v: boolean) => {
      alive = v;
    },
    getInstanceId: () => spawnedInstanceId,
  };
}

function createReadOnlyIsolationAttestation(
  name: string,
  platform: "darwin" | "linux",
  binPath: string,
  binSha256: string,
): { runnerDir: string; trustedPmPublicKey: Uint8Array; restorePerms: () => void } {
  const { trustedPmPublicKey, privateKey } = createPmIsolationKeypair();
  const runnerDir = tmp(name);
  const runsDir = join(runnerDir, "runs");
  const isoDir = join(runnerDir, "isolation");
  mkdirSync(runsDir, { recursive: true });
  mkdirSync(isoDir, { recursive: true });

  const doc =
    platform === "darwin"
      ? {
          schema: "cimedic.release-isolation.v1",
          platform: "darwin",
          kind: "sandbox-exec",
          bin: binPath,
          bin_sha256: binSha256,
          profile: "(version 1)(allow default)(deny network*)(deny file-write*)",
          write_denied_probe: { ok: true, exit_code: 86, code: "EPERM" },
          network_denied_probe: { ok: true, code: "EPERM" },
          verified_at: "2026-11-28T20:00:00.000Z",
        }
      : {
          schema: "cimedic.release-isolation.v1",
          platform: "linux",
          kind: "bwrap",
          bin: binPath,
          bin_sha256: binSha256,
          prefix_args: [
            "--ro-bind",
            "/",
            "/",
            "--dev",
            "/dev",
            "--proc",
            "/proc",
            "--unshare-net",
            "--die-with-parent",
            "--",
          ],
          write_denied_probe: { ok: true, exit_code: 86, code: "EROFS" },
          network_denied_probe: { ok: true, code: "ENETUNREACH" },
          verified_at: "2026-11-28T20:00:00.000Z",
        };
  const body = signIsolationAttestationJson(doc, privateKey);
  const attPath = join(isoDir, "attestation.v1.json");
  const donePath = join(isoDir, "attestation.v1.json.done");
  writeFileSync(attPath, body, { mode: 0o444 });
  writeFileSync(donePath, `${sha256Hex(body)}\n`, { mode: 0o444 });

  chmodSync(isoDir, 0o555);
  chmodSync(runsDir, 0o555);
  chmodSync(runnerDir, 0o555);

  return {
    runnerDir,
    trustedPmPublicKey,
    restorePerms: () => {
      try {
        chmodSync(runnerDir, 0o755);
        chmodSync(runsDir, 0o755);
        chmodSync(isoDir, 0o755);
        chmodSync(attPath, 0o644);
        chmodSync(donePath, 0o644);
      } catch {
        // ignore cleanup
      }
    },
  };
}

describe("R17-05 (A1 C4 / A2 Imp #1): decoupled kernel .flock mutex and preserved legacy quickstart.lock", () => {
  it("acquires healthy kernel .flock despite corrupt/symlinked .op.lock markers, stops verified hosts even with reused-PID legacy lock, still blocks on real concurrent .flock, and emits 0 unguarded signals when both .flock files are unavailable", async () => {
    // Subcase A: BOTH `.quickstart.op.lock` AND `data/quickstart.op.lock` are symlinked, `.quickstart.op.flock`
    // is healthy, AND legacy `data/quickstart.lock` has a reused live PID -> MUST acquire `.quickstart.op.flock`,
    // preserve both symlinks + legacy lock untouched, verify & stop real host, and exit 1!
    {
      const fx = await startTrackedDetachedHost("r17-05-both-oplock-sym-legacy", 64101, "Sat Nov 28 21:00:01 2026");
      const outside = tmp("r17-05-outside-a");
      const victimRoot = join(outside, "victim-root-oplock.txt");
      const victimData = join(outside, "victim-data-oplock.txt");
      writeFileSync(victimRoot, "ROOT_OPLOCK_VICTIM\n");
      writeFileSync(victimData, "DATA_OPLOCK_VICTIM\n");

      const rootOpLock = join(fx.repoDir, ".quickstart.op.lock");
      const dataOpLock = join(fx.repoDir, "data", "quickstart.op.lock");
      rmSync(rootOpLock, { force: true });
      rmSync(dataOpLock, { force: true });
      symlinkSync(victimRoot, rootOpLock);
      symlinkSync(victimData, dataOpLock);

      const legacyLockPath = join(fx.repoDir, "data", "quickstart.lock");
      const legacyBytes = `${String(process.pid)}:reused-legacy-pid-a\n`;
      writeFileSync(legacyLockPath, legacyBytes);

      const signals: Array<{ pid: number; sig: string }> = [];
      const stopRes = await runQuickstart({
        repoDir: fx.repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 150,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === process.pid || (p === fx.hostPid && fx.getAlive()),
        readProcessIdentity: (p) =>
          p === fx.hostPid && fx.getAlive()
            ? {
                command: "node src/main.ts",
                os_start_time: fx.osStart,
                cwd: fx.repoDir,
                instance_id: fx.getInstanceId(),
              }
            : null,
        killPid: (p, sig) => {
          signals.push({ pid: p, sig });
          if (p === fx.hostPid) fx.setAlive(false);
        },
      });

      expect(
        signals,
        "Subcase A: symlinked .op.lock markers MUST NOT block kernel .flock acquisition or skip verified host stop",
      ).toEqual([{ pid: fx.hostPid, sig: "SIGTERM" }]);
      expect(fx.getAlive()).toBe(false);
      expect(stopRes.exitCode).toBe(1);
      expect(stopRes.stderr).not.toMatch(/already in progress/i);
      expect(lstatSync(rootOpLock).isSymbolicLink()).toBe(true);
      expect(lstatSync(dataOpLock).isSymbolicLink()).toBe(true);
      expect(readFileSync(victimRoot, "utf8")).toBe("ROOT_OPLOCK_VICTIM\n");
      expect(readFileSync(victimData, "utf8")).toBe("DATA_OPLOCK_VICTIM\n");
      expect(readFileSync(legacyLockPath, "utf8")).toBe(legacyBytes);
    }

    // Subcase B (R18-04): symlinked repo-root `.quickstart.op.flock` MUST NOT allow data-only `--stop` fallback;
    // without BOTH verified flock mutexes, emit 0 termination signals, preserve all paths, and exit 1!
    {
      const fx = await startTrackedDetachedHost("r17-05-fallback-data-flock", 64102, "Sat Nov 28 21:00:02 2026");
      const outside = tmp("r17-05-outside-b");
      const victimRootFlock = join(outside, "victim-root-flock.txt");
      const victimDataOpLock = join(outside, "victim-data-oplock-b.txt");
      writeFileSync(victimRootFlock, "ROOT_FLOCK_VICTIM\n");
      writeFileSync(victimDataOpLock, "DATA_OPLOCK_VICTIM_B\n");

      const rootFlock = join(fx.repoDir, ".quickstart.op.flock");
      const dataOpLock = join(fx.repoDir, "data", "quickstart.op.lock");
      rmSync(rootFlock, { force: true });
      rmSync(dataOpLock, { force: true });
      symlinkSync(victimRootFlock, rootFlock);
      symlinkSync(victimDataOpLock, dataOpLock);

      const legacyLockPath = join(fx.repoDir, "data", "quickstart.lock");
      const legacyBytes = `${String(process.pid)}:reused-legacy-pid-b\n`;
      writeFileSync(legacyLockPath, legacyBytes);

      const signals: Array<{ pid: number; sig: string }> = [];
      const stopRes = await runQuickstart({
        repoDir: fx.repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 150,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === process.pid || (p === fx.hostPid && fx.getAlive()),
        readProcessIdentity: (p) =>
          p === fx.hostPid && fx.getAlive()
            ? {
                command: "node src/main.ts",
                os_start_time: fx.osStart,
                cwd: fx.repoDir,
                instance_id: fx.getInstanceId(),
              }
            : null,
        killPid: (p, sig) => {
          signals.push({ pid: p, sig });
          if (p === fx.hostPid) fx.setAlive(false);
        },
      });

      expect(
        signals,
        "Subcase B: symlinked repo-root .quickstart.op.flock MUST NOT allow data-only fallback stop signals",
      ).toEqual([]);
      expect(fx.getAlive()).toBe(true);
      expect(stopRes.exitCode).toBe(1);
      expect(lstatSync(rootFlock).isSymbolicLink()).toBe(true);
      expect(lstatSync(dataOpLock).isSymbolicLink()).toBe(true);
      expect(readFileSync(victimRootFlock, "utf8")).toBe("ROOT_FLOCK_VICTIM\n");
      expect(readFileSync(victimDataOpLock, "utf8")).toBe("DATA_OPLOCK_VICTIM_B\n");
      expect(readFileSync(legacyLockPath, "utf8")).toBe(legacyBytes);
    }

    // Subcase C: BOTH `.quickstart.op.lock` AND `data/quickstart.op.lock` are symlinked AND a real concurrent
    // process holds `.quickstart.op.flock` -> MUST detect busy kernel flock and emit 0 signals!
    {
      const fx = await startTrackedDetachedHost("r17-05-real-concurrent-corrupt-marker", 64103, "Sat Nov 28 21:00:03 2026");
      const outside = tmp("r17-05-outside-c");
      const victim = join(outside, "victim-c.txt");
      writeFileSync(victim, "VICTIM_C\n");
      rmSync(join(fx.repoDir, ".quickstart.op.lock"), { force: true });
      rmSync(join(fx.repoDir, "data", "quickstart.op.lock"), { force: true });
      symlinkSync(victim, join(fx.repoDir, ".quickstart.op.lock"));
      symlinkSync(victim, join(fx.repoDir, "data", "quickstart.op.lock"));

      const holder = new DatabaseSync(join(fx.repoDir, ".quickstart.op.flock"));
      holder.exec("PRAGMA busy_timeout = 0;");
      holder.exec("BEGIN EXCLUSIVE;");
      try {
        const signals: Array<{ pid: number; sig: string }> = [];
        const stopRes = await runQuickstart({
          repoDir: fx.repoDir,
          args: ["--stop"],
          env: {},
          stopTimeoutMs: 150,
          validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
          isPidAlive: () => true,
          verifyPidIdentity: () => true,
          killPid: (p, sig) => {
            signals.push({ pid: p, sig });
          },
        });
        expect(stopRes.exitCode).toBe(1);
        expect(stopRes.stderr).toMatch(/already in progress/i);
        expect(signals, "Subcase C: real concurrent .flock holder MUST emit 0 signals even when .op.lock is symlinked").toEqual([]);
        expect(readFileSync(victim, "utf8")).toBe("VICTIM_C\n");
      } finally {
        try {
          holder.exec("ROLLBACK;");
        } catch {
          // ignore
        }
        holder.close();
      }
    }

    // Subcase D: BOTH `.quickstart.op.flock` AND `data/quickstart.op.flock` are symlinked AND legacy
    // `data/quickstart.lock` is absent -> NO authoritative kernel `.flock` can be acquired -> MUST emit 0
    // unguarded termination signals, preserve all files, and exit 1!
    {
      const fx = await startTrackedDetachedHost("r17-05-no-flock-no-signals", 64104, "Sat Nov 28 21:00:04 2026");
      const outside = tmp("r17-05-outside-d");
      const victim = join(outside, "victim-d.txt");
      writeFileSync(victim, "VICTIM_D\n");

      const rootFlock = join(fx.repoDir, ".quickstart.op.flock");
      const dataFlock = join(fx.repoDir, "data", "quickstart.op.flock");
      rmSync(rootFlock, { force: true });
      rmSync(dataFlock, { force: true });
      rmSync(join(fx.repoDir, "data", "quickstart.lock"), { force: true });
      symlinkSync(victim, rootFlock);
      symlinkSync(victim, dataFlock);

      const signals: Array<{ pid: number; sig: string }> = [];
      const stopRes = await runQuickstart({
        repoDir: fx.repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 150,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === fx.hostPid && fx.getAlive(),
        readProcessIdentity: (p) =>
          p === fx.hostPid && fx.getAlive()
            ? {
                command: "node src/main.ts",
                os_start_time: fx.osStart,
                cwd: fx.repoDir,
                instance_id: fx.getInstanceId(),
              }
            : null,
        killPid: (p, sig) => {
          signals.push({ pid: p, sig });
          if (p === fx.hostPid) fx.setAlive(false);
        },
      });

      expect(
        signals,
        "Subcase D: MUST emit 0 unguarded signals when NEITHER .quickstart.op.flock NOR data/quickstart.op.flock can be acquired",
      ).toEqual([]);
      expect(fx.getAlive()).toBe(true);
      expect(stopRes.exitCode).toBe(1);
      expect(readFileSync(victim, "utf8")).toBe("VICTIM_D\n");
      expect(existsSync(join(fx.repoDir, "data", "quickstart.pid"))).toBe(true);
    }
  });

  it("preserves abnormal/corrupt legacy data/quickstart.lock byte-for-byte untouched even when another verified host fails to stop (A2 Imp #1)", async () => {
    const cases = [
      { label: "reused-live-pid-legacy-lock", content: `${String(process.pid)}:reused-legacy-owner-token\n` },
      { label: "malformed-corrupt-legacy-lock", content: "<<<corrupt-unparseable-legacy-lock>>>\n" },
    ];

    for (let idx = 0; idx < cases.length; idx += 1) {
      const c = cases[idx]!;
      const fx = await startTrackedDetachedHost(
        `r17-05-preserve-legacy-${c.label}`,
        64201 + idx,
        `Sat Nov 28 21:05:0${String(idx)} 2026`,
      );
      const legacyLockPath = join(fx.repoDir, "data", "quickstart.lock");
      writeFileSync(legacyLockPath, c.content);

      const signals: Array<{ pid: number; sig: string }> = [];
      const stopRes = await runQuickstart({
        repoDir: fx.repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 60,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        // Host ignores both SIGTERM and SIGKILL -> becomes unresolvedHost!
        isPidAlive: (p) => p === process.pid || p === fx.hostPid,
        readProcessIdentity: (p) =>
          p === fx.hostPid
            ? {
                command: "node src/main.ts",
                os_start_time: fx.osStart,
                cwd: fx.repoDir,
                instance_id: fx.getInstanceId(),
              }
            : null,
        killPid: (p, sig) => {
          signals.push({ pid: p, sig });
          // Intentionally keep fx.hostPid alive so unresolvedHost !== null!
        },
      });

      expect(signals.some((s) => s.pid === fx.hostPid && s.sig === "SIGTERM")).toBe(true);
      expect(stopRes.exitCode).toBe(1);
      expect(
        readFileSync(legacyLockPath, "utf8"),
        `${c.label}: unresolved verified host MUST NOT overwrite preserved legacy data/quickstart.lock`,
      ).toBe(c.content);
    }
  });
});

describe("R17-05 (A2 #6): release-check consumes verified read-only isolation evidence without direct TCP/write probe spawns", () => {
  it("contains zero raw TCP-connecting probe scripts, spawns 0 child processes when isolation evidence is absent or untrusted, and runs only whitelisted commands under verified read-only attestation", () => {
    // 1. Source-level guard: release-check.ts MUST NOT embed active TCP connection probes (`net.createConnection`).
    const releaseCheckSrc = readFileSync(join(REPO_ROOT, "src/control/adapters/cli/release-check.ts"), "utf8");
    expect(
      releaseCheckSrc,
      "release-check.ts MUST NOT contain direct net.createConnection TCP probe scripts",
    ).not.toContain("createConnection");

    // 2. Default unattested probeOsIsolationWrapper() MUST fail closed with 0 child spawns (never env-only / unshare).
    const unattested = releaseCheckMod.probeOsIsolationWrapper();
    expect(unattested.ok, "unattested isolation check without trusted runnerDir MUST fail closed").toBe(false);
    expect(unattested.kind).toBe("unavailable");

    // 3. Default runReleaseCheck without runner or trusted isolation evidence MUST exit 11 with 0 subprocess spawns!
    const repoDir = tmp("r17-05-rel-repo");
    writeFileSync(join(repoDir, ".agentware.toml"), '[project]\nname = "ci-medic"\n');
    writeFileSync(join(repoDir, "LICENSE"), "MIT License\n");

    const spawnedUnattested: string[] = [];
    const resUnattested = releaseCheckMod.runReleaseCheck({
      repoDir,
      codeSha: "a".repeat(40),
      nowMs: () => Date.parse("2026-11-29T12:00:00.000Z"),
      spawnSubprocess: (bin, args) => {
        spawnedUnattested.push(`${bin} ${args.join(" ")}`);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(resUnattested.ok).toBe(false);
    expect(resUnattested.exitCode).toBe(11);
    expect(spawnedUnattested, "unattested release:check MUST spawn 0 subprocesses").toEqual([]);
    expect(resUnattested.errors.join("\n")).toMatch(/isolation|attestation|runner/i);

    // 4. Caller-writable runnerDir isolation attestation MUST be rejected with 0 subprocess spawns!
    const writableRunner = tmp("r17-05-writable-runner");
    mkdirSync(join(writableRunner, "runs"), { recursive: true });
    mkdirSync(join(writableRunner, "isolation"), { recursive: true });
    const fakeAttBody = `${JSON.stringify({
      schema: "cimedic.release-isolation.v1",
      platform: process.platform,
      kind: process.platform === "darwin" ? "sandbox-exec" : "bwrap",
      bin: process.platform === "darwin" ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap",
      bin_sha256: "b".repeat(64),
      profile: "(version 1)(allow default)(deny network*)(deny file-write*)",
      write_denied_probe: { ok: true, exit_code: 86, code: "EPERM" },
      network_denied_probe: { ok: true, code: "EPERM" },
      verified_at: "2026-11-28T20:00:00.000Z",
    })}\n`;
    writeFileSync(join(writableRunner, "isolation", "attestation.v1.json"), fakeAttBody);
    writeFileSync(join(writableRunner, "isolation", "attestation.v1.json.done"), `${sha256Hex(fakeAttBody)}\n`);

    const spawnedWritable: string[] = [];
    const resWritable = releaseCheckMod.runReleaseCheck({
      repoDir,
      runnerDir: writableRunner,
      codeSha: "a".repeat(40),
      nowMs: () => Date.parse("2026-11-29T12:00:00.000Z"),
      spawnSubprocess: (bin, args) => {
        spawnedWritable.push(`${bin} ${args.join(" ")}`);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(resWritable.ok).toBe(false);
    expect(resWritable.exitCode).toBe(11);
    expect(spawnedWritable, "caller-writable runnerDir isolation attestation MUST spawn 0 subprocesses").toEqual([]);

    // 5. Verified read-only runnerDir isolation attestation MUST allow ONLY whitelisted git/gitleaks commands
    //    wrapped inside the attested sandbox binary (0 probe spawns) AND preserve H-18 S11 HOLD!
    const targetPlat: "darwin" | "linux" = process.platform === "darwin" ? "darwin" : "linux";
    const wrapperBin = targetPlat === "darwin" ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap";
    if (existsSync(wrapperBin)) {
      const binSha = sha256Hex(readFileSync(wrapperBin));
      const roAtt = createReadOnlyIsolationAttestation("r17-05-ro-runner", targetPlat, wrapperBin, binSha);
      try {
        const spawnedAttested: Array<{ bin: string; args: readonly string[] }> = [];
        const resAttested = releaseCheckMod.runReleaseCheck({
          repoDir,
          runnerDir: roAtt.runnerDir,
          trustedPmPublicKey: roAtt.trustedPmPublicKey,
          codeSha: "a".repeat(40),
          nowMs: () => Date.parse("2026-11-29T12:00:00.000Z"),
          spawnSubprocess: (bin, args) => {
            spawnedAttested.push({ bin, args });
            return { status: 0, stdout: "", stderr: "" };
          },
        });
        expect(spawnedAttested.length).toBeGreaterThan(0);
        for (const call of spawnedAttested) {
          expect(call.bin).toBe(wrapperBin);
          expect(call.args.join(" ")).not.toMatch(/\/true\b|createConnection|WRITE_DENIED|\bnode\b/);
        }
        // H-18 S11 HOLD still applies (exitCode 11 or non-zero)
        expect(resAttested.ok).toBe(false);
        expect(resAttested.exitCode).not.toBe(0);
      } finally {
        roAtt.restorePerms();
      }
    }
  });
});
