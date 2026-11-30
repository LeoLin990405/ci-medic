// R7-08 (A1 Imp-3 + A2 Imp-2) Canon TDD reproduction tests:
// 1. `AGENT.md` Runtime tools table pins `gitleaks` at `v8.30.1` (matching C1 gate design §6, no floating `8.x`)
//    and documents Linux `/usr/bin/bwrap` (bubblewrap) confinement dependency, while passing `docs:check`.
// 2. `release-check.ts` verifies `gitleaks version` (`8.30.1` / `v8.30.1`) via the confined runner BEFORE
//    invoking `gitleaks detect`, failing closed (exit 1, 0 detect calls) on version mismatch or probe failure.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runDocsCheck } from "../../../src/control/adapters/cli/docs-check.js";
import {
  assertAllowedCommand,
  ForbiddenReleaseActionError,
  runReleaseCheck,
  type ReleaseCommandRunner,
} from "../../../src/control/adapters/cli/release-check.js";
import { REPO_ROOT } from "../../helpers/repo.js";

const CODE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);

function makeMockReleaseRunner(gitleaksVersionOut: { status: number; stdout: string }, detectCalls: string[]): ReleaseCommandRunner {
  return (cmd, args) => {
    if (cmd === "gitleaks" && args[0] === "version") {
      return gitleaksVersionOut;
    }
    if (cmd === "gitleaks" && args[0] === "detect") {
      detectCalls.push(args.join(" "));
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

describe("R7-08 (A1 Imp-3 + A2 Imp-2): pin gitleaks v8.30.1 & Linux /usr/bin/bwrap in AGENT.md and enforce gitleaks version check in release:check", () => {
  it("pins gitleaks at v8.30.1 and documents Linux /usr/bin/bwrap in AGENT.md while keeping docs:check green", () => {
    const agentText = readFileSync(join(REPO_ROOT, "AGENT.md"), "utf8");
    expect(agentText).toContain("v8.30.1");
    expect(agentText).not.toMatch(/gitleaks\s*\|\s*`8\.x`/);
    expect(agentText).toContain("/usr/bin/bwrap");
    expect(agentText.toLowerCase()).toContain("bubblewrap");

    const docsRes = runDocsCheck({ repoDir: REPO_ROOT });
    expect(docsRes.errors, docsRes.errors.join("\n")).toEqual([]);
    expect(docsRes.ok).toBe(true);
  });

  it("permits read-only `gitleaks version` in assertAllowedCommand and refuses extra arguments", () => {
    expect(() => assertAllowedCommand("gitleaks", ["version"])).not.toThrow();
    expect(() => assertAllowedCommand("gitleaks", ["version", "--config", "/tmp/x"])).toThrow(
      ForbiddenReleaseActionError,
    );
  });

  it("fails closed with 0 `gitleaks detect` calls when gitleaks version mismatches or fails, and proceeds when v8.30.1 matches", () => {
    // Case A: wrong gitleaks version (8.20.0) -> exit 1, error names mismatch, 0 detect calls!
    const detectWrong: string[] = [];
    const resWrong = runReleaseCheck({
      repoDir: REPO_ROOT,
      codeSha: CODE_SHA,
      nowMs: () => Date.parse("2026-11-28T16:00:00.000Z"),
      runner: makeMockReleaseRunner({ status: 0, stdout: "v8.20.0\n" }, detectWrong),
    });
    expect(resWrong.exitCode).toBe(1);
    expect(detectWrong).toEqual([]);
    expect(resWrong.errors.some((e) => e.includes("gitleaks version mismatch") && e.includes("8.30.1"))).toBe(true);

    // Case B: gitleaks version exits non-zero -> exit 1, 0 detect calls!
    const detectFail: string[] = [];
    const resFail = runReleaseCheck({
      repoDir: REPO_ROOT,
      codeSha: CODE_SHA,
      nowMs: () => Date.parse("2026-11-28T16:00:00.000Z"),
      runner: makeMockReleaseRunner({ status: 127, stdout: "" }, detectFail),
    });
    expect(resFail.exitCode).toBe(1);
    expect(detectFail).toEqual([]);
    expect(resFail.errors.some((e) => e.includes("gitleaks version mismatch"))).toBe(true);

    // Case C: pinned 8.30.1 -> runs gitleaks detect and records `gitleaks (v8.30.1): ok`!
    const detectOk: string[] = [];
    const resOk = runReleaseCheck({
      repoDir: REPO_ROOT,
      codeSha: CODE_SHA,
      nowMs: () => Date.parse("2026-11-28T16:00:00.000Z"),
      runner: makeMockReleaseRunner({ status: 0, stdout: "8.30.1\n" }, detectOk),
    });
    expect(detectOk).toEqual(["detect --no-banner --log-opts=--all"]);
    expect(resOk.output).toContain("gitleaks (v8.30.1): ok");
    expect(resOk.errors.some((e) => e.includes("gitleaks"))).toBe(false);
  });
});
