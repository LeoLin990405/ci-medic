// R11-01: an ancestor symlink under the candidate checkout must not carry host rm/cp.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function snap(root: string): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const info = lstatSync(abs);
      const rel = abs.slice(root.length + 1);
      if (info.isSymbolicLink()) lines.push(`link ${rel} ${info.mode.toString(8)}`);
      else if (info.isDirectory()) {
        lines.push(`dir ${rel} ${info.mode.toString(8)}`);
        walk(abs);
      } else lines.push(`file ${rel} ${info.mode.toString(8)} ${readFileSync(abs).toString("utf8")}`);
    }
  };
  walk(root);
  return lines.join("\n");
}

function receiptText(repo: string): string {
  const hits: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const info = lstatSync(abs);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) walk(abs);
      else if (name.endsWith(".txt")) hits.push(readFileSync(abs, "utf8"));
    }
  };
  walk(join(repo, "runner/runs"));
  walk(join(repo, "reports"));
  return hits.join("\n");
}

it("rejects an overlay whose candidate tests directory is a symlink and leaves the external sentinel untouched", () => {
  const outside = tmp("r11-sentinel");
  const marker = "r11-overlay-keep\n";
  put(outside, "ROOT-KEEP", marker);
  put(outside, "acceptance/SENTINEL", marker);
  put(outside, "helpers/SENTINEL", marker);
  const before = snap(outside);

  const repo = tmp("r11-overlay");
  git(repo, "init", "--quiet", "-b", "main");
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
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  symlinkSync(outside, join(repo, "tests"));
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  expect(git(repo, "ls-tree", "HEAD", "tests")).toContain("120000");
  git(repo, "checkout", "--quiet", "-b", "feature");
  unlinkSync(join(repo, "tests"));
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  put(repo, "tests/acceptance/keep.test.ts", "import { expect, it } from \"vitest\";\nit(\"keep\", () => expect(1).toBe(1));\n");
  put(repo, "tests/helpers/keep-helper.ts", "export const keep = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "acceptance");
  const sha = git(repo, "rev-parse", "HEAD");
  mkdirSync(join(repo, "runner"));
  let launched = false;
  const result = executeGate(repo, sha, ["--self-check", "--runner", join(repo, "runner")], {
    exec(argv: string[]) {
      const mount = argv.find((arg) => arg.endsWith(":/work:ro"));
      const dir = mount ? mount.slice(0, -":/work:ro".length) : "";
      if (argv.some((arg) => arg.includes("red-green-run.mjs")) && dir.endsWith("/rg-r")) launched = true;
      if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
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
  expect(existsSync(join(outside, "acceptance/SENTINEL")), "acceptance sentinel missing").toBe(true);
  expect(existsSync(join(outside, "helpers/SENTINEL")), "helper sentinel missing").toBe(true);
  expect(snap(outside), "external sentinel changed").toBe(before);
  expect(existsSync(join(outside, "acceptance/keep.test.ts")), "acceptance bytes were copied through tests").toBe(false);
  expect(launched, "overlay reached the red container after following tests").toBe(false);
  const text = `${result.stdout}\n${result.stderr}\n${receiptText(repo)}`;
  expect(text).toContain("red-green tree");
  expect(text).toContain("red-green fail");
}, 30_000);
