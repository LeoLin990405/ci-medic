// R1: a manifest that names scripts is not a fixture when the caller supplies no reference facts.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";
const COMMIT = "a".repeat(40);
const trash: string[] = [];
afterEach(() => {
  for (const root of trash.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Fact {
  path: string;
  realpath: string;
  isSymlink: boolean;
  isFile: boolean;
  text?: string;
}

function fact(path: string, text?: string): Fact {
  const row: Fact = { path, realpath: realpathSync(path), isSymlink: false, isFile: true };
  if (text !== undefined) row.text = text;
  return row;
}

function shop() {
  const root = mkdtempSync(join(tmpdir(), "c1-r1-trust-"));
  trash.push(root);
  const repo = join(root, "repo");
  const dir = join(repo, "fixtures", "shop");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "mocks"), { recursive: true });
  const script = join(dir, "scripts/off-by-one.json");
  const mock = join(dir, "mocks/off-by-one.json");
  writeFileSync(script, "{}\n");
  writeFileSync(mock, `${JSON.stringify({ mode: "patch", patch: "patches/off-by-one.diff" })}\n`);
  const manifest = {
    name: "shop",
    allowed_scope: ["src/**"],
    acceptance: { command_id: "test", argv: ["npm", "test"] },
    scenarios: [{
      id: "off-by-one",
      base_commit: COMMIT,
      script: "scripts/off-by-one.json",
      mock: "mocks/off-by-one.json",
    }],
  };
  const bytes = `${JSON.stringify(manifest)}\n`;
  const manifestPath = join(dir, "cimedic.json");
  writeFileSync(manifestPath, bytes);
  const request = {
    target: { scenario: "off-by-one", base_commit: COMMIT, allowed_scope: ["src/**"] },
    acceptance: { command_id: "test" },
  };
  const lock = { manifest_sha256: createHash("sha256").update(bytes).digest("hex") };
  const facts = {
    repoRoot: realpathSync(repo),
    fixturesRoot: realpathSync(join(repo, "fixtures")),
    manifest: fact(manifestPath),
  };
  return { bytes, request, lock, facts, script, mock };
}

it("R1 refuses a fixture when reference facts are missing", async () => {
  const resolveTrustedTarget = await importOrFail<
    (request: unknown, bytes: string, lock: unknown, facts: unknown) => { origin?: string; code?: string }
  >(KERNEL, "resolveTrustedTarget");
  const { bytes, request, lock, facts } = shop();
  const missing = resolveTrustedTarget(request, bytes, lock, { ...facts, refs: {} });
  expect(missing.origin).not.toBe("fixture");
  expect(missing.code).toBe("manifest_untrusted");
});

it("R5 refuses pre-enumerated facts that omit mock text when the lock has no scenario", async () => {
  const resolveTrustedTarget = await importOrFail<
    (request: unknown, bytes: string, lock: unknown, facts: unknown) => { origin?: string; code?: string }
  >(KERNEL, "resolveTrustedTarget");
  const { bytes, request, lock, facts, script, mock } = shop();
  const missingText = resolveTrustedTarget(request, bytes, lock, {
    ...facts,
    refs: {
      "scripts/off-by-one.json": fact(script),
      "mocks/off-by-one.json": fact(mock),
    },
  });
  expect(missingText.origin).not.toBe("fixture");
  expect(missingText.code).toBe("manifest_untrusted");
  const noFileFlag = fact(mock);
  delete noFileFlag.isFile;
  const missingFlag = resolveTrustedTarget(request, bytes, lock, {
    ...facts,
    refs: {
      "scripts/off-by-one.json": fact(script),
      "mocks/off-by-one.json": noFileFlag,
    },
  });
  expect(missingFlag.code).toBe("manifest_untrusted");
});

it("R2 accepts a patch mock only when its text and patch file are exact regular files", async () => {
  const resolveTrustedTarget = await importOrFail<
    (request: unknown, bytes: string, lock: unknown, facts: unknown) => { origin?: string; code?: string }
  >(KERNEL, "resolveTrustedTarget");
  const { bytes, request, lock, facts, script, mock } = shop();
  const patch = join(mock, "..", "..", "patches", "off-by-one.diff");
  mkdirSync(join(patch, ".."), { recursive: true });
  writeFileSync(patch, "diff\n");
  const text = JSON.stringify({ mode: "patch", patch: "patches/off-by-one.diff" });
  const ok = resolveTrustedTarget(request, bytes, lock, {
    ...facts,
    refs: {
      "scripts/off-by-one.json": fact(script),
      "mocks/off-by-one.json": fact(mock, text),
      "patches/off-by-one.diff": fact(patch),
    },
  });
  expect(ok.origin).toBe("fixture");
  const suffix = resolveTrustedTarget(request, bytes, lock, {
    ...facts,
    refs: {
      "nested/scripts/off-by-one.json": fact(script),
      "mocks/off-by-one.json": fact(mock, text),
      "patches/off-by-one.diff": fact(patch),
    },
  });
  expect(suffix.code).toBe("manifest_untrusted");
});

it("R1 refuses a patch-mode mock whose text names a missing patch", async () => {
  const resolveTrustedTarget = await importOrFail<
    (request: unknown, bytes: string, lock: unknown, facts: unknown) => { origin?: string; code?: string }
  >(KERNEL, "resolveTrustedTarget");
  const { bytes, request, lock, facts, script, mock } = shop();
  const refused = resolveTrustedTarget(request, bytes, lock, {
    ...facts,
    refs: {
      "scripts/off-by-one.json": fact(script),
      "mocks/off-by-one.json": fact(mock, JSON.stringify({ mode: "patch", patch: "patches/missing.diff" })),
    },
  });
  expect(refused.origin).not.toBe("fixture");
  expect(refused.code).toBe("manifest_untrusted");
});
