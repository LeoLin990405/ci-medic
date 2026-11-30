// R8-06 (A1 Imp #1, #3 + A2 Imp #1, #2) Canon TDD reproduction tests:
// 1. Exact `gitleaks version` token verification: reject suffixed/pre-release/dirty/extra-token outputs
//    (`v8.30.1-rc1`, `8.30.1-dirty`, `8.30.1+custom`, `8.30.1 extra`) and stderr-contaminated output
//    with exit 1 and ZERO `gitleaks detect` invocations, while accepting exact `8.30.1` / `v8.30.1`.
// 2. Resolved `gitleaks` binary source confinement: `resolveTrustedBinary` rejects symlinks whose
//    realpath escapes trusted binary directories (e.g. trusted dir symlink -> untrusted /tmp binary)
//    and rejects world-writable binaries.
// 3. Binary SHA-256 integrity verification (`verifyTrustedGitleaksBinary` + `runReleaseCheck`):
//    mismatched digest fails closed with exit 1 and ZERO `gitleaks version`/`detect` calls; matching
//    trusted binary & digest proceeds cleanly.
import { createHash } from "node:crypto";
import { chmodSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as releaseCheckMod from "../../../src/control/adapters/cli/release-check.js";
import {
  resolveTrustedBinary,
  runReleaseCheck,
  type ReleaseCommandRunner,
} from "../../../src/control/adapters/cli/release-check.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const CODE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);

function sha256Bytes(buf: string | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeMockReleaseRunner(
  gitleaksVersionOut: { status: number; stdout: string; stderr?: string },
  seenGitleaksArgs: string[],
): ReleaseCommandRunner {
  return (cmd, args) => {
    if (cmd === "gitleaks") {
      seenGitleaksArgs.push(args.join(" "));
      if (args[0] === "version") return gitleaksVersionOut;
      return { status: 0, stdout: "" };
    }
    if (cmd === "git") {
      if (args[0] === "check-ignore") return { status: 0, stdout: "" };
      if (args[0] === "log" && args[1] === "--all") return { status: 0, stdout: "" };
      if (args[0] === "log") return { status: 0, stdout: `${HEAD_SHA}\n` };
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { status: 0, stdout: `${HEAD_SHA}\n` };
      if (args[0] === "rev-parse" && args[1] === "HEAD^1") return { status: 0, stdout: `${CODE_SHA}\n` };
      if (args[0] === "rev-parse" && args[1] === "HEAD^2") return { status: 1, stdout: "" };
      if (args[0] === "diff") return { status: 0, stdout: "reports/gate/dummy.txt\n" };
    }
    return { status: 0, stdout: "" };
  };
}

describe("R8-06 (A1 Imp #3 + A2 Imp #2): exact gitleaks v8.30.1 version matching and binary source/integrity verification", () => {
  it("rejects suffixed, dirty, extra-token, or stderr-contaminated gitleaks version outputs with 0 detect calls", () => {
    const badOutputs: Array<{ label: string; out: { status: number; stdout: string; stderr?: string } }> = [
      { label: "v8.30.1-rc1", out: { status: 0, stdout: "v8.30.1-rc1\n" } },
      { label: "8.30.1-dirty", out: { status: 0, stdout: "8.30.1-dirty\n" } },
      { label: "8.30.1+custom", out: { status: 0, stdout: "8.30.1+custom\n" } },
      { label: "8.30.1 extra token", out: { status: 0, stdout: "gitleaks 8.30.1 beta\n" } },
      { label: "stderr-only 8.30.1", out: { status: 0, stdout: "", stderr: "8.30.1\n" } },
      { label: "stdout+stderr mix", out: { status: 0, stdout: "8.30.1\n", stderr: "warning: 8.30.1-rc\n" } },
    ];

    for (const { label, out } of badOutputs) {
      const seen: string[] = [];
      const res = runReleaseCheck({
        repoDir: REPO_ROOT,
        codeSha: CODE_SHA,
        nowMs: () => Date.parse("2026-11-28T16:00:00.000Z"),
        runner: makeMockReleaseRunner(out, seen),
      });
      expect(res.exitCode, `case ${label}`).toBe(1);
      expect(seen, `case ${label} must invoke version only and 0 detect calls`).toEqual(["version"]);
      expect(
        res.errors.some((e) => e.includes("gitleaks version mismatch")),
        `case ${label}: ${res.errors.join("; ")}`,
      ).toBe(true);
    }

    // Positive controls: exact `8.30.1` and `v8.30.1` with empty stderr proceed to `detect`!
    for (const exactOut of ["8.30.1\n", "v8.30.1\n"]) {
      const seen: string[] = [];
      const res = runReleaseCheck({
        repoDir: REPO_ROOT,
        codeSha: CODE_SHA,
        nowMs: () => Date.parse("2026-11-28T16:00:00.000Z"),
        runner: makeMockReleaseRunner({ status: 0, stdout: exactOut, stderr: "" }, seen),
      });
      expect(seen).toEqual(["version", "detect --no-banner --log-opts=--all"]);
      expect(res.output).toContain("gitleaks (v8.30.1): ok");
      expect(res.errors.some((e) => e.includes("gitleaks"))).toBe(false);
    }
  });

  it("rejects symlinked gitleaks binary escaping trusted dirs into an untrusted directory", () => {
    const trustedDir = tmp("r8-06-trusted-bin");
    const untrustedDir = tmp("r8-06-untrusted-bin");
    const evilBin = join(untrustedDir, "fake-gitleaks");
    writeFileSync(evilBin, "#!/bin/sh\necho 8.30.1\n", { mode: 0o755 });
    chmodSync(evilBin, 0o755);

    // Symlink inside trustedDir pointing OUTSIDE trustedDir -> MUST be rejected!
    const escapedLink = join(trustedDir, "gitleaks");
    symlinkSync(evilBin, escapedLink);
    expect(resolveTrustedBinary("gitleaks", [trustedDir])).toBeNull();

    // Positive control: real executable regular file inside trustedDir -> accepted!
    const trustedDir2 = tmp("r8-06-trusted-bin-ok");
    const goodBin = join(trustedDir2, "gitleaks");
    writeFileSync(goodBin, "#!/bin/sh\necho 8.30.1\n", { mode: 0o755 });
    chmodSync(goodBin, 0o755);
    expect(resolveTrustedBinary("gitleaks", [trustedDir2])).toBe(goodBin);
  });

  it("verifies resolved gitleaks binary source & SHA-256 digest before running gitleaks version/detect (0 invocations on mismatch)", () => {
    const trustedDir = tmp("r8-06-digest-bin");
    const goodBin = join(trustedDir, "gitleaks");
    const binBytes = "#!/bin/sh\necho 8.30.1\n";
    writeFileSync(goodBin, binBytes, { mode: 0o755 });
    chmodSync(goodBin, 0o755);
    const actualSha = sha256Bytes(binBytes);
    const wrongSha = "f".repeat(64);

    // Exported helper must verify source + digest
    const verifyFn = (
      releaseCheckMod as unknown as {
        verifyTrustedGitleaksBinary?: (opts?: {
          trustedDirs?: readonly string[];
          expectedSha256?: string;
        }) => { ok: true; path: string; realpath: string; sha256: string } | { ok: false; reason: string };
      }
    ).verifyTrustedGitleaksBinary;
    expect(typeof verifyFn).toBe("function");

    const okCheck = verifyFn!({ trustedDirs: [trustedDir], expectedSha256: actualSha });
    expect(okCheck.ok).toBe(true);
    if (okCheck.ok) {
      expect(okCheck.sha256).toBe(actualSha);
    }

    const badCheck = verifyFn!({ trustedDirs: [trustedDir], expectedSha256: wrongSha });
    expect(badCheck.ok).toBe(false);

    // End-to-end runReleaseCheck with expectedGitleaksSha256 mismatch -> exit 1 & ZERO gitleaks invocations!
    const seenMismatch: string[] = [];
    const resMismatch = runReleaseCheck({
      repoDir: REPO_ROOT,
      codeSha: CODE_SHA,
      nowMs: () => Date.parse("2026-11-28T16:00:00.000Z"),
      runner: makeMockReleaseRunner({ status: 0, stdout: "8.30.1\n" }, seenMismatch),
      gitleaksTrustedDirs: [trustedDir],
      expectedGitleaksSha256: wrongSha,
    } as Parameters<typeof runReleaseCheck>[0]);
    expect(resMismatch.exitCode).toBe(1);
    expect(seenMismatch).toEqual([]);
    expect(resMismatch.errors.some((e) => /gitleaks.*(?:sha256|digest|source|binary)/i.test(e))).toBe(true);

    // Matching digest -> proceeds cleanly to version + detect!
    const seenMatch: string[] = [];
    const resMatch = runReleaseCheck({
      repoDir: REPO_ROOT,
      codeSha: CODE_SHA,
      nowMs: () => Date.parse("2026-11-28T16:00:00.000Z"),
      runner: makeMockReleaseRunner({ status: 0, stdout: "8.30.1\n" }, seenMatch),
      gitleaksTrustedDirs: [trustedDir],
      expectedGitleaksSha256: actualSha,
    } as Parameters<typeof runReleaseCheck>[0]);
    expect(seenMatch).toEqual(["version", "detect --no-banner --log-opts=--all"]);
    expect(resMatch.output).toContain("gitleaks (v8.30.1): ok");
    expect(resMatch.errors.some((e) => e.includes("gitleaks"))).toBe(false);
  });
});
