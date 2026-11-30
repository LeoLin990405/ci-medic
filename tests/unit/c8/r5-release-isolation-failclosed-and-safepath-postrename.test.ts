// R5-08 + R17-05 (A1 C8 / A2 C7 / A2 #6 + A1 Imp-2) Canon TDD reproduction tests:
// 1. release-check.ts removes `env-only` fallback, write-permissive bare `unshare -rn`, AND direct active
//    TCP/write probe child spawns (`A2 #6`). `probeOsIsolationWrapper()` consumes read-only PM-isolated
//    trusted-gate isolation attestation evidence (`isolation/attestation.v1.json` + `.done`) proving BOTH
//    kernel filesystem write refusal AND kernel network refusal with 0 direct probe spawns.
// 2. When verified kernel no-network + read-only isolation is unavailable, runReleaseCheck MUST fail closed
//    (exit 11) BEFORE spawning ANY `git` or `gitleaks` subprocess (0 spawns).
// 3. safe-path.ts writeFileAtomicConfined() MUST re-verify parent ancestor `(dev, ino)` AND
//    `O_RDONLY | O_NOFOLLOW` `fstatSync` on destination matching the written temp file's `(dev, ino)` after renameSync.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as releaseCheckMod from "../../../src/control/adapters/cli/release-check.js";
import * as safePathMod from "../../../src/control/adapters/cli/safe-path.js";
import { createPmIsolationKeypair, signIsolationAttestationJson } from "./_pm-isolation-attestation.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function makeReadOnlyRunnerAttestation(
  name: string,
  doc: Record<string, unknown>,
  sign = false,
): {
  repoDir: string;
  runnerDir: string;
  trustedPmPublicKey?: Uint8Array;
  restore: () => void;
} {
  const pm = sign ? createPmIsolationKeypair() : null;
  const repoDir = tmp(`${name}-repo`);
  const runnerDir = tmp(`${name}-runner`);
  const runsDir = join(runnerDir, "runs");
  const isoDir = join(runnerDir, "isolation");
  mkdirSync(runsDir, { recursive: true });
  mkdirSync(isoDir, { recursive: true });
  const body = pm ? signIsolationAttestationJson(doc, pm.privateKey) : `${JSON.stringify(doc, null, 2)}\n`;
  const attPath = join(isoDir, "attestation.v1.json");
  const donePath = join(isoDir, "attestation.v1.json.done");
  writeFileSync(attPath, body, { mode: 0o444 });
  writeFileSync(donePath, `${createHash("sha256").update(body).digest("hex")}\n`, { mode: 0o444 });
  chmodSync(isoDir, 0o555);
  chmodSync(runsDir, 0o555);
  chmodSync(runnerDir, 0o555);
  return {
    repoDir,
    runnerDir,
    ...(pm ? { trustedPmPublicKey: pm.trustedPmPublicKey } : {}),
    restore: () => {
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

describe("R5-08 + R17-05 (A1 C8 / A2 C7 / A2 #6): fail-closed kernel no-network + read-only isolation attestation before spawning release:check subprocesses", () => {
  it("probeOsIsolationWrapper never returns env-only or bare unshare, spawns 0 probes, and rejects attestations failing write-denial or network-denial checks", () => {
    // 1. Unattested call MUST fail closed as `unavailable` (never `env-only` or bare `unshare`, 0 child spawns!).
    const unattested = releaseCheckMod.probeOsIsolationWrapper() as { ok?: boolean; kind: string; reason?: string };
    expect(unattested.ok).toBe(false);
    expect(unattested.kind).toBe("unavailable");
    expect(typeof unattested.reason).toBe("string");
    expect((unattested.reason ?? "").length).toBeGreaterThan(0);

    type ProbeFn = (opts?: {
      repoDir?: string;
      runnerDir?: string;
      platform?: string;
      exists?: (p: string) => boolean;
      hashFile?: (p: string) => string | null;
    }) => { ok: boolean; kind: string; reason?: string };
    const probe = releaseCheckMod.probeOsIsolationWrapper as unknown as ProbeFn;
    const binSha = "c".repeat(64);
    const bwrapArgs = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--die-with-parent", "--"];
    const sbProfile = "(version 1)(allow default)(deny network*)(deny file-write*)";

    // 2. Linux attestation naming bare `unshare` (not `bwrap`) MUST fail closed as unavailable!
    {
      const fx = makeReadOnlyRunnerAttestation("r5-08-unshare", {
        schema: "cimedic.release-isolation.v1",
        platform: "linux",
        kind: "unshare",
        bin: "/usr/bin/unshare",
        bin_sha256: binSha,
        write_denied_probe: { ok: true, exit_code: 86, code: "EROFS" },
        network_denied_probe: { ok: true, code: "ENETUNREACH" },
        verified_at: "2026-11-28T20:00:00.000Z",
      });
      try {
        const res = probe({
          repoDir: fx.repoDir,
          runnerDir: fx.runnerDir,
          platform: "linux",
          exists: (p) => p === "/usr/bin/unshare",
          hashFile: () => binSha,
        });
        expect(res.ok).toBe(false);
        expect(res.kind).toBe("unavailable");
      } finally {
        fx.restore();
      }
    }

    // 3. Attestation where write-denial probe did NOT pass (e.g. WRITE_ALLOWED) MUST be rejected!
    {
      const fx = makeReadOnlyRunnerAttestation("r5-08-writable", {
        schema: "cimedic.release-isolation.v1",
        platform: "darwin",
        kind: "sandbox-exec",
        bin: "/usr/bin/sandbox-exec",
        bin_sha256: binSha,
        profile: sbProfile,
        write_denied_probe: { ok: false, exit_code: 42, code: "WRITE_ALLOWED" },
        network_denied_probe: { ok: true, code: "EPERM" },
        verified_at: "2026-11-28T20:00:00.000Z",
      });
      try {
        const res = probe({
          repoDir: fx.repoDir,
          runnerDir: fx.runnerDir,
          platform: "darwin",
          exists: (p) => p === "/usr/bin/sandbox-exec",
          hashFile: () => binSha,
        });
        expect(res.ok).toBe(false);
        expect(res.kind).toBe("unavailable");
      } finally {
        fx.restore();
      }
    }

    // 4. Attestation where network probe saw ECONNREFUSED (socket allowed!) MUST be rejected!
    {
      const fx = makeReadOnlyRunnerAttestation("r5-08-netleak", {
        schema: "cimedic.release-isolation.v1",
        platform: "darwin",
        kind: "sandbox-exec",
        bin: "/usr/bin/sandbox-exec",
        bin_sha256: binSha,
        profile: sbProfile,
        write_denied_probe: { ok: true, exit_code: 86, code: "EPERM" },
        network_denied_probe: { ok: true, code: "ECONNREFUSED" },
        verified_at: "2026-11-28T20:00:00.000Z",
      });
      try {
        const res = probe({
          repoDir: fx.repoDir,
          runnerDir: fx.runnerDir,
          platform: "darwin",
          exists: (p) => p === "/usr/bin/sandbox-exec",
          hashFile: () => binSha,
        });
        expect(res.ok).toBe(false);
        expect(res.kind).toBe("unavailable");
      } finally {
        fx.restore();
      }
    }

    // 5. Verified read-only Linux bwrap attestation proving BOTH kernel write refusal (exit 86 EROFS)
    //    AND kernel network refusal (ENETUNREACH) + matching bin_sha256 succeeds with 0 probe spawns!
    {
      const fx = makeReadOnlyRunnerAttestation(
        "r5-08-bwrap-ok",
        {
          schema: "cimedic.release-isolation.v1",
          platform: "linux",
          kind: "bwrap",
          bin: "/usr/bin/bwrap",
          bin_sha256: binSha,
          prefix_args: bwrapArgs,
          write_denied_probe: { ok: true, exit_code: 86, code: "EROFS" },
          network_denied_probe: { ok: true, code: "ENETUNREACH" },
          verified_at: "2026-11-28T20:00:00.000Z",
        },
        true,
      );
      try {
        const res = probe({
          repoDir: fx.repoDir,
          runnerDir: fx.runnerDir,
          platform: "linux",
          ...(fx.trustedPmPublicKey ? { trustedPmPublicKey: fx.trustedPmPublicKey } : {}),
          exists: (p) => p === "/usr/bin/bwrap",
          hashFile: (p) => (p === "/usr/bin/bwrap" ? binSha : null),
        });
        expect(res.ok).toBe(true);
        expect(res.kind).toBe("bwrap");
      } finally {
        fx.restore();
      }
    }
  });

  it("runReleaseCheck fails closed with exit 11 and spawns ZERO git/gitleaks subprocesses when kernel isolation is unavailable", () => {
    const repoDir = tmp("r5-08-no-isolation-repo");
    writeFileSync(join(repoDir, ".agentware.toml"), "[project]\nname = \"ci-medic\"\n");
    writeFileSync(join(repoDir, "LICENSE"), "MIT License\n");

    const spawned: string[] = [];
    const res = releaseCheckMod.runReleaseCheck({
      repoDir,
      codeSha: "a".repeat(40),
      nowMs: () => Date.parse("2026-11-30T15:00:00.000Z"),
      // Inject unavailable kernel isolation + spawn spy proving 0 subprocesses are launched!
      probeIsolation: () => ({ ok: false, kind: "unavailable", reason: "nested Seatbelt EPERM" }),
      spawnSubprocess: (bin: string, args: readonly string[]) => {
        spawned.push(`${bin} ${args.join(" ")}`);
        return { status: 0, stdout: "", stderr: "" };
      },
    } as Parameters<typeof releaseCheckMod.runReleaseCheck>[0]);

    expect(spawned).toEqual([]);
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(11);
    expect(res.errors.join("\n")).toMatch(/isolation|read-only|no-network|unavailable/i);
    expect(res.output).not.toContain("env history: ok");
    expect(res.output).not.toContain("gitleaks: ok");
  });
});

describe("R5-08 (A1 Imp-2): safe-path writeFileAtomicConfined post-rename parent & destination (dev, ino) verification", () => {
  it("detects post-rename destination inode replacement, symlink swap, and ancestor swap via O_RDONLY|O_NOFOLLOW fstatSync", () => {
    type ConfinedWriteFn = (
      rootDir: string,
      relPath: string,
      content: string,
      opts?: {
        mode?: number;
        fsync?: boolean;
        onBeforeRename?: () => void;
        onAfterRename?: () => void;
      },
    ) => { ok: boolean; absPath?: string; error?: string };
    const writeConfined = safePathMod.writeFileAtomicConfined as unknown as ConfinedWriteFn;

    // 1. Post-rename destination replaced with a different regular file (different inode!) MUST fail!
    {
      const root = tmp("r5-08-postrename-inode");
      mkdirSync(join(root, "sub"), { recursive: true });
      const target = join(root, "sub/data.json");
      const res = writeConfined(root, "sub/data.json", '{"trusted":true}\n', {
        mode: 0o600,
        onAfterRename: () => {
          unlinkSync(target);
          writeFileSync(target, '{"tampered":true}\n', { mode: 0o600 });
        },
      });
      expect(res.ok).toBe(false);
      expect(res.error ?? "").toMatch(/inode|dev\/ino|post-rename/i);
    }

    // 2. Post-rename destination replaced with a symlink pointing outside root MUST fail via O_NOFOLLOW!
    {
      const root = tmp("r5-08-postrename-symlink");
      const outside = join(tmp("r5-08-outside"), "victim.txt");
      writeFileSync(outside, "OUTSIDE\n");
      mkdirSync(join(root, "sub"), { recursive: true });
      const target = join(root, "sub/data.json");
      const res = writeConfined(root, "sub/data.json", '{"trusted":true}\n', {
        mode: 0o600,
        onAfterRename: () => {
          unlinkSync(target);
          symlinkSync(outside, target);
        },
      });
      expect(res.ok).toBe(false);
    }

    // 3. Post-rename parent directory swapped with another directory MUST fail!
    {
      const root = tmp("r5-08-postrename-parent");
      const decoy = tmp("r5-08-postrename-decoy");
      mkdirSync(join(root, "sub"), { recursive: true });
      writeFileSync(join(decoy, "data.json"), '{"decoy":true}\n');
      const res = writeConfined(root, "sub/data.json", '{"trusted":true}\n', {
        mode: 0o600,
        onAfterRename: () => {
          renameSync(join(root, "sub"), join(root, "sub-orig"));
          renameSync(decoy, join(root, "sub"));
        },
      });
      expect(res.ok).toBe(false);
      expect(res.error ?? "").toMatch(/parent|chain|post-rename|inode/i);
    }

    // 4. Clean write without post-rename tampering succeeds!
    {
      const root = tmp("r5-08-postrename-clean");
      const res = writeConfined(root, "sub/data.json", '{"ok":true}\n', { mode: 0o600, fsync: true });
      expect(res.ok).toBe(true);
      expect(readFileSync(join(root, "sub/data.json"), "utf8")).toBe('{"ok":true}\n');
    }
  });
});
