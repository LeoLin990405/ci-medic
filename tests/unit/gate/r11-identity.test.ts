// R11-02: pin trusted runner main, use S^1 for a merge, ignore a revoked command.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { plantLiveDriver, plantRunnerVitest } from "./plant-driver.js";
import { serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();
const SCENARIO = "probe";

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function seed(repo: string, suites: string): void {
  git(repo, "init", "--quiet", "-b", "main");
  plantLiveDriver(repo);
  put(repo, "gate/tools/package.json", `${JSON.stringify({ name: "gate-tools", private: true })}\n`);
  put(repo, "gate/tools/package-lock.json", `${JSON.stringify({
    name: "gate-tools",
    lockfileVersion: 3,
    packages: {
      "": { name: "gate-tools" },
      "node_modules/leftpad": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/leftpad/-/leftpad-1.0.0.tgz",
        integrity: "sha512-abc",
      },
    },
  })}\n`);
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({
    name: "fixture",
    lockfileVersion: 3,
    packages: { "": { name: "fixture" } },
  })}\n`);
  put(repo, "tsconfig.json", "{}\n");
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "contracts/events/keep.txt", "keep\n");
  put(repo, "gate/required-suites.json", `${JSON.stringify(JSON.parse(suites))}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  put(repo, "tests/acceptance/keep.test.ts", "import { expect, it } from \"vitest\";\nit(\"keep\", () => expect(1).toBe(1));\n");
  put(repo, "tests/helpers/keep-helper.ts", "export const keep = 1;\n");
}

function stubExec(onRedGreen?: (dir: string, role: string) => void) {
  return (argv: string[]) => {
    const mount = argv.find((arg) => arg.endsWith(":/work:ro"));
    const dir = mount ? mount.slice(0, -":/work:ro".length) : "";
    if (onRedGreen && argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      if (dir.endsWith("/rg-b")) onRedGreen(dir, "b");
      if (dir.endsWith("/rg-r")) onRedGreen(dir, "r");
    }
    if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "image") return { status: 0, stdout: "sha256:local\n", stderr: "" };
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    return { status: 0, stdout: "", stderr: "" };
  };
}

function runFormal(repo: string, sha: string, runner: string, onRedGreen?: (dir: string, role: string) => void) {
  // A formal run loads Vitest from the runner's own pinned tree.
  plantRunnerVitest(runner);
  const err = { text: "" };
  const result = executeGate(repo, sha, ["--runner", runner], {
    exec: stubExec(onRedGreen),
    stdout: { write() { /* captured by the driver */ } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  }) as { code: number; stderr: string };
  return { ...result, err: err.text };
}

function receiptOf(repo: string, sha: string): string {
  const dir = join(repo, "reports/gate", sha);
  if (!existsSync(dir)) return "";
  const name = readdirSync(dir).find((file) => file.endsWith(".txt"));
  return name ? readFileSync(join(dir, name), "utf8") : "";
}

it("keeps the runner main base when the candidate main ref is fast-forwarded to S", () => {
  const origin = tmp("r11-ff-origin");
  seed(origin, "[\"unit\"]");
  const base = commitAll(origin, "base");
  const runner = join(tmp("r11-ff-runner"), "repo");
  const candidate = join(tmp("r11-ff-candidate"), "repo");
  git(origin, "clone", "--quiet", origin, runner);
  git(origin, "clone", "--quiet", origin, candidate);
  expect(git(runner, "rev-parse", "main")).toBe(base);
  git(candidate, "checkout", "--quiet", "-b", "feature");
  put(candidate, "gate/required-suites.json", `${JSON.stringify(["unit", "contract"])}\n`);
  const sha = commitAll(candidate, "surface");
  git(candidate, "branch", "-f", "main", "HEAD");
  expect(git(candidate, "rev-parse", "main")).toBe(sha);
  expect(git(runner, "rev-parse", "main")).toBe(base);
  const ran = runFormal(candidate, sha, runner);
  const text = `${ran.err}\n${receiptOf(candidate, sha)}`;
  const head = (text.split("\n").find((line) => line.startsWith("gate sha=")) ?? "").trim();
  expect(head).toContain(`base=${base} `);
  expect(head).not.toContain(`base=${sha} `);
  expect(text).toContain("GATE SURFACE CHANGED");
  expect(text).toContain("gate/required-suites.json");
}, 30_000);

it("uses the merge first parent as the formal red-green base and the receipt base", () => {
  const origin = tmp("r11-merge-origin");
  seed(origin, "[\"unit\"]");
  commitAll(origin, "base");
  git(origin, "checkout", "--quiet", "-b", "feature");
  put(origin, "README.md", "feature\n");
  const firstParent = commitAll(origin, "feature");
  git(origin, "checkout", "--quiet", "main");
  put(origin, "NOTES.md", "main moved\n");
  const mainSha = commitAll(origin, "main moves");
  git(origin, "checkout", "--quiet", "feature");
  git(origin, "merge", "--no-ff", "--quiet", "main", "-m", "merge main");
  const sha = git(origin, "rev-parse", "HEAD");
  expect(git(origin, "rev-parse", `${sha}^1`)).toBe(firstParent);
  expect(git(origin, "merge-base", sha, "main")).toBe(mainSha);
  expect(firstParent).not.toBe(mainSha);
  const runner = join(tmp("r11-merge-runner"), "repo");
  const candidate = join(tmp("r11-merge-candidate"), "repo");
  git(origin, "clone", "--quiet", "--branch", "main", origin, runner);
  git(origin, "clone", "--quiet", "--branch", "feature", origin, candidate);
  git(candidate, "branch", "main", "origin/main");
  expect(git(runner, "rev-parse", "main")).toBe(mainSha);
  expect(git(candidate, "rev-parse", "main")).toBe(mainSha);
  expect(git(candidate, "rev-parse", "HEAD")).toBe(sha);
  let redBase = "";
  const ran = runFormal(candidate, sha, runner, (dir, role) => {
    if (role === "b") redBase = git(dir, "rev-parse", "HEAD");
  });
  const text = `${ran.err}\n${receiptOf(candidate, sha)}`;
  const head = (text.split("\n").find((line) => line.startsWith("gate sha=")) ?? "").trim();
  expect(redBase).toBe(firstParent);
  expect(head).toContain(`base=${firstParent} `);
  expect(head).not.toContain(`base=${mainSha} `);
}, 30_000);

it("does not spawn a command that trusted main revoked after the merge-base", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: () => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const runner = tmp("r11-revoke-runner");
  git(runner, "init", "--quiet", "-b", "main");
  const row = { scenario: SCENARIO, argv: ["node", "revoked.js"], needs: [] as string[], timeout_s: 30 };
  put(runner, "gate/external.json", `${JSON.stringify({ scenarios: [row] })}\n`);
  put(runner, "README.md", "base\n");
  const fork = commitAll(runner, "command present");
  git(runner, "checkout", "--quiet", "-b", "feature");
  put(runner, "README.md", "feature\n");
  const sha = commitAll(runner, "feature");
  git(runner, "checkout", "--quiet", "main");
  put(runner, "gate/external.json", `${JSON.stringify({ scenarios: [] })}\n`);
  const mainSha = commitAll(runner, "command revoked");
  expect(git(runner, "merge-base", sha, "main")).toBe(fork);
  expect(mainSha).not.toBe(fork);
  const candidate = join(tmp("r11-revoke-candidate"), "repo");
  git(runner, "clone", "--quiet", runner, candidate);
  expect(git(candidate, "rev-parse", "origin/feature")).toBe(sha);
  expect(git(candidate, "cat-file", "-t", sha)).toBe("commit");
  let spawns = 0;
  const result = runExternal({
    formal: true,
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo: candidate,
    runner,
    surfaceApproved: false,
    candidateManifest: [row],
  }, {
    spawn() {
      spawns += 1;
      return { status: 0, stdout: "", scope_empty: true };
    },
  });
  expect(result.lines.join("\n"), result.lines.join("\n")).not.toContain("external lock refused");
  expect(spawns, result.lines.join("\n")).toBe(0);
  expect(result.ok).toBe(false);
});

