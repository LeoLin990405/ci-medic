// R12-01: a formal runner that shares no ancestor with the candidate must not
// adopt the candidate's own main as the locked base.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { plantLiveDriver } from "./plant-driver.js";

const tmp = useTmpDirs();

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

function seed(repo: string, marker: string): void {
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
  put(repo, "marker.txt", `${marker}\n`);
}

function missingObject(repo: string, sha: string): boolean {
  const probed = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}^{commit}`], { encoding: "utf8" });
  return probed.status !== 0;
}

function stubExec(argv: string[]) {
  if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
  if (argv[0] === "gitleaks") {
    const reportAt = argv.indexOf("--report-path");
    if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
    return { status: 0, stdout: "", stderr: "" };
  }
  if (argv[0] === "docker" && argv[1] === "image") return { status: 0, stdout: "sha256:local\n", stderr: "" };
  if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
  return { status: 0, stdout: "", stderr: "" };
}

it("refuses a formal run when the runner and the candidate share no objects", () => {
  const runner = tmp("r12-disjoint-runner");
  const candidate = tmp("r12-disjoint-candidate");
  seed(runner, "runner-only");
  seed(candidate, "candidate-only");
  const runnerMain = commitAll(runner, "runner base");
  const sha = commitAll(candidate, "candidate tip");
  expect(git(runner, "rev-parse", "main")).toBe(runnerMain);
  expect(git(candidate, "rev-parse", "main")).toBe(sha);
  expect(missingObject(candidate, runnerMain)).toBe(true);
  expect(missingObject(runner, sha)).toBe(true);
  const err = { text: "" };
  const ran = executeGate(candidate, sha, ["--runner", runner], {
    exec: stubExec,
    stdout: { write() { /* formal lines stay in the driver buffer */ } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  }) as { code: number; stdout: string; stderr: string };
  const text = `${err.text}\n${ran.stderr}\n${ran.stdout}`;
  expect(ran.code, text).toBe(1);
  expect(text).toContain("base unresolved");
  expect(text).not.toContain("closed-surface");
  expect(text).not.toContain(`base=${sha}`);
}, 30_000);
