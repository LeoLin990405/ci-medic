// R10-06: history and the full worktree are scanned, gitleaks output is metadata,
// and tool installation does not widen the caller's temp directory.
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { checkSecrets } from "../../../gate/driver/secrets.mjs";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { plantLiveDriver } from "./plant-driver.js";

const tmp = useTmpDirs();
const trash: string[] = [];
afterEach(() => {
  for (const root of trash.splice(0)) {
    try { chmodSync(root, 0o755); } catch { /* already gone */ }
    rmSync(root, { recursive: true, force: true });
  }
});

const ANTHROPIC = ["sk", "ant", "Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8"].join("-");

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

it("reports an untracked secret under tests", () => {
  const repo = tmp("r10-sec-untracked");
  git(repo, "init", "--quiet", "-b", "main");
  put(repo, "README.md", "clean\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "clean");
  put(repo, "tests/hidden.env", `${ANTHROPIC}\n`);
  const found = checkSecrets(repo);
  const text = found.lines.join("\n");
  expect(found.ok, text).toBe(false);
  expect(text).toContain("api-secret-key tests/hidden.env:1");
  expect(text).not.toContain(ANTHROPIC);
});

it("publishes gitleaks metadata only and keeps a private temp parent private", () => {
  const parent = mkdtempSync(join(tmpdir(), "c1-r10-tmp-"));
  trash.push(parent);
  chmodSync(parent, 0o700);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = parent;
  const repo = join(parent, "repo");
  const runner = join(parent, "runner");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture" } } })}\n`);
  put(repo, "tsconfig.json", "{}\n");
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "contracts/events/keep.txt", "keep\n");
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "fixture");
  const sha = git(repo, "rev-parse", "HEAD");
  git(dirname(repo), "clone", "--quiet", repo, runner);
  plantLiveDriver(runner);
  const lock = {
    name: "gate-tools",
    lockfileVersion: 3,
    packages: {
      "": { name: "gate-tools" },
      "node_modules/leftpad": { version: "1.0.0", resolved: "https://registry.npmjs.org/leftpad/-/leftpad-1.0.0.tgz", integrity: "sha512-abc" },
    },
  };
  put(runner, "gate/tools/package.json", `${JSON.stringify({ name: "gate-tools", private: true })}\n`);
  put(runner, "gate/tools/package-lock.json", `${JSON.stringify(lock)}\n`);
  git(runner, "add", "-A");
  git(runner, "commit", "--quiet", "-m", "runner");
  const calls: string[][] = [];
  let mode = 0;
  try {
    executeGate(repo, sha, ["--runner", runner], {
      exec(argv: string[]) {
        calls.push([...argv]);
        if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
        if (argv[0] === "gitleaks" && argv.includes("--log-opts=--all")) {
          const reportAt = argv.indexOf("--report-path");
          if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
          return { status: 0, stdout: "gitleaks-detect-raw\n", stderr: "gitleaks-stderr-raw\n" };
        }
        if (argv[0] === "gitleaks") {
          const reportAt = argv.indexOf("--report-path");
          if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
          return { status: 0, stdout: "", stderr: "" };
        }
        if (argv[0] === "docker" && argv[1] === "image") return { status: 0, stdout: "sha256:local\n", stderr: "" };
        if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
        return { status: 0, stdout: "", stderr: "" };
      },
      stdout: { write() { /* captured by the driver */ } },
      stderr: { write() { /* captured by the driver */ } },
    });
    mode = statSync(parent).mode & 0o777;
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
  expect(calls.some((argv) => argv[0] === "docker" && argv.includes("ci"))).toBe(true);
  const dir = join(repo, "reports", "gate", sha);
  const name = readdirSync(dir).find((file) => file.endsWith(".txt")) ?? "";
  const text = readFileSync(join(dir, name), "utf8");
  expect(text).toContain("secrets pass");
  expect(text).not.toContain("scanner unverified");
  expect(text).not.toContain("gitleaks-detect-raw");
  expect(text).not.toContain("gitleaks-stderr-raw");
  expect(mode).toBe(0o700);
}, 30_000);
