// R8-03: duplicate, base, command, and scope are reported before missing mock text.
// A scenario that would otherwise be a fixture still needs inline text.
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { aFixtureRefs, aLockEntry, aManifest, aTargetRequest, hex } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const KERNEL = "src/shared-kernel/index.ts";
const tmp = useTmpDirs();

type Resolve = (
  request: unknown,
  bytes: Buffer,
  lock: unknown,
  facts: unknown,
) => { origin?: string; code?: string };

interface Fact {
  path: string;
  realpath: string;
  isSymlink: boolean;
  isFile: boolean;
}

function fileFact(path: string): Fact {
  return { path, realpath: realpathSync(path), isSymlink: false, isFile: true };
}

function noTextFixture(label: string, manifest: ReturnType<typeof aManifest>) {
  const repo = join(tmp(label), "repo");
  const home = join(repo, "fixtures", "shop");
  const refs = aFixtureRefs();
  for (const [rel, text] of Object.entries(refs)) {
    const abs = join(home, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text);
  }
  const bytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
  const manifestPath = join(home, "cimedic.json");
  writeFileSync(manifestPath, bytes);
  const built: Record<string, Fact> = {};
  for (const rel of Object.keys(refs)) built[rel] = fileFact(join(home, rel));
  return {
    bytes,
    lock: aLockEntry("shop", createHash("sha256").update(bytes).digest("hex")),
    facts: {
      repoRoot: realpathSync(repo),
      fixturesRoot: realpathSync(join(repo, "fixtures")),
      manifest: fileFact(manifestPath),
      refs: built,
    },
  };
}

it("reports a duplicate scenario before it requires inline mock text", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const duplicated = aManifest("shop");
  duplicated.scenarios.push({ ...duplicated.scenarios[0], description: "same id again" });
  const duplicate = noTextFixture("r8-trust-duplicate", duplicated);
  expect(resolveTrustedTarget(aTargetRequest(), duplicate.bytes, duplicate.lock, duplicate.facts).code).toBe("duplicate_scenario");
});

it("reports a base mismatch before it requires inline mock text", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const base = noTextFixture("r8-trust-base", aManifest("shop"));
  expect(resolveTrustedTarget(aTargetRequest({ target: { base_commit: hex(40, "b") } }), base.bytes, base.lock, base.facts).code).toBe("base_commit_mismatch");
});

it("reports an unknown command before it requires inline mock text", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const command = noTextFixture("r8-trust-command", aManifest("shop"));
  expect(resolveTrustedTarget(aTargetRequest({ acceptance: { command_id: "lint" } }), command.bytes, command.lock, command.facts).code).toBe("unknown_command");
});

it("reports a scope miss before it requires inline mock text", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const scope = noTextFixture("r8-trust-scope", aManifest("shop"));
  expect(resolveTrustedTarget(aTargetRequest({ target: { allowed_scope: ["src/**", "lib/**"] } }), scope.bytes, scope.lock, scope.facts).code).toBe("scope_not_in_manifest");
});

it("still refuses a text-free scenario that would otherwise resolve as a fixture", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const ready = noTextFixture("r8-trust-ready", aManifest("shop"));
  const result = resolveTrustedTarget(aTargetRequest(), ready.bytes, ready.lock, ready.facts);
  expect(result.origin).not.toBe("fixture");
  expect(result.code).toBe("manifest_untrusted");
});
