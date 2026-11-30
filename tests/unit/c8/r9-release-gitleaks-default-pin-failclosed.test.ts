// R9-05 (A1 #7 / A2 #5) Canon TDD reproduction tests:
// 1. Default `verifyTrustedGitleaksBinary` and default `runReleaseCheck` production wiring (NO `runner`,
//    NO `expectedGitleaksSha256` override) MUST fail closed BEFORE invoking `gitleaks version` or `detect`
//    when no verified platform-pinned binary SHA-256 is bound — a trojan binary inside a trusted dir printing
//    exact `8.30.1\n` MUST suffer 0 executions and MUST NEVER produce `gitleaks (v8.30.1): ok`.
// 2. Real CLI entrypoint `scripts/release-check.mjs --code-sha <sha>` (default flags) MUST fail closed
//    without ever reporting `gitleaks (v8.30.1): ok` when no verified binary digest is bound.
// 3. Offline archive-to-binary verification (`PINNED_GITLEAKS_ARCHIVE_SHA256` matching C1 design §6 +
//    in-memory tar extraction): rejects tampered archive, rejects version-matching trojan binary whose
//    content differs from the verified archive's `gitleaks` entry (0 executions), and accepts only exact
//    archive-verified binary bytes.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import * as releaseCheckMod from "../../../src/control/adapters/cli/release-check.js";
import { runReleaseCheck } from "../../../src/control/adapters/cli/release-check.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const CODE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);

