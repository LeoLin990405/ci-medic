// R1: the schema step uses the runner's baseline, and example headers may carry a suffix.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { createHash } from "node:crypto";
import { runSchema } from "../../../gate/driver/schema.mjs";
import { readIssuedExternal, checkScenarioMap } from "../../../gate/driver/scenario.mjs";

const trash: string[] = [];
afterEach(() => {
  for (const root of trash.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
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

it("R1 compares a frozen schema to the trusted baseline instead of the candidate parent", () => {
  const repo = mkdtempSync(join(tmpdir(), "c1-r1-schema-"));
  trash.push(repo);
  git(repo, ["init", "--quiet", "-b", "main"]);
  const rel = "contracts/events/probe.v1.schema.json";
  mkdirSync(join(repo, "contracts/events"), { recursive: true });
  writeFileSync(join(repo, rel), `${JSON.stringify({ type: "object", properties: { n: { type: "string" } } })}\n`);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, rel), `${JSON.stringify({ type: "object", properties: { n: { type: "number" } } })}\n`);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "edit"]);
  writeFileSync(join(repo, "keep.txt"), "same\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "tip"]);
  const head = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["branch", "-M", "main", "other"]);
  const missed = runSchema(repo, head);
  expect(missed.lines.join("\n")).not.toContain("locked schema changed");
  const caught = runSchema(repo, head, base);
  expect(caught.lines.join("\n")).toContain("locked schema changed");
});

it("R1 reads an Examples header that has a suffix", () => {
  const repo = mkdtempSync(join(tmpdir(), "c1-r1-examples-"));
  trash.push(repo);
  const name = "C1-R1-01a rows";
  mkdirSync(join(repo, "docs/changes/c1/specs"), { recursive: true });
  writeFileSync(join(repo, "docs/changes/c1/specs/one.md"), [
    `#### Scenario: ${name}`,
    "Examples:（行）",
    "| id |",
    "| --- |",
    "| row-a |",
    "",
  ].join("\n"));
  const report = join(repo, "report.json");
  writeFileSync(report, JSON.stringify({
    testResults: [{
      assertionResults: [{ title: `Scenario: ${name} [row-b]`, status: "passed", fullName: `Scenario: ${name} [row-b]` }],
    }],
  }));
  const got = checkScenarioMap(repo, report, { sha: "b".repeat(40), issued: [] });
  expect(got.ok).toBe(false);
  expect(got.lines.join("\n")).toContain(`example rows mismatch: ${name}`);
});

it("R1 ignores an external record whose done file does not bind the body", () => {
  const runner = mkdtempSync(join(tmpdir(), "c1-r1-record-"));
  trash.push(runner);
  const id = "run-r1";
  const body = `PASS\n${"c".repeat(40)}\nC1-R1-01a external\nsource: wait\n`;
  mkdirSync(join(runner, "runs"), { recursive: true });
  writeFileSync(join(runner, "runs", `${id}.external.txt`), body);
  writeFileSync(join(runner, "runs", `${id}.done`), `${id}\n`);
  expect(readIssuedExternal(runner)).toEqual([]);
  const hash = createHash("sha256").update(body).digest("hex");
  writeFileSync(join(runner, "runs", `${id}.done`), `${id}\n${hash}\n`);
  expect(readIssuedExternal(runner)).toEqual([
    { status: "PASS", sha: "c".repeat(40), scenario: "C1-R1-01a external" },
  ]);
  expect(readFileSync(join(runner, "runs", `${id}.done`), "utf8")).toContain(hash);
});

it("R14 reads the audited schema and generated blobs even when a replace ref hides the edit", () => {
  const repo = mkdtempSync(join(tmpdir(), "c1-r14-schema-replace-"));
  trash.push(repo);
  git(repo, ["init", "--quiet", "-b", "main"]);
  const rel = "contracts/events/probe.v1.schema.json";
  mkdirSync(join(repo, "contracts/events"), { recursive: true });
  writeFileSync(join(repo, rel), `${JSON.stringify({ type: "object", properties: { n: { type: "string" } } })}\n`);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, rel), `${JSON.stringify({ type: "object", properties: { n: { type: "number" } } })}\n`);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "edit"]);
  const head = git(repo, ["rev-parse", "HEAD"]);
  // Replace the edited blob with the audited base blob. A naive `cat-file` now
  // sees the original bytes and would miss the freeze violation; the schema
  // step's blob reader (shared by the schema and generated-artifact checks)
  // must disable object replacement and still see the edit.
  const baseBlob = git(repo, ["rev-parse", `${base}:${rel}`]);
  const headBlob = git(repo, ["rev-parse", `${head}:${rel}`]);
  git(repo, ["replace", headBlob, baseBlob]);
  expect(git(repo, ["replace", "--list"])).not.toBe("");
  const caught = runSchema(repo, head, base);
  expect(caught.lines.join("\n")).toContain("locked schema changed");
});
