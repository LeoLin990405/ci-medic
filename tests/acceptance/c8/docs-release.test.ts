import { existsSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT, repoPath, useTmpDirs } from "../../helpers/repo.js";
import { git, run } from "../../helpers/proc.js";
import { hostEnv, npmScript, npmScriptIn, requireCli, requireRepoFile, requireScript } from "../../helpers/c8/entry.js";
import { copyCandidateRepo } from "../../helpers/c8/external.js";
import { runReleaseCheck } from "../../../src/control/adapters/cli/release-check.js";

const tmp = useTmpDirs();
const home = () => join(tmp("home"), "home");
const text = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`;

function docsCheck(row: string) {
  return npmScript("docs:check", [], hostEnv(tmp(`docs-${row}`), { NODE_ENV: "test", CIMEDIC_TEST_DOCS_CASE: row }), home(), 45_000);
}

const readmeRows: Record<string, RegExp> = {
  sections: /Quickstart[\s\S]*Docker Compose[\s\S]*License/,
  onboarding: /onboarding|npm run setup|demo --scenario off-by-one/,
  flags: /sandbox\.container|worker\.real|requires c6b/,
  keys: /ANTHROPIC_API_KEY|anthropic|token/i,
  statements: /In mock mode the Super-agent still reasons with a real model|worktree sandbox runs only the repository's own trusted fixtures/,
  deferred: /c2b|c3b|c6b|c8b|M3/,
  links: /links|ok/i,
};

for (const [row, pattern] of Object.entries(readmeRows)) {
  it(`Scenario: C8-DOC-01a README content checks [${row}]`, () => {
    const result = docsCheck(row);
    expect(result.code, text(result)).toBe(0);
    expect(text(result)).toMatch(pattern);
  }, 60_000);
}

it("Scenario: C8-DOC-02a env example equals the configuration table and holds no secret", () => {
  const result = docsCheck("env");
  expect(result.code, text(result)).toBe(0);
  expect(text(result)).toMatch(/\.env\.example|redact|CIMEDIC_TEST/);
  expect(text(result)).not.toMatch(/sk-ant-[A-Za-z0-9]/);
}, 60_000);

it("Scenario: C8-DOC-03a AGENT.md tables match the repository", () => {
  const result = docsCheck("agent");
  expect(result.code, text(result)).toBe(0);
  expect(text(result)).toMatch(/dependencies|runtime tools|CIMEDIC_LLM_PROVIDER|classify/);
}, 60_000);

it("Scenario: C8-DOC-04a safety documents contain the required statements", () => {
  const result = docsCheck("safety");
  expect(result.code, text(result)).toBe(0);
  for (const token of ["STRIDE", "OWASP", "sandbox_unavailable", "hash chain", "read-only snapshot", "preparation container"]) expect(text(result)).toContain(token);
}, 60_000);


function onboardingRepo(row: string): string {
  requireScript("onboarding:check");
  requireCli();
  return cloneForCommand(join(tmp(`onboarding-${row}`), "repo"));
}

for (const row of ["basic", "state-carry"] as const) {
  it(`Scenario: C8-ONB-01a offline onboarding passes and leaves nothing behind [${row}]`, () => {
    const repo = onboardingRepo(row);
    if (row === "state-carry") {
      const path = join(repo, "README.md");
      writeFileSync(path, readFileSync(path, "utf8").replace("```bash onboarding", "```bash onboarding\nnpm ci && npm run setup\n```\n\n```bash onboarding"));
    }
    const result = npmScriptIn(repo, "onboarding:check", ["--offline"], hostEnv(tmp(`onboarding-env-${row}`)), home(), 1_800_000);
    expect(result.code, text(result)).toBe(0);
    expect(result.stdout).toMatch(/ONBOARDING PASS \d+s/);
    expect(result.stdout).toMatch(/finished\(fixed\)|goal\.finished[^\n]*fixed/);
    expect(text(result)).toMatch(/cleanup|no containers|no volumes|temporary directories removed/i);
  }, 1_830_000);
}

const onboardingFailures: Record<string, { code: number; pattern: RegExp; env?: Record<string, string> }> = {
  timeout: { code: 1, pattern: /ONBOARDING FAIL timeout/, env: { NODE_ENV: "test", CIMEDIC_TEST_ONBOARDING_LIMIT_S: "5" } },
  "abs-path": { code: 1, pattern: /path outside clone/ },
  home: { code: 1, pattern: /path outside clone/ },
  sigint: { code: 130, pattern: /SIGINT|interrupted|cleanup/i, env: { NODE_ENV: "test", CIMEDIC_TEST_ONBOARDING_SIGINT: "host-ready" } },
  "no-demo": { code: 1, pattern: /onboarding must end with demo/ },
};

for (const [row, expected] of Object.entries(onboardingFailures)) {
  it(`Scenario: C8-ONB-01b onboarding failures clean up [${row}]`, () => {
    const repo = onboardingRepo(row);
    const readme = join(repo, "README.md");
    const rejectedPathCommand = row === "abs-path" ? "cd /Users/someone/project" : row === "home" ? "cat ~/.npmrc" : undefined;
    if (rejectedPathCommand !== undefined) {
      const fence = "```bash onboarding\n";
      writeFileSync(readme, readFileSync(readme, "utf8").replace(fence, `${fence}${rejectedPathCommand}\n`));
    }
    if (row === "no-demo") writeFileSync(readme, readFileSync(readme, "utf8").replace(/npm run cli -- demo --scenario off-by-one/g, "npm run cli -- goal list"));
    const tempRoot = tmp(`onboarding-fail-${row}`);
    const env = hostEnv(tempRoot, rejectedPathCommand === undefined ? expected.env : { ...expected.env, TMPDIR: tempRoot });
    const result = npmScriptIn(repo, "onboarding:check", ["--offline"], env, home(), row === "sigint" ? 120_000 : 60_000);
    expect(result.code, text(result)).toBe(expected.code);
    expect(text(result)).toMatch(expected.pattern);
    if (rejectedPathCommand === undefined) expect(text(result)).toMatch(/cleanup|no containers|no volumes|temporary directories removed/i);
    else expect(readdirSync(tempRoot).filter((name) => name.startsWith("cimedic-onb-"))).toEqual([]);
  }, 150_000);
}

