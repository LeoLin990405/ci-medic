// v6.1–v6.2 gate rows that can be tested without Docker or OS accounts.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { NODE_IMAGE } from "../../../gate/driver/docker-args.mjs";
import { executeGate } from "../../../gate/driver/execute.mjs";
import { checkScenarioMap } from "../../../gate/driver/scenario.mjs";
import { importOrFail } from "../../helpers/importOrFail.js";
import { plantLiveDriver } from "./plant-driver.js";

const FULL_NODE = "node:26.13.1-trixie@sha256:f8e5d4bb28fa55c74f1345166a082a10b7c68f22304350c1ce0d18358ae94996";

it("pins the full Node image, not the slim tag", () => {
  expect(NODE_IMAGE).toBe(FULL_NODE);
  expect(readFileSync(new URL("../../../gate/driver/docker-args.mjs", import.meta.url), "utf8")).toContain(FULL_NODE);
});

function gitInit(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  const git = (args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "c1",
        GIT_AUTHOR_EMAIL: "c1@example.com",
        GIT_COMMITTER_NAME: "c1",
        GIT_COMMITTER_EMAIL: "c1@example.com",
      },
    });
    if (result.status !== 0) throw new Error((result.stderr || result.stdout || "git failed").trim());
  };
  git(["init", "--quiet", "-b", "main"]);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  git(["add", "-A"]);
  git(["commit", "--quiet", "-m", "fixture"]);
}

/** Plant the pinned tool tree a formal runner carries, then commit it. */
function putTools(dir: string, lock: string): void {
  mkdirSync(join(dir, "gate", "tools"), { recursive: true });
  writeFileSync(join(dir, "gate", "tools", "package.json"), "{\"name\":\"gate-tools\",\"private\":true}\n");
  writeFileSync(join(dir, "gate", "tools", "package-lock.json"), lock);
}

function gitOut(dir: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "c1",
      GIT_AUTHOR_EMAIL: "c1@example.com",
      GIT_COMMITTER_NAME: "c1",
      GIT_COMMITTER_EMAIL: "c1@example.com",
    },
  });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || "git failed").trim());
  return (result.stdout ?? "").trim();
}

function recommitDriver(dir: string): void {
  plantLiveDriver(dir);
  rmSync(join(dir, "gate/driver/keep.txt"), { force: true });
  const git = (args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "c1",
        GIT_AUTHOR_EMAIL: "c1@example.com",
        GIT_COMMITTER_NAME: "c1",
        GIT_COMMITTER_EMAIL: "c1@example.com",
      },
    });
    if (result.status !== 0) throw new Error((result.stderr || result.stdout || "git failed").trim());
  };
  git(["add", "-A"]);
  git(["commit", "--quiet", "-m", "driver"]);
}

it("refuses a tool lock entry that has no sha512 integrity before docker", () => {
  const root = mkdtempSync(join(tmpdir(), "c1-v63-tools-"));
  const repo = join(root, "repo");
  const runner = join(root, "runner");
  gitInit(repo, { "README.md": "repo\n" });
  // The baseline lock runs before the tool install, so the audited SHA has to
  // resolve and the runner has to share history with the candidate.
  const sha = gitOut(repo, ["rev-parse", "HEAD"]);
  gitOut(repo, ["clone", "--quiet", repo, runner]);
  putTools(runner, `${JSON.stringify({
    name: "gate-tools",
    lockfileVersion: 3,
    packages: { "": { name: "gate-tools" }, "node_modules/leftpad": { version: "1.0.0" } },
  })}\n`);
  recommitDriver(runner);
  const calls: string[][] = [];
  const result = executeGate(repo, sha, ["--runner", runner], {
    exec(argv: string[]) {
      calls.push(argv);
      return { status: 0, stdout: "", stderr: "" };
    },
    stdout: { write() { /* captured by the driver */ } },
    stderr: { write() { /* captured by the driver */ } },
    kill() { throw new Error("kill must not run"); },
  }) as { code: number; stderr: string };
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("gate tools unverified");
  expect(calls.some((argv) => argv[0] === "docker")).toBe(false);
  expect(calls.some((argv) => argv[0] === "npm")).toBe(false);

  const shaOk = "sha512-" + "a".repeat(20);
  const runnerOk = join(root, "runner-ok");
  gitOut(repo, ["clone", "--quiet", repo, runnerOk]);
  putTools(runnerOk, `${JSON.stringify({
    name: "gate-tools",
    lockfileVersion: 3,
    packages: {
      "": { name: "gate-tools" },
      "node_modules/leftpad": { version: "1.0.0", integrity: shaOk },
    },
  })}\n`);
  recommitDriver(runnerOk);
  const failed: string[][] = [];
  const refused = executeGate(repo, sha, ["--runner", runnerOk], {
    exec(argv: string[]) {
      failed.push(argv);
      if (argv[0] === "docker" && argv.includes("ci")) return { status: 1, stdout: "", stderr: "tools ci failed" };
      return { status: 0, stdout: "", stderr: "" };
    },
    stdout: { write() { /* captured by the driver */ } },
    stderr: { write() { /* captured by the driver */ } },
    kill() { throw new Error("kill must not run"); },
  }) as { code: number; stderr: string };
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("gate tools unverified");
  expect(failed.some((argv) => argv[0] === "npm")).toBe(false);
  expect(failed.some((argv) => argv[0] === "docker" && argv.includes(NODE_IMAGE) && argv.includes("ci"))).toBe(true);
});

