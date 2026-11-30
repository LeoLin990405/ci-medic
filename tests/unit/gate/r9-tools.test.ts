// R9-07: glossary refuses a symlinked ancestor, a formal runner must carry the
// executing driver tree, and standalone credentials are rejected without echoing them.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { checkGlossary } from "../../../gate/driver/glossary.mjs";
import { checkSecrets } from "../../../gate/driver/secrets.mjs";
import { treeHashOf } from "../../../gate/driver/tree-hash.mjs";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { liveDriverDir, plantLiveDriver } from "./plant-driver.js";

const tmp = useTmpDirs();
const trash: string[] = [];
afterEach(() => {
  for (const root of trash.splice(0)) rmSync(root, { recursive: true, force: true });
});

const GLOSSARY = "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n";
const ENUMS = `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`;
const ANTHROPIC = ["sk", "ant", "Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8"].join("-");
const HUB = `ghp_${"a1".repeat(18)}`;
const pemLine = (kind: string, label: string) => `-----${kind} ${label}-----`;
const PEM = `${pemLine("BEGIN", "RSA PRIVATE KEY")}\nMIIEowIBAAKCAQEAexample\n${pemLine("END", "RSA PRIVATE KEY")}\n`;
const AWS_KEY = `AKIA${"ABCDEFGH123456IJ"}`;
const SLACK = ["xoxb", "1234567890abcdef"].join("-");
const PROD_URL = ["https://deployer:supersecretvalue", "db.prod.corp/app"].join("@");
const RULE_ID = /\b[a-z0-9]+(?:-[a-z0-9]+)*-(?:key|token|secret)\b/i;

function writeValidGlossary(root: string, text = GLOSSARY): void {
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "contracts/events"), { recursive: true });
  writeFileSync(join(root, "docs/GLOSSARY.md"), text);
  writeFileSync(join(root, "contracts/enums.schema.json"), ENUMS);
  writeFileSync(join(root, "contracts/events/keep.txt"), "keep\n");
}

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "c1-r9-tools-"));
  trash.push(root);
  return root;
}

function gitRepo(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=c1", "-c", "user.email=c1@example.com", ...args], {
    cwd,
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

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function commitRepo(repo: string, files: Record<string, string>): string {
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet", "-b", "main");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    writeFileSync(join(repo, rel), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "fixture");
  return git(repo, "rev-parse", "HEAD");
}

it("accepts a glossary whose ancestors are real directories", () => {
  const root = tmp("r9-glos-real");
  writeValidGlossary(root);
  expect(checkGlossary(root).ok).toBe(true);
});

it("rejects a glossary reached through a symlinked docs directory", () => {
  const real = tmp("r9-glos-docs-real");
  writeValidGlossary(real, `${GLOSSARY}\nSENTINEL_EVENT_NAME\n`);
  const linked = tmp("r9-glos-docs-link");
  writeValidGlossary(linked);
  rmSync(join(linked, "docs"), { recursive: true });
  symlinkSync(join(real, "docs"), join(linked, "docs"));
  const result = checkGlossary(linked);
  expect(result.ok).toBe(false);
  expect(result.lines.join("\n")).not.toContain("SENTINEL_EVENT_NAME");
});

it("rejects enums reached through a symlinked contracts directory", () => {
  const real = tmp("r9-glos-con-real");
  writeValidGlossary(real);
  const linked = tmp("r9-glos-con-link");
  writeValidGlossary(linked);
  rmSync(join(linked, "contracts"), { recursive: true });
  symlinkSync(join(real, "contracts"), join(linked, "contracts"));
  expect(checkGlossary(linked).ok).toBe(false);
});

it("reports a standalone private key from history without echoing it", () => {
  const repo = tmp("r9-sec-pem");
  const sha = commitRepo(repo, { "leak.pem": PEM });
  rmSync(join(repo, "leak.pem"));
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "remove");
  const result = checkSecrets(repo);
  expect(result.ok).toBe(false);
  const text = result.lines.join("\n");
  expect(text).toContain(`private-key leak.pem:1 commit ${sha}`);
  expect(text).not.toContain("PRIVATE KEY");
  expect(text).not.toContain("MIIEow");
  expect(text).toMatch(RULE_ID);
});

it("reports standalone tokens and a non-local url credential", () => {
  const repo = tmp("r9-sec-tokens");
  commitRepo(repo, {
    "api.txt": `${ANTHROPIC}\n`,
    "hub.txt": `${HUB}\n`,
    "aws.txt": `${AWS_KEY}\n`,
    "slack.txt": `${SLACK}\n`,
    "gcp.txt": `AIza${"a".repeat(35)}\n`,
    "bearer.txt": `Bearer ${"b".repeat(24)}\n`,
    "url.txt": `${PROD_URL}\n`,
  });
  const result = checkSecrets(repo);
  expect(result.ok).toBe(false);
  const text = result.lines.join("\n");
  for (const id of ["api-secret-key", "github-pat-token", "aws-access-key", "slack-access-token", "gcp-api-key", "bearer-auth-token", "url-credential-secret"]) {
    expect(text, id).toContain(id);
    expect(id).toMatch(RULE_ID);
  }
  expect(text).not.toContain(ANTHROPIC);
  expect(text).not.toContain(HUB);
  expect(text).not.toContain("supersecretvalue");
  expect(text).not.toContain(AWS_KEY);
});

