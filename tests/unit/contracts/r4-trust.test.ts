// R4-07 / R5-05: resolveTrustedTarget does not open files.
// Facts with no mock text are untrusted when the lock has no matching scenario.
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

type Resolve = (
  request: unknown,
  bytes: Buffer,
  lock: { manifest_sha256: string },
  facts: unknown,
) => { origin?: string; code?: string };

it("rejects facts that have no mock text when the lock has no matching scenario", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const root = mkdtempSync(join(tmpdir(), "c1-r4-trust-"));
  trash.push(root);
  const repo = join(root, "repo");
  const home = join(repo, "fixtures", "shop");
  mkdirSync(home, { recursive: true });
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
  const manifestPath = join(home, "cimedic.json");
  writeFileSync(manifestPath, bytes);
  const homeReal = realpathSync(home);
  const fact = (rel: string) => ({
    path: join(homeReal, rel),
    realpath: join(homeReal, rel),
    isSymlink: false,
    isFile: true,
  });
  const result = resolveTrustedTarget({
    target: { scenario: "off-by-one", base_commit: COMMIT, allowed_scope: ["src/**"] },
    acceptance: { command_id: "test" },
  }, bytes, { manifest_sha256: createHash("sha256").update(bytes).digest("hex") }, {
    repoRoot: realpathSync(repo),
    fixturesRoot: realpathSync(join(repo, "fixtures")),
    manifest: {
      path: manifestPath,
      realpath: realpathSync(manifestPath),
      isSymlink: false,
      isFile: true,
    },
    refs: {
      "scripts/off-by-one.json": fact("scripts/off-by-one.json"),
      "mocks/off-by-one.json": fact("mocks/off-by-one.json"),
      "patches/off-by-one.diff": fact("patches/off-by-one.diff"),
    },
  });
  expect(result.origin).not.toBe("fixture");
  expect(result.code).toBe("manifest_untrusted");
});