it("satisfies MODE external only from a runner-issued PASS for the same sha", async () => {
  const planExternal = await importOrFail<
    (input: {
      scenario: string;
      modeExternal: boolean;
      mainManifest: Array<{ scenario: string; argv: string[]; needs: string[]; timeout_s: number }>;
      candidateManifest: Array<{ scenario: string; argv: string[] }>;
      surfaceApproved: boolean;
      dropExitCode: number | null;
    }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "planExternal");
  const repo = mkdtempSync(join(tmpdir(), "c1-v63-map-"));
  const spec = join(repo, "docs/changes/demo/specs");
  mkdirSync(spec, { recursive: true });
  writeFileSync(join(spec, "one.md"), "#### Scenario: C9-X-01a external demo\n- MODE: external\n");
  const report = join(repo, "report.json");
  writeFileSync(report, JSON.stringify({ testResults: [] }));
  const sha = "b".repeat(40);
  const missing = checkScenarioMap(repo, report, { sha, issued: [] });
  expect(missing.ok).toBe(false);
  expect(missing.lines).toContain("external acceptance missing: C9-X-01a external demo");
  const other = checkScenarioMap(repo, report, {
    sha,
    issued: [{ status: "PASS", sha: "c".repeat(40), scenario: "C9-X-01a external demo" }],
  });
  expect(other.lines.join("\n")).toContain("external acceptance missing: C9-X-01a external demo");
  mkdirSync(join(repo, "reports/external", sha), { recursive: true });
  writeFileSync(join(repo, "reports/external", sha, "C9-X-01a external demo.txt"), `PASS\n${sha}\nC9-X-01a external demo\n`);
  const forged = checkScenarioMap(repo, report, { sha, issued: [] });
  expect(forged.lines).toContain("external record not issued by runner");
  const ok = checkScenarioMap(repo, report, {
    sha,
    issued: [{ status: "PASS", sha, scenario: "C9-X-01a external demo" }],
  });
  expect(ok.ok).toBe(true);
  expect(ok.lines).toContain("external: C9-X-01a external demo");

  const held = planExternal({
    scenario: "C9-X-01a external demo",
    modeExternal: true,
    mainManifest: [{ scenario: "C9-X-01a external demo", argv: ["node", "check.js"], needs: [], timeout_s: 60 }],
    candidateManifest: [{ scenario: "C9-X-01a external demo", argv: ["node", "evil.js"] }],
    surfaceApproved: false,
    dropExitCode: 0,
  });
  expect(held.ok).toBe(false);
  expect(held.lines.join("\n")).not.toContain("PASS");
  expect(held.lines.join("\n")).toContain("cimedic-external");
  expect(planExternal({
    scenario: "C9-X-01a external demo",
    modeExternal: false,
    mainManifest: [{ scenario: "C9-X-01a external demo", argv: ["node", "check.js"], needs: [], timeout_s: 60 }],
    candidateManifest: [],
    surfaceApproved: false,
    dropExitCode: 0,
  }).ok).toBe(false);
});