it("refuses a revoked command when the approval only covers the merge-base surface", async () => {
  const { externalApproval } = await import("../../../gate/driver/index.mjs") as {
    externalApproval: (repo: string, sha: string, runner: string, token: string) => { locked: { mainSha: string; trustedBaseSha: string }; surfaceApproved: boolean };
  };
  const { surfaceDiff } = await import("../../../gate/driver/execute.mjs") as {
    surfaceDiff: (repo: string, sha: string, base: string, opts?: Record<string, unknown>) => { hash: string };
  };
  const runner = tmp("r11-revoke-surface-runner");
  git(runner, "init", "--quiet", "-b", "main");
  const row = { scenario: SCENARIO, argv: ["node", "revoked.js"], needs: [] as string[], timeout_s: 30 };
  put(runner, "gate/external.json", `${JSON.stringify({ scenarios: [row] })}\n`);
  put(runner, "README.md", "base\n");
  commitAll(runner, "command present");
  // S forks here, keeps the old manifest, and only changes an unrelated gate file.
  git(runner, "checkout", "--quiet", "-b", "feature");
  put(runner, "gate/unrelated-note.txt", "an unrelated gate-surface change\n");
  const sha = commitAll(runner, "feature: unrelated gate change");
  git(runner, "checkout", "--quiet", "main");
  put(runner, "gate/external.json", `${JSON.stringify({ scenarios: [] })}\n`);
  const mainSha = commitAll(runner, "command revoked");
  const candidate = join(tmp("r11-revoke-surface-candidate"), "repo");
  git(runner, "clone", "--quiet", runner, candidate);
  const mergeBase = git(candidate, "merge-base", sha, mainSha);
  // The approval auditors record for the unrelated change, against the fork.
  const forkApproval = surfaceDiff(candidate, sha, mergeBase).hash;
  const decided = externalApproval(candidate, sha, runner, forkApproval);
  expect(decided.locked.mainSha).toBe(mainSha);
  // The fork approval does not cover main's revocation, so the candidate's stale
  // manifest must not be admitted.
  expect(decided.surfaceApproved).toBe(false);
  // An approval computed against the locked main does cover the manifest delta.
  const mainApproval = surfaceDiff(candidate, sha, mainSha).hash;
  expect(externalApproval(candidate, sha, runner, mainApproval).surfaceApproved).toBe(true);
});
