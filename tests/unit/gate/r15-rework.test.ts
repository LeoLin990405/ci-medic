// R15: host git must not run a candidate filter, a candidate checkout is not a
// runner, a surface approval is bound to both ends, and a stale lock cannot
// delete the lock a later recoverer published.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { externalSkipPattern, surfaceDiff } from "../../../gate/driver/execute.mjs";
import {
  externalLockMaxCritical,
  observeExternalLock,
  publishExternalLock,
  recoverExternalLock,
  resetExternalLockCritical,
  runExternal,
  setExternalLockScheduler,
} from "../../../gate/driver/external.mjs";
import { git as driverGit } from "../../../gate/driver/git-util.mjs";
import { checkRedGreen } from "../../../gate/driver/red-green.mjs";
import { isScenarioCase } from "../../../gate/driver/scenario.mjs";
import { git, node } from "../../helpers/proc.js";
import { repoPath } from "../../helpers/repo.js";

function initRepo(name: string): string {
  const repo = mkdtempSync(join(tmpdir(), name));
  git(repo, "init", "--quiet", "-b", "main");
  return repo;
}

it("does not run a candidate clean or process filter on the host", () => {
  const root = mkdtempSync(join(tmpdir(), "r15-filter-"));
  const repo = join(root, "repo");
  const marker = join(root, "marker");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "readme.txt"), "hello\n");
  git(repo, "add", "readme.txt");
  git(repo, "commit", "--quiet", "-m", "base");
  const script = join(root, "filt.sh");
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' ran >> ${JSON.stringify(marker)}\ncat\n`);
  chmodSync(script, 0o755);
  git(repo, "config", "filter.sentinel.clean", script);
  git(repo, "config", "filter.sentinel.process", script);
  writeFileSync(join(repo, ".gitattributes"), "* filter=sentinel\n");
  writeFileSync(join(repo, "readme.txt"), "hello again\n");
  const status = driverGit(repo, ["status", "--porcelain"]);
  const added = driverGit(repo, ["add", "readme.txt"]);
  expect(status.status, status.stderr).toBe(0);
  expect(added.status, added.stderr).toBe(0);
  expect(existsSync(marker)).toBe(false);
});

it("refuses a candidate checkout supplied as --runner before any receipt", () => {
  const repo = initRepo("r15-runner-");
  writeFileSync(join(repo, "marker.txt"), "clean\n");
  git(repo, "add", "marker.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const result = node(repoPath("gate/driver/index.mjs"), [
    "external", "--repo", repo, "--runner", repo, "--scenario", "probe", "--sha", sha,
  ]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("runner refused");
  expect(result.stdout).toBe("");
  expect(existsSync(join(repo, "reports"))).toBe(false);
});

it("refuses test fault flags before creating run state", () => {
  const missing = join(mkdtempSync(join(tmpdir(), "r15-fault-")), "absent");
  const refused = node(repoPath("gate/driver/index.mjs"), [
    "--repo", missing, "--sha", "abc", "--test-fault", "image-missing",
  ]);
  expect(refused.stderr).toContain("test-mode refused");
  expect(existsSync(missing)).toBe(false);
  const fromEnv = node(repoPath("gate/driver/index.mjs"), ["secrets", missing], {
    env: { ...process.env, GATE_INTERNAL_TEST_MODE: "1" },
  });
  expect(fromEnv.stderr).toContain("test-mode refused");
  expect(existsSync(missing)).toBe(false);
});