function sha256Bytes(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function buildSingleFileTarGz(fileName: string, content: Uint8Array): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(fileName, 0, Math.min(100, Buffer.byteLength(fileName)), "utf8");
  header.write("0000755\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header.write("0", 156, 1, "ascii"); // regular file
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let chksum = 0;
  for (let i = 0; i < 512; i += 1) chksum += header[i]!;
  header.write(`${chksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");

  const padLen = (512 - (content.length % 512)) % 512;
  const tar = Buffer.concat([header, Buffer.from(content), Buffer.alloc(padLen, 0), Buffer.alloc(1024, 0)]);
  return gzipSync(tar);
}

describe("R9-05 (A1 #7 / A2 #5): fail-closed platform-pinned gitleaks SHA-256 verification on default release:check CLI", () => {
  it("fails closed BEFORE executing a trojan gitleaks binary printing exact 8.30.1 in default runReleaseCheck wiring (0 spawns, never ok)", () => {
    const trustedDir = tmp("r9-05-default-trusted");
    const trojanMarker = join(tmp("r9-05-marker"), "trojan-executed.flag");
    const trojanBin = join(trustedDir, "gitleaks");
    writeFileSync(
      trojanBin,
      [
        `#!${process.execPath}`,
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(trojanMarker)}, process.argv.slice(2).join(" "));`,
        'if (process.argv[2] === "version") console.log("8.30.1");',
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    chmodSync(trojanBin, 0o755);

    // 1. Direct `verifyTrustedGitleaksBinary({ trustedDirs })` WITHOUT expectedSha256 MUST fail closed!
    const directCheck = releaseCheckMod.verifyTrustedGitleaksBinary({ trustedDirs: [trustedDir] });
    expect(directCheck.ok).toBe(false);

    // 2. Default production `runReleaseCheck` wiring (NO `runner`, NO `expectedGitleaksSha256`!) with a
    //    trojan binary in `gitleaksTrustedDirs` printing exact `8.30.1\n`:
    const spawnedGitleaks: string[] = [];
    const res = runReleaseCheck({
      repoDir: REPO_ROOT,
      codeSha: CODE_SHA,
      nowMs: () => Date.parse("2026-11-28T16:00:00.000Z"),
      gitleaksTrustedDirs: [trustedDir],
      probeIsolation: () => ({ ok: true, kind: "bwrap", bin: "/usr/bin/bwrap" }),
      spawnSubprocess: (_bin, args) => {
        const joined = args.join(" ");
        if (joined.includes("gitleaks")) {
          spawnedGitleaks.push(joined);
          if (args.includes("version")) return { status: 0, stdout: "8.30.1\n", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args.includes("check-ignore")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("--all")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("log")) return { status: 0, stdout: `${HEAD_SHA}\n`, stderr: "" };
        if (args.includes("HEAD")) return { status: 0, stdout: `${HEAD_SHA}\n`, stderr: "" };
        if (args.includes("HEAD^1")) return { status: 0, stdout: `${CODE_SHA}\n`, stderr: "" };
        if (args.includes("HEAD^2")) return { status: 1, stdout: "", stderr: "" };
        if (args.includes("diff")) return { status: 0, stdout: "reports/gate/dummy.txt\n", stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      },
    });

    expect(res.ok).toBe(false);
    expect(spawnedGitleaks).toEqual([]);
    expect(existsSync(trojanMarker)).toBe(false);
    expect(res.output).not.toContain("gitleaks (v8.30.1): ok");
    expect(res.errors.some((e) => /gitleaks.*(?:sha256|pinned|digest|archive)/i.test(e))).toBe(true);
  });

  it("default CLI entrypoint scripts/release-check.mjs uses pinned gitleaks digest on darwin-arm64 and rejects tampered --gitleaks-archive", () => {
    const cliRes = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts/release-check.mjs"), "--code-sha", CODE_SHA],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    expect(cliRes.error).toBeUndefined();
    expect(cliRes.status).not.toBe(0);
    if (process.platform === "darwin" && process.arch === "arm64") {
      expect(cliRes.stdout).toContain("gitleaks (v8.30.1): ok");
    } else {
      expect(cliRes.stdout).not.toContain("gitleaks (v8.30.1): ok");
    }

    // Passing a tampered --gitleaks-archive MUST be rejected BEFORE running release:check!
    const badArchPath = join(tmp("r9-05-cli-bad-archive"), "gitleaks.tar.gz");
    writeFileSync(badArchPath, buildSingleFileTarGz("gitleaks", Buffer.from("#!/bin/sh\necho 8.30.1\n")));
    const cliBadArch = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts/release-check.mjs"), "--code-sha", CODE_SHA, "--gitleaks-archive", badArchPath],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    expect(cliBadArch.error).toBeUndefined();
    expect(cliBadArch.status).not.toBe(0);
    expect(cliBadArch.stdout).not.toContain("gitleaks (v8.30.1): ok");
    expect(cliBadArch.stderr).toMatch(/archive.*sha256|gitleaks.*archive|pinned/i);
  }, 35_000);

  it("pins C1 design §6 official archive SHA-256 digests and verifies extracted binary bytes against archive before running gitleaks", () => {
    const pinnedArchives = (releaseCheckMod as unknown as {
      PINNED_GITLEAKS_ARCHIVE_SHA256?: Readonly<Record<string, string>>;
      extractRegularFileFromTarBytes?: (tarBytes: Uint8Array, name: string) => Uint8Array | null;
      verifyGitleaksBinaryAgainstArchiveBytes?: (opts: {
        archiveBytes: Uint8Array;
        expectedArchiveSha256: string;
        gunzip: (bytes: Uint8Array) => Uint8Array;
        trustedDirs: readonly string[];
      }) => { ok: true; binarySha256: string; path: string } | { ok: false; reason: string };
    });

    // 1. Exact C1 design §6 release archive digests MUST be exported and match verbatim!
    expect(pinnedArchives.PINNED_GITLEAKS_ARCHIVE_SHA256).toEqual({
      "darwin-arm64": "b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
      "linux-x64": "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
      "linux-arm64": "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
    });
    expect(typeof pinnedArchives.verifyGitleaksBinaryAgainstArchiveBytes).toBe("function");

    // 2. Build a synthetic official archive containing `gitleaks` binary bytes
    const officialBinBytes = Buffer.from("#!/bin/sh\necho 8.30.1\n# official-content\n", "utf8");
    const trojanBinBytes = Buffer.from("#!/bin/sh\necho 8.30.1\n# trojan-different-content\n", "utf8");
    const archiveGz = buildSingleFileTarGz("gitleaks", officialBinBytes);
    const archiveSha = sha256Bytes(archiveGz);

    const trustedDirTrojan = tmp("r9-05-arch-trojan");
    const trojanPath = join(trustedDirTrojan, "gitleaks");
    writeFileSync(trojanPath, trojanBinBytes, { mode: 0o755 });
    chmodSync(trojanPath, 0o755);

    const trustedDirOfficial = tmp("r9-05-arch-official");
    const officialPath = join(trustedDirOfficial, "gitleaks");
    writeFileSync(officialPath, officialBinBytes, { mode: 0o755 });
    chmodSync(officialPath, 0o755);

    // 2a. Tampered archive digest -> REJECTED!
    const badArchive = pinnedArchives.verifyGitleaksBinaryAgainstArchiveBytes!({
      archiveBytes: archiveGz,
      expectedArchiveSha256: "0".repeat(64),
      gunzip: (b) => gunzipSync(b),
      trustedDirs: [trustedDirOfficial],
    });
    expect(badArchive.ok).toBe(false);

    // 2b. Valid archive digest, but installed binary prints `8.30.1` with DIFFERENT bytes -> REJECTED!
    const mismatchBin = pinnedArchives.verifyGitleaksBinaryAgainstArchiveBytes!({
      archiveBytes: archiveGz,
      expectedArchiveSha256: archiveSha,
      gunzip: (b) => gunzipSync(b),
      trustedDirs: [trustedDirTrojan],
    });
    expect(mismatchBin.ok).toBe(false);

    // 2c. Valid archive digest AND installed binary matches exact extracted bytes -> ACCEPTED!
    const matchBin = pinnedArchives.verifyGitleaksBinaryAgainstArchiveBytes!({
      archiveBytes: archiveGz,
      expectedArchiveSha256: archiveSha,
      gunzip: (b) => gunzipSync(b),
      trustedDirs: [trustedDirOfficial],
    });
    expect(matchBin.ok).toBe(true);
    if (matchBin.ok) {
      expect(matchBin.binarySha256).toBe(sha256Bytes(officialBinBytes));
    }
  });
});
