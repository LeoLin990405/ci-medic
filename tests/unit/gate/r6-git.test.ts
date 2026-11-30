// R6-05: candidate git config must not run helpers, quoted paths must stay raw,
// and schema-bundle.ts may differ only inside the sealed JSON map.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git, node } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

const ADR = "docs/adr/决策 记录.md";
const SPACED = "migrations/my file.sql";
const TYPED = "docs/adr/类型 变更.md";

function write(repo: string, rel: string, text: string): void {
  const abs = join(repo, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

it("does not run a candidate fsmonitor while reading the worktree", async () => {
  const readGit = await importOrFail<
    (repo: string, args: string[]) => { status: number | null; stdout: string }
  >("gate/driver/git-util.mjs", "git");
  const root = tmp("r6-git-hook");
  const repo = join(root, "repo");
  const marker = join(root, "marker");
  const hook = join(root, "fsmonitor");
  mkdirSync(repo);
  writeFileSync(hook, `#!/bin/sh\nprintf x > ${JSON.stringify(marker)}\n`);
  chmodSync(hook, 0o755);
  git(repo, "init", "--quiet", "-b", "main");
  write(repo, "README.md", "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  git(repo, "config", "core.fsmonitor", hook);
  if (existsSync(marker)) rmSync(marker);
  const status = readGit(repo, ["status", "--porcelain"]);
  expect(status.status).toBe(0);
  expect(status.stdout ?? "").toBe("");
  expect(existsSync(marker)).toBe(false);
});

it("reports raw unicode, spaced, renamed, deleted, and type-changed frozen paths", async () => {
  const checkClosedSurface = await importOrFail<
    (repo: string, sha: string) => { ok: boolean; lines: string[] }
  >("gate/driver/surface.mjs", "checkClosedSurface");
  const repo = tmp("r6-git-paths");
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "config", "core.quotePath", "true");
  write(repo, ADR, "base\n");
  write(repo, SPACED, "create table t(id int);\n");
  write(repo, TYPED, "note\n");
  write(repo, "README.md", "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");

  git(repo, "checkout", "--quiet", "-b", "modify");
  write(repo, ADR, "changed\n");
  write(repo, SPACED, "create table t(id int, name text);\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "modify");
  const modified = checkClosedSurface(repo, git(repo, "rev-parse", "HEAD"));
  const modifiedText = modified.lines.join("\n");
  expect(modifiedText).toContain(`closed surface modified: ${ADR}`);
  expect(modifiedText).toContain(`closed surface modified: ${SPACED}`);

  git(repo, "checkout", "--quiet", "main");
  git(repo, "checkout", "--quiet", "-b", "deleted");
  git(repo, "rm", "--quiet", ADR);
  git(repo, "commit", "--quiet", "-m", "delete");
  expect(checkClosedSurface(repo, git(repo, "rev-parse", "HEAD")).lines.join("\n")).toContain(`closed surface modified: ${ADR}`);

  git(repo, "checkout", "--quiet", "main");
  git(repo, "checkout", "--quiet", "-b", "renamed");
  git(repo, "mv", ADR, "docs/adr/renamed.md");
  git(repo, "commit", "--quiet", "-m", "rename");
  const renamed = checkClosedSurface(repo, git(repo, "rev-parse", "HEAD")).lines.join("\n");
  expect(renamed).toContain(`closed surface modified: ${ADR}`);
  expect(renamed).not.toContain("closed surface modified: docs/adr/renamed.md");

  git(repo, "checkout", "--quiet", "main");
  git(repo, "checkout", "--quiet", "-b", "typed");
  rmSync(join(repo, TYPED));
  symlinkSync("README.md", join(repo, TYPED));
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "type");
  expect(checkClosedSurface(repo, git(repo, "rev-parse", "HEAD")).lines.join("\n")).toContain(`closed surface modified: ${TYPED}`);
});

function sealSchema(repo: string): void {
  const v1 = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://cimedic.local/contracts/events/item.v1.schema.json",
    type: "object",
    additionalProperties: false,
    properties: { id: { type: "string" } },
    required: ["id"],
  };
  const v1Rel = "contracts/events/item.v1.schema.json";
  write(repo, v1Rel, `${JSON.stringify(v1)}\n`);
  const generated = join(repo, ".gen");
  const compiled = node("gate/driver/gen-types.mjs", ["--contracts", join(repo, "contracts"), "--out", generated]);
  expect(compiled.code, compiled.stderr).toBe(0);
  write(repo, "src/shared-kernel/contracts/generated/events/item.ts", readFileSync(join(generated, "events/item.v1.ts"), "utf8"));
  write(repo, "src/shared-kernel/contracts/generated/schema-bundle.ts", readFileSync(join(generated, "schema-bundle.ts"), "utf8"));
  const lock = { [v1Rel]: createHash("sha256").update(readFileSync(join(repo, v1Rel))).digest("hex") };
  write(repo, "contracts/LOCK.json", `${JSON.stringify(lock)}\n`);
}

it("rejects a schema bundle that adds code around an unchanged document map", async () => {
  const runSchema = await importOrFail<
    (repo: string, sha: string) => { ok: boolean; lines: string[] }
  >("gate/driver/schema.mjs", "runSchema");
  const repo = tmp("r6-git-bundle");
  git(repo, "init", "--quiet", "-b", "main");
  sealSchema(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "v1");
  const clean = runSchema(repo, git(repo, "rev-parse", "HEAD"));
  expect(clean.ok, clean.lines.join("\n")).toBe(true);

  const bundle = join(repo, "src/shared-kernel/contracts/generated/schema-bundle.ts");
  writeFileSync(bundle, `${readFileSync(bundle, "utf8")}export const injected = 1;\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "inject");
  const injected = runSchema(repo, git(repo, "rev-parse", "HEAD"));
  expect(injected.ok, injected.lines.join("\n")).toBe(false);
  expect(injected.lines).toContain("schema-bundle.ts");
}, 20_000);

it("does not treat a compatible version bump as schema-bundle drift", async () => {
  const runSchema = await importOrFail<
    (repo: string, sha: string) => { ok: boolean; lines: string[] }
  >("gate/driver/schema.mjs", "runSchema");
  const repo = tmp("r6-git-bump");
  git(repo, "init", "--quiet", "-b", "main");
  sealSchema(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "v1");
  const v1 = JSON.parse(readFileSync(join(repo, "contracts/events/item.v1.schema.json"), "utf8")) as {
    $id: string;
  };
  const v2 = { ...v1, $id: "https://cimedic.local/contracts/events/item.v2.schema.json" };
  const v2Rel = "contracts/events/item.v2.schema.json";
  write(repo, v2Rel, `${JSON.stringify(v2)}\n`);
  const lock = JSON.parse(readFileSync(join(repo, "contracts/LOCK.json"), "utf8")) as Record<string, string>;
  lock[v2Rel] = createHash("sha256").update(readFileSync(join(repo, v2Rel))).digest("hex");
  write(repo, "contracts/LOCK.json", `${JSON.stringify(lock)}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "v2 bump");
  const result = runSchema(repo, git(repo, "rev-parse", "HEAD"));
  expect(result.lines, result.lines.join("\n")).not.toContain("schema-bundle.ts");
}, 20_000);
