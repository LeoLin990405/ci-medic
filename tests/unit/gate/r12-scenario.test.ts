// R12-04: scenario identity must not keep a failing test's raw output on disk.
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function seed(repo: string): void {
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
  put(repo, "marker.txt", "scenario\n");
}

function stubExec(secret: string) {
  return (argv: string[]) => {
    const output = argv.find((arg) => arg.startsWith("--outputFile="));
    if (output) {
      const path = output.slice("--outputFile=".length);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({
        success: false,
        numFailedTests: 1,
        numPassedTests: 0,
        numPendingTests: 0,
        testResults: [{
          name: "tests/unit/leak.test.ts",
          assertionResults: [{
            ancestorTitles: ["leak"],
            title: "shows the value",
            fullName: "shows the value",
            status: "failed",
            failureMessages: [`value ${secret}`],
          }],
        }],
      }));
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

function scan(root: string, secret: string, hits: { scenario: number; secret: number }): void {
  if (!root) return;
  let listed: string[];
  try { listed = readdirSync(root); } catch { return; }
  for (const name of listed) {
    if (name === ".git") continue;
    const abs = join(root, name);
    let info;
    try { info = lstatSync(abs); } catch { continue; }
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      scan(abs, secret, hits);
      continue;
    }
    if (!info.isFile() || info.size > 2_000_000) continue;
    if (name === "scenario.json") hits.scenario += 1;
    const text = readFileSync(abs, "utf8");
    if (text.includes(secret)) hits.secret += 1;
  }
}

it("does not leave a failing test's output in a scenario file under the runner", () => {
  const origin = tmp("r12-scenario-origin");
  seed(origin);
  commitAll(origin, "base");
  const runner = tmp("r12-scenario-runner");
  const candidate = tmp("r12-scenario-candidate");
  git(origin, "clone", "--quiet", origin, runner);
  git(origin, "clone", "--quiet", origin, candidate);
  put(candidate, "tests/unit/leak.test.ts", "import { expect, it } from \"vitest\";\nit(\"shows the value\", () => expect(1).toBe(1));\n");
  const sha = commitAll(candidate, "candidate tip");
  const secret = ["opaque", "scenario", "out", "9876543210abcdef"].join("_");
  executeGate(candidate, sha, ["--runner", runner], {
    exec: stubExec(secret),
    stdout: { write() { /* formal lines stay in the driver buffer */ } },
    stderr: { write() { /* refusal text is not the disk scan */ } },
  });
  const hits = { scenario: 0, secret: 0 };
  scan(runner, secret, hits);
  scan(candidate, secret, hits);
  expect(hits.scenario).toBe(0);
  expect(hits.secret).toBe(0);
}, 30_000);