it("Scenario: C8-VID-02a recording matches its transcript and the code SHA", () => {
  const recordingPath = requireRepoFile("docs/demo/RECORDING.md");
  const recording = readFileSync(recordingPath, "utf8");
  const video = recording.match(/video(?: path)?:\s*`?([^`\s]+)`?/i)?.[1];
  const transcript = recording.match(/transcript(?: path)?:\s*`?([^`\s]+)`?/i)?.[1];
  const codeSha = recording.match(/(?:system|code) sha:\s*`?([0-9a-f]{40})`?/i)?.[1];
  expect(video).toBeDefined();
  expect(transcript).toBeDefined();
  expect(codeSha).toBeDefined();
  const probe = run("ffprobe", ["-v", "error", "-show_entries", "format=duration:format_tags=creation_time", "-of", "json", repoPath(video as string)], { timeoutMs: 30_000 });
  expect(probe.code, text(probe)).toBe(0);
  const metadata = JSON.parse(probe.stdout);
  expect(Number(metadata.format.duration)).toBeLessThanOrEqual(180);
  const transcriptText = readFileSync(repoPath(transcript as string), "utf8");
  expect(transcriptText.split("\n")[0]).toBe(`system sha: ${codeSha}`);
  expect(transcriptText).toContain("goal.finished outcome=fixed");
  expect(transcriptText).toContain("tests intact: yes");
  expect(recording).toMatch(/no key was pressed/i);
  expect(recording).toMatch(/sha256/i);
  expect(recording).toMatch(/terminal|duration|start time|model|flags|exact command/i);
}, 120_000);

function releaseRepo(row: string): string {
  requireScript("release:check");
  requireCli();
  return cloneForCommand(join(tmp(`release-${row}`), "repo"));
}

function cloneForCommand(repo: string): string {
  copyCandidateRepo(repo);
  git(repo, "init", "--quiet");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "synthetic code sha");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo, "node_modules"), "dir");
  return repo;
}

