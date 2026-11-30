// R5-03: held must stop the next container, one receipt open, and a failed diff must not look empty.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { doneRecord } from "../../../gate/driver/receipt.mjs";
import { importOrFail } from "../../helpers/importOrFail.js";
import { node } from "../../helpers/proc.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const trash: string[] = [];
afterEach(() => {
  for (const root of trash.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = join(tmpdir(), `c1-r5-iso-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(root);
  trash.push(root);
  return root;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=c1-tester", "-c", "user.email=c1-tester@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || "git failed").trim());
  return (result.stdout ?? "").trim();
}

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function product(repo: string): void {
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0", dependencies: { zod: "4.6.7" } })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({
    name: "fixture",
    lockfileVersion: 3,
    packages: { "": { name: "fixture" }, "node_modules/zod": { version: "4.6.7", resolved: "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz", integrity: "sha512-abc" } },
  })}\n`);
  put(repo, "tsconfig.json", `${JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true } })}\n`);
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
}

interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: { message: string };
}

it("starts no later container when an executor error leaves the container in place", () => {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  git(repo, ["init", "--quiet", "-b", "main"]);
  product(repo);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "fixture"]);
  const sha = git(repo, ["rev-parse", "HEAD"]);
  const runner = join(scratch(), "runner");
  mkdirSync(join(runner, "gate/tools/node_modules/.bin"), { recursive: true });
  let failed = false;
  let laterRuns = 0;
  const out = { text: "" };
  const err = { text: "" };
  const result = executeGate(repo, sha, ["--self-check", "--runner", runner], {
    exec(argv: string[]): ExecResult {
      if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
      if (argv[0] === "gitleaks") {
        const reportAt = argv.indexOf("--report-path");
        if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
        return { status: 0, stdout: "", stderr: "" };
      }
      if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "still running" };
      if (argv[0] === "docker" && (argv[1] === "kill" || argv[1] === "rm")) return { status: 1, stdout: "", stderr: "still running" };
      if (argv[0] === "docker" && argv[1] === "run" && argv.includes("eslint")) {
        failed = true;
        return { status: null, error: { message: "executor down" }, stdout: "", stderr: "" };
      }
      if (failed && argv[0] === "docker" && argv[1] === "run") laterRuns += 1;
      return { status: 0, stdout: "", stderr: "" };
    },
    stdout: { write(chunk: string) { out.text += chunk; } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  }) as { code: number };
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(1);
  expect(text).toContain("not-run(isolation-held)");
  expect(laterRuns, text).toBe(0);
});

function receiptOf(repo: string, sha: string): string {
  const dir = join(repo, "reports", "gate", sha);
  const name = readdirSync(dir).find((file) => file.endsWith(".txt"));
  return name ? readFileSync(join(dir, name), "utf8") : "";
}

it("checks PASS against the committed receipt blob and does not open the worktree copy", () => {
  const root = scratch();
  const repo = join(root, "repo");
  const runner = join(root, "runner");
  mkdirSync(repo);
  mkdirSync(join(runner, "runs"), { recursive: true });
  git(repo, ["init", "--quiet", "-b", "main"]);
  put(repo, "README.md", "base\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "base"]);
  const sha = git(repo, ["rev-parse", "HEAD"]);
  const runId = "01R5RECEIPT";
  const text = `gate sha=${sha} base=base run=${runId} driver-tree=abc started=2026-11-28T00:00:00Z\nGATE PASS ${sha} complete\n`;
  const sbom = "{}\n";
  const reportDir = join(repo, "reports", "gate", sha);
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, `${runId}.txt`), text);
  writeFileSync(join(reportDir, `${runId}.sbom.json`), sbom);
  writeFileSync(join(runner, "runs", `${runId}.txt`), text);
  writeFileSync(join(runner, "runs", `${runId}.sbom.json`), sbom);
  writeFileSync(join(runner, "runs", `${runId}.done`), doneRecord(Buffer.from(text), Buffer.from(sbom)));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "evidence"]);
  const wrap = join(root, "fs-wrap.mjs");
  const entry = join(root, "entry.mjs");
  writeFileSync(wrap, [
    "const real = process.getBuiltinModule('node:fs');",
    "export const closeSync = real.closeSync;",
    "export const constants = real.constants;",
    "export const cpSync = real.cpSync;",
    "export const existsSync = real.existsSync;",
    "export const mkdirSync = real.mkdirSync;",
    "export const mkdtempSync = real.mkdtempSync;",
    "export const rmSync = real.rmSync;",
    "export const writeFileSync = real.writeFileSync;",
    "export const fstatSync = real.fstatSync;",
    "export const lstatSync = real.lstatSync;",
    "export const readdirSync = real.readdirSync;",
    "export const readFileSync = real.readFileSync;",
    "export const realpathSync = real.realpathSync;",
    "export function openSync(path, flags, mode) {",
    "  const text = String(path);",
    "  if (text.includes(String(process.env.SHA ?? '')) && text.endsWith('.txt')) {",
    "    globalThis.__receiptOpens = (globalThis.__receiptOpens ?? 0) + 1;",
    "  }",
    "  return real.openSync(path, flags, mode);",
    "}",
    "",
  ].join("\n"));
  writeFileSync(entry, [
    "import { registerHooks } from 'node:module';",
    "import { pathToFileURL } from 'node:url';",
    "registerHooks({",
    "  resolve(specifier, context, next) {",
    "    if (specifier === 'node:fs') return { url: pathToFileURL(process.env.FS_WRAP).href, shortCircuit: true };",
    "    return next(specifier, context);",
    "  },",
    "});",
    "const { verifyReceipt } = await import(pathToFileURL(process.env.VERIFY).href);",
    "const result = verifyReceipt(process.env.REPO, process.env.SHA, { runner: process.env.RUNNER });",
    "process.stdout.write(JSON.stringify({ ok: result.ok, opens: globalThis.__receiptOpens ?? 0, lines: result.lines }) + '\\n');",
    "",
  ].join("\n"));
  const ran = node(entry, [], {
    env: {
      ...process.env,
      FS_WRAP: wrap,
      VERIFY: repoPath("gate/driver/verify.mjs"),
      REPO: repo,
      SHA: sha,
      RUNNER: runner,
    },
  });
  expect(ran.code, ran.stderr).toBe(0);
  const parsed = JSON.parse(ran.stdout) as { ok: boolean; opens: number; lines: string[] };
  expect(parsed.ok, ran.stdout + ran.stderr).toBe(true);
  expect(parsed.opens, ran.stdout).toBe(0);
});