it("keeps placeholder urls clean and still reports tests, docs, and backtick samples", () => {
  const placeholders = tmp("r9-sec-placeholder");
  commitRepo(placeholders, {
    "local.env": "postgres://app:placeholder12@127.0.0.1/cimedic\nhttps://user:p4ssw0rd@host/x\n",
    "src/note.ts": `// \`${pemLine("BEGIN", "PRIVATE KEY")}\`\n`,
    "tests/leak.txt": `${ANTHROPIC}\n`,
    "docs/leak.md": `${PEM}`,
  });
  const clean = checkSecrets(placeholders);
  const cleanText = clean.lines.join("\n");
  expect(clean.ok, cleanText).toBe(false);
  expect(cleanText).toContain("private-key src/note.ts:1");
  expect(cleanText).toContain("api-secret-key tests/leak.txt:1");
  expect(cleanText).toContain("private-key docs/leak.md:1");
  expect(cleanText).not.toContain(ANTHROPIC);
  expect(cleanText).not.toContain("PRIVATE KEY");
  expect(cleanText).not.toContain("placeholder12");
  expect(cleanText).not.toContain("p4ssw0rd");
  expect(cleanText).not.toContain("local.env");

  const loose = tmp("r9-sec-untracked");
  commitRepo(loose, { "README.md": "clean\n" });
  writeFileSync(join(loose, "loose.txt"), `Bearer ${"c".repeat(24)}\n`);
  const dirty = checkSecrets(loose);
  expect(dirty.ok).toBe(false);
  expect(dirty.lines.join("\n")).toContain("bearer-auth-token loose.txt:1");
  expect(dirty.lines.join("\n")).not.toContain("c".repeat(24));
});

function productRepo(): { repo: string; sha: string } {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  gitRepo(repo, ["init", "--quiet", "-b", "main"]);
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0", dependencies: { zod: "4.6.7" } })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({
    name: "fixture",
    lockfileVersion: 3,
    packages: { "": { name: "fixture" }, "node_modules/zod": { version: "4.6.7", resolved: "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz", integrity: "sha512-abc" } },
  })}\n`);
  put(repo, "tsconfig.json", "{}\n");
  put(repo, "docs/GLOSSARY.md", GLOSSARY);
  put(repo, "contracts/enums.schema.json", ENUMS);
  put(repo, "contracts/events/keep.txt", "keep\n");
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "fixture"]);
  return { repo, sha: gitRepo(repo, ["rev-parse", "HEAD"]) };
}

function stubRunner(): string {
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  gitRepo(runner, ["init", "--quiet", "-b", "main"]);
  put(runner, "gate/driver/keep.txt", "runner\n");
  gitRepo(runner, ["add", "-A"]);
  gitRepo(runner, ["commit", "--quiet", "-m", "runner"]);
  return runner;
}

function runFormal(repo: string, sha: string, runner: string) {
  const err = { text: "" };
  const calls: string[][] = [];
  const result = executeGate(repo, sha, ["--runner", runner], {
    exec(argv: string[]) {
      calls.push([...argv]);
      if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
      if (argv[0] === "gitleaks") {
        const reportAt = argv.indexOf("--report-path");
        if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
        return { status: 0, stdout: "", stderr: "" };
      }
      if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
      return { status: 0, stdout: "", stderr: "" };
    },
    stdout: { write() { /* captured by the driver */ } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  }) as { code: number; stderr: string };
  return { ...result, err: err.text, calls };
}

it("refuses a formal runner whose driver tree is not the executing driver", () => {
  const { repo, sha } = productRepo();
  const result = runFormal(repo, sha, stubRunner());
  expect(result.code).toBe(1);
  expect(result.err).toContain("runner driver tree mismatch");
  expect(result.calls.some((argv) => argv[0] === "docker")).toBe(false);
});

it("records the verified driver tree when the formal runner matches", () => {
  const { repo } = productRepo();
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
  pkg.dependencies = { ...pkg.dependencies, "left-pad": "1.3.0" };
  writeFileSync(join(repo, "package.json"), `${JSON.stringify(pkg)}\n`);
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "drift"]);
  const drifted = gitRepo(repo, ["rev-parse", "HEAD"]);
  const runner = join(scratch(), "runner");
  gitRepo(dirname(repo), ["clone", "--quiet", repo, runner]);
  plantLiveDriver(runner);
  gitRepo(runner, ["add", "-A"]);
  gitRepo(runner, ["commit", "--quiet", "-m", "runner"]);
  const result = runFormal(repo, drifted, runner);
  const hash = treeHashOf(liveDriverDir());
  const recorded = gitRepo(runner, ["rev-parse", "HEAD:gate/driver"]);
  expect(hash).toBe(recorded);
  expect(result.err).not.toContain("runner driver tree mismatch");
  const dir = join(repo, "reports", "gate", drifted);
  const name = readdirSync(dir).find((file) => file.endsWith(".txt"));
  const text = readFileSync(join(dir, name ?? ""), "utf8");
  expect(text).toContain(`driver-tree=${hash}`);
}, 20_000);
