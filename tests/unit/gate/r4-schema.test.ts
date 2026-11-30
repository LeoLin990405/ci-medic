// R4-03 / R4-10 / R4-11: pinned compiler, tightened OpenAPI, shape-identical version bumps only.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git, node } from "../../helpers/proc.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

it("pins json-schema-to-typescript in the audited gate tools lock", () => {
  const pkg = JSON.parse(readFileSync(repoPath("gate/tools/package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  expect(pkg.dependencies?.["json-schema-to-typescript"]).toBe("16.0.0");
  const lock = JSON.parse(readFileSync(repoPath("gate/tools/package-lock.json"), "utf8")) as {
    packages?: Record<string, { version?: string; resolved?: string; integrity?: string }>;
  };
  const meta = lock.packages?.["node_modules/json-schema-to-typescript"];
  expect(meta?.version).toBe("16.0.0");
  expect(meta?.resolved ?? "").toMatch(/^https:\/\/registry\.npmjs\.org\//);
  expect(meta?.integrity ?? "").toMatch(/^sha512-/);
});

it("reports pattern, format, and added enum tightening as breaking OpenAPI changes", async () => {
  const openapiVerdict = await importOrFail<
    (baseDoc: unknown, nextDoc: unknown) => string
  >("gate/driver/schema.mjs", "openapiVerdict");
  const base = {
    paths: {
      "/x": {
        get: {
          parameters: [{ name: "q", in: "query", schema: { type: "string" } }],
          responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } } } },
        },
      },
    },
  };
  const pattern = structuredClone(base) as typeof base;
  const param = pattern.paths["/x"].get.parameters[0];
  if (!param) throw new Error("missing param");
  param.schema = { type: "string", pattern: "^a+$" };
  expect(openapiVerdict(base, pattern)).toBe("breaking");

  const formatted = structuredClone(base) as typeof base;
  const formatParam = formatted.paths["/x"].get.parameters[0];
  if (!formatParam) throw new Error("missing param");
  formatParam.schema = { type: "string", format: "date-time" };
  expect(openapiVerdict(base, formatted)).toBe("breaking");

  const enumerated = structuredClone(base) as typeof base;
  const enumParam = enumerated.paths["/x"].get.parameters[0];
  if (!enumParam) throw new Error("missing param");
  enumParam.schema = { type: "string", enum: ["a"] };
  expect(openapiVerdict(base, enumerated)).toBe("breaking");

  const role = structuredClone(base) as { paths: { "/x": { get: { "x-min-role"?: string } } } };
  role.paths["/x"].get["x-min-role"] = "admin";
  expect(openapiVerdict(base, role)).toBe("new-version");
});

it("rejects an unbundled v2 schema whose shape differs from v1", async () => {
  const runSchema = await importOrFail<
    (repo: string, sha: string) => { ok: boolean; lines: string[] }
  >("gate/driver/schema.mjs", "runSchema");
  const repo = tmp("r4-schema-v2");
  git(repo, "init", "--quiet", "-b", "main");
  const v1 = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://cimedic.local/contracts/events/item.v1.schema.json",
    type: "object",
    additionalProperties: false,
    properties: { id: { type: "string" } },
    required: ["id"],
  };
  const schemaDir = join(repo, "contracts/events");
  mkdirSync(schemaDir, { recursive: true });
  const v1Rel = "contracts/events/item.v1.schema.json";
  writeFileSync(join(repo, v1Rel), `${JSON.stringify(v1)}\n`);
  const generated = join(repo, ".gen");
  const compiled = node("gate/driver/gen-types.mjs", ["--contracts", join(repo, "contracts"), "--out", generated]);
  expect(compiled.code, compiled.stderr).toBe(0);
  mkdirSync(join(repo, "src/shared-kernel/contracts/generated/events"), { recursive: true });
  writeFileSync(
    join(repo, "src/shared-kernel/contracts/generated/events/item.ts"),
    readFileSync(join(generated, "events/item.v1.ts")),
  );
  writeFileSync(
    join(repo, "src/shared-kernel/contracts/generated/schema-bundle.ts"),
    readFileSync(join(generated, "schema-bundle.ts")),
  );
  const v1Bytes = readFileSync(join(repo, v1Rel));
  const lock = { [v1Rel]: createHash("sha256").update(v1Bytes).digest("hex") };
  writeFileSync(join(repo, "contracts/LOCK.json"), `${JSON.stringify(lock)}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "v1");

  const v2 = {
    ...v1,
    $id: "https://cimedic.local/contracts/events/item.v2.schema.json",
    properties: { id: { type: "string" }, name: { type: "string" } },
    required: ["id", "name"],
  };
  const v2Rel = "contracts/events/item.v2.schema.json";
  writeFileSync(join(repo, v2Rel), `${JSON.stringify(v2)}\n`);
  const v2Bytes = readFileSync(join(repo, v2Rel));
  lock[v2Rel] = createHash("sha256").update(v2Bytes).digest("hex");
  writeFileSync(join(repo, "contracts/LOCK.json"), `${JSON.stringify(lock)}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "v2 shape");
  const sha = git(repo, "rev-parse", "HEAD");
  const result = runSchema(repo, sha);
  expect(result.ok, result.lines.join("\n")).toBe(false);
  expect(result.lines.join("\n")).toMatch(/item\.v2|schema-bundle/);
});