function release(repo: string, row: string, codeSha = git(repo, "rev-parse", "HEAD")) {
  const now = "2026-11-30T09:00:00-06:00";
  return npmScriptIn(repo, "release:check", ["--code-sha", codeSha], hostEnv(tmp(`release-env-${row}-${now}`), { NODE_ENV: "test", CIMEDIC_TEST_RELEASE_NOW: now, CIMEDIC_TEST_RELEASE_CASE: row }), home(), 120_000);
}

it("Scenario: C8-REL-01a release check outcomes [ok]", () => {
  const result = release(releaseRepo("ok"), "ok");
  expect(result.code, text(result)).toBe(0);
  expect(text(result)).toContain("M3: not delivered (depends on c6b)");
  expect(text(result)).toMatch(/ok/);
}, 150_000);

it("Scenario: C8-REL-01a release check outcomes [deadline]", () => {
  const repo = releaseRepo("deadline");
  const codeSha = git(repo, "rev-parse", "HEAD");
  for (const now of ["2026-11-30T12:00:00-06:00", "2026-11-30T12:00:01-06:00"]) {
    const result = runReleaseCheck({ repoDir: repo, codeSha, nowMs: () => Date.parse(now) });
    expect(result.exitCode, result.output).toBe(1);
    expect(result.errors).toContain("deadline passed: do not push");
  }
}, 240_000);

it("Scenario: C8-REL-01a release check outcomes [trap]", () => {
  const result = release(releaseRepo("trap"), "trap");
  expect(result.code, text(result)).toBe(1);
  expect(text(result)).toContain("M9 incomplete");
}, 150_000);

it("Scenario: C8-REL-01a release check outcomes [env-history]", () => {
  const repo = releaseRepo("env-history");
  writeFileSync(join(repo, ".env"), "ANTHROPIC_API_KEY=\n");
  git(repo, "add", ".env", "-f");
  git(repo, "commit", "-m", "synthetic empty env history");
  git(repo, "rm", ".env");
  git(repo, "commit", "-m", "remove synthetic env");
  const result = release(repo, "env-history");
  expect(result.code, text(result)).toBe(1);
  expect(text(result)).toContain(".env present in git history");
}, 150_000);

it("Scenario: C8-REL-01a release check outcomes [evidence-diff]", () => {
  const repo = releaseRepo("evidence-diff");
  const codeSha = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "src", "main.ts"), "export {};\n");
  git(repo, "add", "src/main.ts");
  git(repo, "commit", "-m", "synthetic non-evidence change");
  const result = release(repo, "evidence-diff", codeSha);
  expect(result.code, text(result)).toBe(1);
  expect(text(result)).toContain("non-evidence change after code sha: src/main.ts");
}, 150_000);

it("Scenario: C8-REL-01a release check outcomes [gate-evidence]", () => {
  const repo = releaseRepo("gate-evidence");
  for (const row of ["gate-receipt", "scenario-coverage"]) {
    const result = release(repo, row);
    expect(result.code, text(result)).toBe(1);
    expect(text(result)).toContain(row === "gate-receipt" ? "no passing gate receipt for" : "no scenario coverage evidence for");
  }
}, 240_000);

it("Scenario: C8-REL-01a release check outcomes [m3]", () => {
  const repo = releaseRepo("m3");
  for (const row of ["m3-stopped", "m3-no-rerun"]) {
    const result = release(repo, row);
    expect(result.code, text(result)).toBe(1);
    expect(text(result)).toContain("no M3 trace for PRD-S1");
  }
}, 240_000);

it("Scenario: C8-REL-01a release check outcomes [no-write]", () => {
  const repo = releaseRepo("no-write");
  for (const row of ["forbidden-push", "forbidden-tcp"]) {
    const result = release(repo, row);
    expect(result.code, text(result)).toBe(1);
    expect(text(result)).toContain("release:check attempted a forbidden action:");
  }
  const before = git(repo, "write-tree");
  const result = release(repo, "read-only");
  expect(result.code, text(result)).toBe(0);
  expect(git(repo, "write-tree")).toBe(before);
}, 300_000);

it("Scenario: C8-REL-02a form draft complete and no publishing paths exist", () => {
  const result = docsCheck("submission");
  expect(result.code, text(result)).toBe(0);
  expect(text(result)).toMatch(/FORM-DRAFT|fields\.json/);
  expect(text(result)).not.toMatch(/git push|gh repo edit|gh repo create|--visibility/);
}, 60_000);
