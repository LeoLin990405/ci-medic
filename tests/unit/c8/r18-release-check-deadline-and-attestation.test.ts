// R18-01 (A1 C2 / A2 C2 / A1 Imp #2 / A2 Imp #4):
// 1. Chicago deadline before isolation attestation -> exit 1 + "deadline passed: do not push" (0 spawns).
// 2. Same-UID caller-forged 0555 attestation -> exit 11, 0 spawns (no asymmetric PM signature).
// 3. PM-signed same-UID attestation with injected trusted public key -> may enter attested runner (still H-18 HOLD).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as releaseCheckMod from "../../../src/control/adapters/cli/release-check.js";
import { createPmIsolationKeypair, signIsolationAttestationJson } from "./_pm-isolation-attestation.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

describe("R18-01: release-check deadline ordering and same-UID isolation attestation rejection", () => {
  it("returns exit 1 with deadline error before isolation attestation probe when Chicago wall clock is past cutoff (0 subprocess spawns)", () => {
    const repoDir = tmp("r18-01-deadline-repo");
    writeFileSync(join(repoDir, ".agentware.toml"), '[project]\nname = "ci-medic"\n');
    writeFileSync(join(repoDir, "LICENSE"), "MIT License\n");
  const spawned: string[] = [];
    const res = releaseCheckMod.runReleaseCheck({
      repoDir,
      codeSha: "a".repeat(40),
      nowMs: () => Date.parse("2026-11-30T18:00:01.000Z"),
      spawnSubprocess: (bin, args) => {
        spawned.push(`${bin} ${args.join(" ")}`);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.errors).toContain("deadline passed: do not push");
    expect(spawned, "past-deadline release:check MUST spawn 0 subprocesses even with no isolation attestation").toEqual([]);
  });

  it("rejects caller-owned 0555 self-forged isolation attestation with 0 subprocess spawns", () => {
    const repoDir = tmp("r18-01-same-uid-repo");
    writeFileSync(join(repoDir, ".agentware.toml"), '[project]\nname = "ci-medic"\n');
    writeFileSync(join(repoDir, "LICENSE"), "MIT License\n");
    const platform: "darwin" | "linux" = process.platform === "darwin" ? "darwin" : "linux";
    const wrapperBin = platform === "darwin" ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap";
    if (!existsSync(wrapperBin)) {
      expect.fail(`required system wrapper missing: ${wrapperBin}`);
    }
    const binSha = sha256Hex(readFileSync(wrapperBin));
    const runnerDir = tmp("r18-01-self-forged-runner");
    mkdirSync(join(runnerDir, "runs"), { recursive: true });
    mkdirSync(join(runnerDir, "isolation"), { recursive: true });
    const doc =
      platform === "darwin"
        ? {
            schema: "cimedic.release-isolation.v1",
            platform: "darwin",
            kind: "sandbox-exec",
            bin: wrapperBin,
            bin_sha256: binSha,
            profile: "(version 1)(allow default)(deny network*)(deny file-write*)",
            write_denied_probe: { ok: true, exit_code: 86, code: "EPERM" },
            network_denied_probe: { ok: true, code: "EPERM" },
            verified_at: "2026-11-28T20:00:00.000Z",
          }
        : {
            schema: "cimedic.release-isolation.v1",
            platform: "linux",
            kind: "bwrap",
            bin: wrapperBin,
            bin_sha256: binSha,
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
    const body = `${JSON.stringify(doc, null, 2)}\n`;
    writeFileSync(join(runnerDir, "isolation", "attestation.v1.json"), body, { mode: 0o444 });
    writeFileSync(join(runnerDir, "isolation", "attestation.v1.json.done"), `${sha256Hex(body)}\n`, { mode: 0o444 });
    chmodSync(join(runnerDir, "isolation"), 0o555);
    chmodSync(join(runnerDir, "runs"), 0o555);
    chmodSync(runnerDir, 0o555);
    try {
      const spawned: string[] = [];
      const res = releaseCheckMod.runReleaseCheck({
        repoDir,
        runnerDir,
        codeSha: "a".repeat(40),
        nowMs: () => Date.parse("2026-11-29T12:00:00.000Z"),
        spawnSubprocess: (bin, args) => {
          spawned.push(`${bin} ${args.join(" ")}`);
          return { status: 0, stdout: "", stderr: "" };
        },
      });
      expect(res.exitCode).toBe(11);
      expect(spawned).toEqual([]);
      expect(res.errors.join("\n")).toMatch(/self-forged|PM Ed25519|candidate|Q-C8-REL-PM-KEY-ISSUER/i);
    } finally {
      try {
        chmodSync(runnerDir, 0o755);
        chmodSync(join(runnerDir, "runs"), 0o755);
        chmodSync(join(runnerDir, "isolation"), 0o755);
      } catch {
        // ignore
      }
    }
  });

  it("accepts PM-signed same-UID attestation when trusted public key is injected (spawns only via attested sandbox)", () => {
    const repoDir = tmp("r18-01-pm-signed-repo");
    writeFileSync(join(repoDir, ".agentware.toml"), '[project]\nname = "ci-medic"\n');
    writeFileSync(join(repoDir, "LICENSE"), "MIT License\n");
    const platform: "darwin" | "linux" = process.platform === "darwin" ? "darwin" : "linux";
    const wrapperBin = platform === "darwin" ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap";
    if (!existsSync(wrapperBin)) {
      expect.fail(`required system wrapper missing: ${wrapperBin}`);
    }
    const binSha = sha256Hex(readFileSync(wrapperBin));
    const { trustedPmPublicKey, privateKey } = createPmIsolationKeypair();
    const runnerDir = tmp("r18-01-pm-signed-runner");
    mkdirSync(join(runnerDir, "runs"), { recursive: true });
    mkdirSync(join(runnerDir, "isolation"), { recursive: true });
    const unsignedDoc =
      platform === "darwin"
        ? {
            schema: "cimedic.release-isolation.v1",
            platform: "darwin",
            kind: "sandbox-exec",
            bin: wrapperBin,
            bin_sha256: binSha,
            profile: "(version 1)(allow default)(deny network*)(deny file-write*)",
            write_denied_probe: { ok: true, exit_code: 86, code: "EPERM" },
            network_denied_probe: { ok: true, code: "EPERM" },
            verified_at: "2026-11-28T20:00:00.000Z",
          }
        : {
            schema: "cimedic.release-isolation.v1",
            platform: "linux",
            kind: "bwrap",
            bin: wrapperBin,
            bin_sha256: binSha,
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
    const body = signIsolationAttestationJson(unsignedDoc, privateKey);
    writeFileSync(join(runnerDir, "isolation", "attestation.v1.json"), body, { mode: 0o444 });
    writeFileSync(join(runnerDir, "isolation", "attestation.v1.json.done"), `${sha256Hex(body)}\n`, { mode: 0o444 });
    chmodSync(join(runnerDir, "isolation"), 0o555);
    chmodSync(join(runnerDir, "runs"), 0o555);
    chmodSync(runnerDir, 0o555);
    try {
      const spawned: Array<{ bin: string; args: readonly string[] }> = [];
      const res = releaseCheckMod.runReleaseCheck({
        repoDir,
        runnerDir,
        codeSha: "a".repeat(40),
        trustedPmPublicKey,
        nowMs: () => Date.parse("2026-11-29T12:00:00.000Z"),
        spawnSubprocess: (bin, args) => {
          spawned.push({ bin, args });
          return { status: 0, stdout: "", stderr: "" };
        },
      });
      expect(spawned.length).toBeGreaterThan(0);
      for (const call of spawned) {
        expect(call.bin).toBe(wrapperBin);
      }
      expect(res.exitCode).not.toBe(0);
    } finally {
      chmodSync(runnerDir, 0o755);
      chmodSync(join(runnerDir, "runs"), 0o755);
      chmodSync(join(runnerDir, "isolation"), 0o755);
    }
  });
});