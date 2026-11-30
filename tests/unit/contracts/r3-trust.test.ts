// R3-SK-02: the lock digest is checked before mock bytes are read, and a ref
// key must name the same regular file that fact.path and fact.realpath name.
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
  path?: string;
  realpath?: string;
  isSymlink: boolean;
  isFile: boolean;
  text?: string;
}

function fact(path: string, realpath = realpathSync(path)): Fact {
  return { path, realpath, isSymlink: false, isFile: true };
}

function shop() {
  const root = mkdtempSync(join(tmpdir(), "c1-r3-trust-"));
  trash.push(root);
  const repo = join(root, "repo");
  const dir = join(repo, "fixtures", "shop");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "mocks"), { recursive: true });
  mkdirSync(join(dir, "patches"), { recursive: true });
  const script = join(dir, "scripts/off-by-one.json");
  const mock = join(dir, "mocks/off-by-one.json");
  const patch = join(dir, "patches/off-by-one.diff");
  const decoy = join(dir, "mocks/decoy.json");
  writeFileSync(script, "{}\n");
  writeFileSync(mock, `${JSON.stringify({ mode: "patch", patch: "patches/off-by-one.diff" })}\n`);
  writeFileSync(patch, "diff\n");
  writeFileSync(decoy, "{}\n");
  const outside = join(root, "outside.json");
  writeFileSync(outside, `${JSON.stringify({ mode: "patch", patch: "patches/off-by-one.diff" })}\n`);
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
  const bytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
  writeFileSync(join(dir, "cimedic.json"), bytes);
  const request = {
    target: { scenario: "off-by-one", base_commit: COMMIT, allowed_scope: ["src/**"] },
    acceptance: { command_id: "test" },
  };
  const lock = { manifest_sha256: createHash("sha256").update(bytes).digest("hex") };
  const facts = {
    repoRoot: realpathSync(repo),
    fixturesRoot: realpathSync(join(repo, "fixtures")),
    manifest: fact(join(dir, "cimedic.json")),
  };
  const refs = {
    "scripts/off-by-one.json": fact(script),
    "mocks/off-by-one.json": fact(mock),
    "patches/off-by-one.diff": fact(patch),
  };
  return { bytes, request, lock, facts, refs, script, mock, decoy, outside };
}

type Resolve = (
  request: unknown,
  bytes: Buffer,
  lock: { manifest_sha256: string },
  facts: unknown,
) => { origin?: string; code?: string };

it("checks the raw manifest digest before it reads a bad ref", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const { bytes, request, lock, facts, refs } = shop();
  const badRef = { ...refs["scripts/off-by-one.json"], isFile: false, realpath: "/tmp/not-the-fixture" };
  const result = resolveTrustedTarget(request, bytes, { manifest_sha256: "f".repeat(64) }, {
    ...facts,
    refs: { ...refs, "scripts/off-by-one.json": badRef },
  });
  expect(result.code).toBe("manifest_changed");
  expect(result.origin).not.toBe("fixture");
});

it("rejects a ref whose key and path name different files", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const { bytes, request, lock, facts, refs, mock } = shop();
  const mismatched = {
    ...refs,
    "scripts/off-by-one.json": fact(mock),
  };
  const result = resolveTrustedTarget(request, bytes, lock, { ...facts, refs: mismatched });
  expect(result.code).toBe("manifest_untrusted");
  expect(result.origin).not.toBe("fixture");
});

it("rejects a mock whose opened realpath is not the fact realpath", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const { bytes, request, lock, facts, refs, mock, decoy } = shop();
  const lied = {
    ...refs,
    "mocks/off-by-one.json": fact(mock, realpathSync(decoy)),
  };
  const result = resolveTrustedTarget(request, bytes, lock, { ...facts, refs: lied });
  expect(result.code).toBe("manifest_untrusted");
  expect(result.origin).not.toBe("fixture");
});
