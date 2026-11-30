// R2: trusted generator, explicit baseline, enums, OpenAPI versions, raw tree hash, licences.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { checkLicenses, licenseReportProblems } from "../../../gate/driver/licenses.mjs";
import { runSchema } from "../../../gate/driver/schema.mjs";
import { treeHashOf } from "../../../gate/driver/tree-hash.mjs";
import { REPO_ROOT } from "../../helpers/repo.js";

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

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "c1-r2-schema-"));
  trash.push(root);
  git(root, ["init", "--quiet", "-b", "main"]);
  return root;
}

it("R2 fails a named baseline that is not a commit and does not fall back", () => {
  const root = repo();
  mkdirSync(join(root, "contracts/events"), { recursive: true });
  writeFileSync(join(root, "contracts/events/probe.v1.schema.json"), "{\"type\":\"object\"}\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "--quiet", "-m", "base"]);
  writeFileSync(join(root, "contracts/events/probe.v1.schema.json"), "{\"type\":\"number\"}\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "--quiet", "-m", "edit"]);
  const head = git(root, ["rev-parse", "HEAD"]);
  const got = runSchema(root, head, "not-a-commit");
  expect(got.ok).toBe(false);
  expect(got.lines).toEqual(["baseline unavailable"]);
});

it("R2 reports every value when a baseline enum definition disappears", () => {
  const root = repo();
  mkdirSync(join(root, "contracts"), { recursive: true });
  writeFileSync(join(root, "contracts/enums.schema.json"), `${JSON.stringify({
    $defs: { stop_reason: { enum: ["bad_input", "other"] } },
  })}\n`);
  git(root, ["add", "-A"]);
  git(root, ["commit", "--quiet", "-m", "base"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  writeFileSync(join(root, "contracts/enums.schema.json"), `${JSON.stringify({ $defs: {} })}\n`);
  git(root, ["add", "-A"]);
  git(root, ["commit", "--quiet", "-m", "drop enum"]);
  const head = git(root, ["rev-parse", "HEAD"]);
  const got = runSchema(root, head, base);
  expect(got.lines).toContain("enum value removed: stop_reason.bad_input");
  expect(got.lines).toContain("enum value removed: stop_reason.other");
});

it("R2 checks every OpenAPI version, not only the first file", () => {
  const root = repo();
  const yaml = "openapi: 3.1.0\npaths:\n  /ping:\n    get:\n      responses:\n        \"200\":\n          description: ok\n";
  const broken = "openapi: 3.1.0\npaths: {}\n";
  mkdirSync(join(root, "contracts/openapi"), { recursive: true });
  writeFileSync(join(root, "contracts/openapi/v1.yaml"), yaml);
  writeFileSync(join(root, "contracts/openapi/v2.yaml"), yaml);
  const lock = {
    "contracts/openapi/v1.yaml": createHash("sha256").update(yaml).digest("hex"),
    "contracts/openapi/v2.yaml": createHash("sha256").update(yaml).digest("hex"),
  };
  writeFileSync(join(root, "contracts/LOCK.json"), `${JSON.stringify(lock, null, 2)}\n`);
  git(root, ["add", "-A"]);
  git(root, ["commit", "--quiet", "-m", "base"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  writeFileSync(join(root, "contracts/openapi/v2.yaml"), broken);
  lock["contracts/openapi/v2.yaml"] = createHash("sha256").update(broken).digest("hex");
  writeFileSync(join(root, "contracts/LOCK.json"), `${JSON.stringify(lock, null, 2)}\n`);
  git(root, ["add", "-A"]);
  git(root, ["commit", "--quiet", "-m", "break v2"]);
  const head = git(root, ["rev-parse", "HEAD"]);
  const got = runSchema(root, head, base);
  expect(got.lines).toContain("openapi breaking change");
});

it("R2 hashes archive bytes without applying a text attribute", () => {
  const root = repo();
  writeFileSync(join(root, ".gitattributes"), "*.txt text\n");
  writeFileSync(join(root, "note.txt"), "line\r\n");
  const hashed = treeHashOf(root);
  writeFileSync(join(root, "note.txt"), "line\n");
  const lf = treeHashOf(root);
  expect(hashed).toMatch(/^[0-9a-f]{40}$/);
  expect(lf).not.toBe(hashed);
  const extracted = mkdtempSync(join(tmpdir(), "c1-r2-archive-"));
  trash.push(extracted);
  git(REPO_ROOT, ["archive", "--format=tar", "-o", join(extracted, "driver.tar"), "HEAD", "gate/driver"]);
  spawnSync("tar", ["-xf", join(extracted, "driver.tar"), "-C", extracted], { encoding: "utf8" });
  const archived = treeHashOf(join(extracted, "gate/driver"));
  const stored = git(REPO_ROOT, ["rev-parse", "HEAD:gate/driver"]);
  expect(archived).toBe(stored);
});

it("R2 rejects an empty licence report and one that skips a lockfile package", () => {
  expect(licenseReportProblems("{}")).toEqual(["licence report empty"]);
  expect(licenseReportProblems("")).toEqual(["licence report empty"]);
  const root = repo();
  writeFileSync(join(root, "package-lock.json"), `${JSON.stringify({
    packages: {
      "": {},
      "node_modules/zod": { version: "4.6.7" },
      "node_modules/left-pad": { version: "1.0.0" },
    },
  })}\n`);
  const partial = licenseReportProblems(`${JSON.stringify({ "zod@4.6.7": { licenses: "MIT" } })}\n`, root);
  expect(partial).toContain("licence report incomplete: left-pad@1.0.0");
  mkdirSync(join(root, "gate"), { recursive: true });
  writeFileSync(join(root, "gate/license-exceptions.json"), "[\"GPL-3.0\"]\n");
  mkdirSync(join(root, "node_modules/fake-gpl"), { recursive: true });
  writeFileSync(join(root, "package.json"), `${JSON.stringify({ dependencies: { "fake-gpl": "1.0.0" } })}\n`);
  writeFileSync(join(root, "node_modules/fake-gpl/package.json"), `${JSON.stringify({ name: "fake-gpl", license: "GPL-3.0" })}\n`);
  expect(checkLicenses(root).ok).toBe(true);
  writeFileSync(join(root, "gate/license-exceptions.json"), "[]\n");
  const refused = checkLicenses(root);
  expect(refused.ok).toBe(false);
  expect(refused.lines.join("\n")).toContain("fake-gpl GPL-3.0");
});