it("fails closed when git diff cannot be read", async () => {
  const surfaceDiff = await importOrFail<
    (repo: string, sha: string) => { changed: boolean; paths: string[]; hash: string }
  >("gate/driver/execute.mjs", "surfaceDiff");
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  git(repo, ["init", "--quiet", "-b", "main"]);
  put(repo, "README.md", "base\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "base"]);
  const sha = git(repo, ["rev-parse", "HEAD"]);
  const bin = join(scratch(), "bin");
  mkdirSync(bin);
  const fake = join(bin, "git");
  writeFileSync(fake, "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = \"diff\" ]; then echo diff failed >&2; exit 128; fi\ndone\nexec /usr/bin/git \"$@\"\n");
  chmodSync(fake, 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous ?? ""}`;
  try {
    expect(() => surfaceDiff(repo, sha)).toThrow(/diff failed/);
  } finally {
    process.env.PATH = previous;
  }
});

it("rejects added, renamed, and type-changed frozen migrations and ADRs", async () => {
  const checkClosedSurface = await importOrFail<
    (repo: string, sha: string) => { ok: boolean; lines: string[] }
  >("gate/driver/surface.mjs", "checkClosedSurface");
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  git(repo, ["init", "--quiet", "-b", "main"]);
  put(repo, "README.md", "base\n");
  put(repo, "migrations/001.sql", "create table t(id int);\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "base"]);

  git(repo, ["checkout", "--quiet", "-b", "adds"]);
  put(repo, "migrations/002.sql", "create table u(id int);\n");
  put(repo, "docs/adr/0001.md", "# adr\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "add frozen"]);
  const added = checkClosedSurface(repo, git(repo, ["rev-parse", "HEAD"]));
  expect(added.ok).toBe(true);
  expect(added.lines.join("\n")).not.toContain("migrations/002.sql");
  expect(added.lines.join("\n")).not.toContain("docs/adr/0001.md");

  git(repo, ["checkout", "--quiet", "main"]);
  git(repo, ["checkout", "--quiet", "-b", "typed"]);
  rmSync(join(repo, "migrations/001.sql"));
  symlinkSync("README.md", join(repo, "migrations/001.sql"));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "type"]);
  expect(checkClosedSurface(repo, git(repo, ["rev-parse", "HEAD"])).lines.join("\n")).toContain("closed surface modified: migrations/001.sql");

  git(repo, ["checkout", "--quiet", "main"]);
  git(repo, ["checkout", "--quiet", "-b", "renamed"]);
  git(repo, ["mv", "migrations/001.sql", "migrations/001b.sql"]);
  git(repo, ["commit", "--quiet", "-m", "rename"]);
  expect(checkClosedSurface(repo, git(repo, ["rev-parse", "HEAD"])).lines.join("\n")).toContain("closed surface modified: migrations/001.sql");
});

it("ships an empty license exception list and the trixie gate image", () => {
  const list = JSON.parse(readFileSync(repoPath("gate/license-exceptions.json"), "utf8"));
  expect(list).toEqual([]);
  const agent = readFileSync(repoPath("AGENT.md"), "utf8");
  expect(agent).toContain("node:26.13.1-trixie@sha256:f8e5d4bb28fa55c74f1345166a082a10b7c68f22304350c1ce0d18358ae94996");
  expect(agent).not.toContain("trixie-slim");
});