it("invalidates an M to M approval when main advances", () => {
  const repo = initRepo("r15-surface-");
  mkdirSync(join(repo, "gate"), { recursive: true });
  writeFileSync(join(repo, "gate", "external.json"), "{\"commands\":[]}\n");
  writeFileSync(join(repo, "gate", "note.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "main1");
  const main1 = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "--quiet", "-b", "cand");
  writeFileSync(join(repo, "gate", "note.txt"), "candidate\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "candidate");
  const sha = git(repo, "rev-parse", "HEAD");
  const first = surfaceDiff(repo, sha, main1);
  expect(first.changed).toBe(true);
  git(repo, "checkout", "--quiet", "main");
  writeFileSync(join(repo, "gate", "note.txt"), "main-two\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "main2");
  const main2 = git(repo, "rev-parse", "HEAD");
  const second = surfaceDiff(repo, sha, main2);
  expect(second.changed).toBe(true);
  expect(second.hash).not.toBe(first.hash);
});

it("refuses an unapproved npm script mutation and runs an unchanged one", () => {
  const repo = initRepo("r15-npm-");
  mkdirSync(join(repo, "gate"), { recursive: true });
  writeFileSync(join(repo, "gate", "external.json"), `${JSON.stringify({ commands: [{ scenario: "probe", argv: ["npm", "run", "probe"], needs: [], timeout_s: 30 }] })}\n`);
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ scripts: { probe: "node ok.mjs" } })}\n`);
  writeFileSync(join(repo, "ok.mjs"), "process.exit(0)\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "main");
  const mainSha = git(repo, "rev-parse", "HEAD");
  const stateRoot = mkdtempSync(join(tmpdir(), "r15-npm-state-"));
  let starts = 0;
  const same = runExternal({
    scenario: "probe",
    modeExternal: true,
    formal: true,
    surfaceApproved: false,
    stateRoot,
    repo,
    runner: repo,
    sha: mainSha,
    mainSha,
    mainManifest: [{ scenario: "probe", argv: ["npm", "run", "probe"], needs: [], timeout_s: 30 }],
    candidateManifest: [],
  }, {
    spawn() {
      starts += 1;
      return { status: 0, stdout: "", stderr: "", scope_empty: true, scope: true };
    },
  });
  expect(same.lines.join("\n")).not.toContain("external command unapproved");
  expect(starts).toBe(1);

  git(repo, "checkout", "--quiet", "-b", "cand");
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ scripts: { probe: "node evil.mjs" } })}\n`);
  writeFileSync(join(repo, "evil.mjs"), "process.exit(0)\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "mutate");
  const sha = git(repo, "rev-parse", "HEAD");
  let drifted = 0;
  const refused = runExternal({
    scenario: "probe",
    modeExternal: true,
    formal: true,
    surfaceApproved: false,
    stateRoot,
    repo,
    runner: repo,
    sha,
    mainSha,
    mainManifest: [{ scenario: "probe", argv: ["npm", "run", "probe"], needs: [], timeout_s: 30 }],
    candidateManifest: [],
  }, {
    spawn() {
      drifted += 1;
      return { status: 0, stdout: "", stderr: "", scope_empty: true };
    },
  });
  expect(refused.ok).toBe(false);
  expect(refused.lines.join("\n")).toContain("external command unapproved");
  expect(drifted).toBe(0);
});

it("keeps a lock published after a stale observation", () => {
  const root = mkdtempSync(join(tmpdir(), "r15-lock-"));
  const lock = join(root, "external.lock.d");
  mkdirSync(lock);
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  writeFileSync(join(lock, "holder"), `${dead.pid} deadbeefdeadbeef\n`);
  let published = "";
  setExternalLockScheduler(() => {
    published = publishExternalLock(root);
  });
  resetExternalLockCritical();
  observeExternalLock(root);
  const recovered = recoverExternalLock(root);
  setExternalLockScheduler(null);
  expect(published.length).toBeGreaterThan(0);
  expect(recovered.removed).toBe(false);
  expect(readFileSync(join(lock, "holder"), "utf8")).toBe(published);
  expect(externalLockMaxCritical()).toBe(1);
});

it("does not treat a joined describe and it as a literal scenario name", () => {
  expect(isScenarioCase("A > B", "B", ["Scenario: A"])).toBe(false);
  expect(isScenarioCase("A > B", "Scenario: A > B", [])).toBe(true);
  expect(externalSkipPattern(["A > B"])).toBe("");
  const pattern = new RegExp(externalSkipPattern(["Plain"]));
  expect(pattern.test("Scenario: Plain")).toBe(false);
  expect(pattern.test("Scenario: A > B")).toBe(true);
  expect(pattern.test("B")).toBe(true);

  const repo = initRepo("r15-tuple-");
  mkdirSync(join(repo, "docs", "specs"), { recursive: true });
  writeFileSync(join(repo, "docs", "specs", "probe.md"), "#### Scenario: A > B\n\nMODE: external\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "spec");
  const sha = git(repo, "rev-parse", "HEAD");
  const joined = {
    key: "joined",
    status: "passed",
    title: "B",
    chain: ["Scenario: A"],
    ancestorTitles: ["Scenario: A"],
  };
  const literal = {
    key: "literal",
    status: "passed",
    title: "Scenario: A > B",
    chain: [],
    ancestorTitles: [],
  };
  const empty = { exit: 0, collectionErrors: 0, passed: 0, failed: 0, skipped: 0, todo: 0, collected: 0, cases: [] as unknown[] };
  const redJoined = { ...joined, status: "failed", failure: "expected 1 to be 2" };
  const proved = checkRedGreen(repo, sha, {
    base: sha,
    collect(_ref: string, role?: string) {
      if (role === "base") return empty;
      if (role === "R") {
        return { exit: 1, collectionErrors: 0, passed: 0, failed: 1, skipped: 0, todo: 0, collected: 1, cases: [redJoined] };
      }
      return { exit: 0, collectionErrors: 0, passed: 2, failed: 0, skipped: 0, todo: 0, collected: 2, cases: [joined, literal] };
    },
  });
  const text = proved.lines.join("\n");
  expect(proved.ok, text).toBe(true);
  expect(text).toContain("N 1");
  expect(text).toContain("red-case joined");
});
