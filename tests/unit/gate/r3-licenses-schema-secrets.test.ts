// R3-GATE-05: platform-filtered licences, parameter schema breaks, worktree secret scan.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

it("skips an optional package the current platform cannot install", async () => {
  const licenseReportProblems = await importOrFail<
    (text: string, root?: string, platform?: { platform: string; arch: string }) => string[]
  >("gate/driver/licenses.mjs", "licenseReportProblems");
  const root = tmp("r3-lic");
  const lock = {
    lockfileVersion: 3,
    packages: {
      "": { name: "fixture" },
      "node_modules/leftpad": { version: "1.0.0" },
      "node_modules/linux-only": { version: "1.0.0", optional: true, os: ["linux"], cpu: ["x64"] },
      "node_modules/zod": { version: "4.6.7" },
    },
  };
  writeFileSync(join(root, "package-lock.json"), `${JSON.stringify(lock)}\n`);
  mkdirSync(join(root, "node_modules/extra"), { recursive: true });
  writeFileSync(join(root, "node_modules/extra/package.json"), `${JSON.stringify({ name: "extra", version: "2.0.0" })}\n`);
  const report = JSON.stringify({ "leftpad@1.0.0": { licenses: "MIT" } });
  const darwin = licenseReportProblems(report, root, { platform: "darwin", arch: "arm64" });
  expect(darwin.join("\n")).not.toContain("linux-only@1.0.0");
  expect(darwin.join("\n")).toContain("licence report incomplete: zod@4.6.7");
  expect(darwin.join("\n")).toContain("licence report incomplete: extra@2.0.0");
  const linux = licenseReportProblems(report, root, { platform: "linux", arch: "x64" });
  expect(linux.join("\n")).toContain("licence report incomplete: linux-only@1.0.0");
});

it("treats a tightened parameter enum as a breaking OpenAPI change", async () => {
  const openapiVerdict = await importOrFail<
    (baseDoc: unknown, nextDoc: unknown) => string
  >("gate/driver/schema.mjs", "openapiVerdict");
  const generatedTypeRel = await importOrFail<(schemaRel: string) => string>(
    "gate/driver/schema.mjs",
    "generatedTypeRel",
  );
  const base = {
    paths: {
      "/x": {
        get: {
          parameters: [{ name: "q", in: "query", schema: { type: "string", enum: ["a", "b"] } }],
          responses: { "200": { description: "ok" } },
        },
      },
    },
  };
  const next = {
    paths: {
      "/x": {
        get: {
          parameters: [{ name: "q", in: "query", schema: { type: "string", enum: ["a"] } }],
          responses: { "200": { description: "ok" } },
        },
      },
    },
  };
  expect(openapiVerdict(base, next)).toBe("breaking");
  expect(generatedTypeRel("events/worker.exited.v1.schema.json")).not.toBe(
    generatedTypeRel("events/worker.exited.v2.schema.json"),
  );
});

it("fails closed when secret enumeration fails and sees an unstaged tracked secret", async () => {
  const checkSecrets = await importOrFail<
    (repo: string, opts?: { includeUntracked?: boolean }) => { ok: boolean; lines: string[] }
  >("gate/driver/secrets.mjs", "checkSecrets");
  const missing = checkSecrets(join(tmp("r3-sec-missing"), "nope"));
  expect(missing.ok).toBe(false);
  expect(missing.lines.join("\n")).toMatch(/secret scan failed/);

  const repo = tmp("r3-sec");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "note.txt"), "clean\n");
  git(repo, "add", "note.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  writeFileSync(join(repo, "note.txt"), `password=${"abcdefghijklmnopqrst"}\n`);
  const dirty = checkSecrets(repo);
  expect(dirty.ok).toBe(false);
  expect(dirty.lines.join("\n")).toContain("note.txt");
});

it("fails closed when a scenario spec is a symlink or differs from the git object", async () => {
  const checkScenarioMap = await importOrFail<
    (repo: string, report: string, opts?: { sha?: string }) => { ok: boolean; lines: string[] }
  >("gate/driver/scenario.mjs", "checkScenarioMap");
  const { symlinkSync } = await import("node:fs");
  const repo = tmp("r3-spec");
  git(repo, "init", "--quiet", "-b", "main");
  mkdirSync(join(repo, "docs/changes/demo/specs"), { recursive: true });
  writeFileSync(join(repo, "docs/changes/demo/specs/spec.md"), "#### Scenario: FromGit\n\nMODE: local\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "spec");
  const sha = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "docs/changes/demo/specs/spec.md"), "#### Scenario: FromWorktree\n\nMODE: local\n");
  const report = join(repo, "report.json");
  writeFileSync(report, JSON.stringify({ testResults: [] }));
  const fromGit = checkScenarioMap(repo, report, { sha });
  expect(fromGit.ok).toBe(false);
  expect(fromGit.lines.join("\n")).toContain("unmapped: FromGit");
  expect(fromGit.lines.join("\n")).not.toContain("FromWorktree");

  const linked = tmp("r3-spec-link");
  mkdirSync(join(linked, "docs/changes/demo/specs"), { recursive: true });
  const outside = join(tmp("r3-spec-outside"), "spec.md");
  mkdirSync(join(outside, ".."), { recursive: true });
  writeFileSync(outside, "#### Scenario: Linked\n");
  symlinkSync(outside, join(linked, "docs/changes/demo/specs/spec.md"));
  writeFileSync(join(linked, "report.json"), JSON.stringify({ testResults: [] }));
  const skipped = checkScenarioMap(linked, join(linked, "report.json"));
  expect(skipped.ok).toBe(false);
  expect(skipped.lines.join("\n")).toContain("spec unreadable");
});
