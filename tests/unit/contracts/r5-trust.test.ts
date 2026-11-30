// R5-05: mock facts without text need a lock scenario and verified patch files.
// R7-05: missing mock text is untrusted even when the lock names trusted trees.
// Frozen acceptance still omits text and is not edited here.
import { createHash } from "node:crypto";
import { closeSync, ftruncateSync, mkdirSync, openSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { aFixtureRefs, aLockEntry, aManifest, aTargetRequest } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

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
  text?: string;
}

function fileFact(path: string, text?: string): Fact {
  const fact: Fact = { path, realpath: realpathSync(path), isSymlink: false, isFile: true };
  if (text !== undefined) fact.text = text;
  return fact;
}

it("rejects script and mock facts on a patched scenario that has no patch file", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const root = tmp("r5-trust-gap");
  const repo = join(root, "repo");
  const home = join(repo, "fixtures", "shop");
  mkdirSync(join(home, "scripts"), { recursive: true });
  mkdirSync(join(home, "mocks"), { recursive: true });
  const script = join(home, "scripts/off-by-one.json");
  const mock = join(home, "mocks/off-by-one.json");
  writeFileSync(script, "{}\n");
  writeFileSync(mock, "{}\n");
  const manifest = aManifest("shop");
  const bytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
  const manifestPath = join(home, "cimedic.json");
  writeFileSync(manifestPath, bytes);
  const repoReal = realpathSync(repo);
  const homeReal = realpathSync(home);
  const result = resolveTrustedTarget(aTargetRequest(), bytes, aLockEntry("shop", createHash("sha256").update(bytes).digest("hex")), {
    repoRoot: repoReal,
    fixturesRoot: realpathSync(join(repo, "fixtures")),
    manifest: fileFact(manifestPath),
    refs: {
      "scripts/off-by-one.json": fileFact(script),
      "mocks/off-by-one.json": fileFact(mock),
    },
  });
  expect(homeReal.endsWith("/fixtures/shop")).toBe(true);
  expect(result.origin).not.toBe("fixture");
  expect(result.code).toBe("manifest_untrusted");
});

it("rejects a no-text fixture even when the lock names its trees and extra files exist", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const root = tmp("r5-trust-ok");
  const repo = join(root, "repo");
  const home = join(repo, "fixtures", "shop");
  const refs = aFixtureRefs();
  for (const [rel, text] of Object.entries(refs)) {
    const abs = join(home, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text);
  }
  const bytes = Buffer.from(`${JSON.stringify(aManifest("shop"))}\n`);
  const manifestPath = join(home, "cimedic.json");
  writeFileSync(manifestPath, bytes);
  const built: Record<string, Fact> = {};
  for (const rel of Object.keys(refs)) built[rel] = fileFact(join(home, rel));
  const lock = aLockEntry("shop", createHash("sha256").update(bytes).digest("hex"));
  expect(lock.scenarios[0]?.trusted_trees.length).toBeGreaterThan(0);
  expect(Object.keys(built).length).toBeGreaterThan(2);
  const result = resolveTrustedTarget(aTargetRequest(), bytes, lock, {
    repoRoot: realpathSync(repo),
    fixturesRoot: realpathSync(join(repo, "fixtures")),
    manifest: fileFact(manifestPath),
    refs: built,
  });
  expect(result.origin).not.toBe("fixture");
  expect(result.code).toBe("manifest_untrusted");
});

it("rejects a mock with no mode and an unrelated file counted as a patch", async () => {
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const root = tmp("r5-trust-mode");
  const repo = join(root, "repo");
  const home = join(repo, "fixtures", "shop");
  mkdirSync(join(home, "scripts"), { recursive: true });
  mkdirSync(join(home, "mocks"), { recursive: true });
  mkdirSync(join(home, "notes"), { recursive: true });
  const script = join(home, "scripts/off-by-one.json");
  const mock = join(home, "mocks/off-by-one.json");
  const extra = join(home, "notes/extra.txt");
  writeFileSync(script, "{}\n");
  writeFileSync(mock, "{}\n");
  writeFileSync(extra, "not a patch\n");
  const bytes = Buffer.from(`${JSON.stringify(aManifest("shop"))}\n`);
  const manifestPath = join(home, "cimedic.json");
  writeFileSync(manifestPath, bytes);
  const lock = aLockEntry("shop", createHash("sha256").update(bytes).digest("hex"));
  const facts = {
    repoRoot: realpathSync(repo),
    fixturesRoot: realpathSync(join(repo, "fixtures")),
    manifest: fileFact(manifestPath),
    refs: {
      "scripts/off-by-one.json": fileFact(script),
      "mocks/off-by-one.json": fileFact(mock, "{}"),
      "notes/extra.txt": fileFact(extra),
    },
  };
  const empty = resolveTrustedTarget(aTargetRequest(), bytes, lock, facts);
  expect(empty.code).toBe("manifest_untrusted");
  const hang = resolveTrustedTarget(aTargetRequest(), bytes, lock, {
    ...facts,
    refs: {
      "scripts/off-by-one.json": fileFact(script),
      "mocks/off-by-one.json": fileFact(mock, JSON.stringify({ mode: "hang" })),
    },
  });
  expect(hang.code).toBe("manifest_untrusted");
});

it("gathers fixture facts from regular files and refuses a symlinked mock", async () => {
  const gatherFixtureFacts = await importOrFail<
    (input: { repoRoot: string; manifestPath: string }) => {
      repoRoot: string;
      fixturesRoot: string;
      manifest: Fact & { text?: string };
      refs: Record<string, Fact & { text?: string }>;
    }
  >("src/shared-kernel/workcopy/read.ts", "gatherFixtureFacts");
  const resolveTrustedTarget = await importOrFail<Resolve>(KERNEL, "resolveTrustedTarget");
  const source = await import("node:fs").then((fs) => fs.readFileSync(repoPath("src/shared-kernel/contracts/trusted.ts"), "utf8"));
  expect(source.includes("node:fs")).toBe(false);
  expect(source.includes("from \"fs\"")).toBe(false);

  const root = tmp("r5-gather");
  const repo = join(root, "repo");
  const home = join(repo, "fixtures", "shop");
  const refs = aFixtureRefs();
  for (const [rel, text] of Object.entries(refs)) {
    const abs = join(home, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text);
  }
  const bytes = Buffer.from(`${JSON.stringify(aManifest("shop"))}\n`);
  const manifestPath = join(home, "cimedic.json");
  writeFileSync(manifestPath, bytes);
  const repoReal = realpathSync(repo);
  const facts = gatherFixtureFacts({ repoRoot: repoReal, manifestPath });
  const result = resolveTrustedTarget(
    aTargetRequest(),
    bytes,
    aLockEntry("shop", createHash("sha256").update(bytes).digest("hex")),
    facts,
  );
  expect(result.code, JSON.stringify(result)).toBeUndefined();
  expect(result.origin).toBe("fixture");

  const outside = join(root, "outside.json");
  writeFileSync(outside, refs["mocks/off-by-one.json"] ?? "{}\n");
  const linkedHome = join(repo, "fixtures", "linked");
  mkdirSync(join(linkedHome, "scripts"), { recursive: true });
  mkdirSync(join(linkedHome, "mocks"), { recursive: true });
  mkdirSync(join(linkedHome, "patches"), { recursive: true });
  writeFileSync(join(linkedHome, "scripts/off-by-one.json"), refs["scripts/off-by-one.json"] ?? "{}\n");
  writeFileSync(join(linkedHome, "patches/off-by-one.diff"), refs["patches/off-by-one.diff"] ?? "diff\n");
  symlinkSync(outside, join(linkedHome, "mocks/off-by-one.json"));
  const linkedManifest = aManifest("linked");
  const linkedBytes = Buffer.from(`${JSON.stringify(linkedManifest)}\n`);
  const linkedPath = join(linkedHome, "cimedic.json");
  writeFileSync(linkedPath, linkedBytes);
  const linkedFacts = gatherFixtureFacts({ repoRoot: repoReal, manifestPath: linkedPath });
  expect(linkedFacts.refs["mocks/off-by-one.json"]?.isSymlink).toBe(true);
  expect(linkedFacts.refs["mocks/off-by-one.json"]?.isFile).toBe(false);
  const refused = resolveTrustedTarget(
    aTargetRequest(),
    linkedBytes,
    aLockEntry("linked", createHash("sha256").update(linkedBytes).digest("hex")),
    linkedFacts,
  );
  expect(refused.origin).not.toBe("fixture");
  expect(refused.code).toBe("manifest_untrusted");
});

it("does not gather facts when a scenario mock or script cannot be read", async () => {
  const gatherFixtureFacts = await importOrFail<
    (input: { repoRoot: string; manifestPath: string }) => { refs: Record<string, Fact> } | undefined
  >("src/shared-kernel/workcopy/read.ts", "gatherFixtureFacts");
  const root = tmp("r5-gather-unread");
  const repo = join(root, "repo");
  const home = join(repo, "fixtures", "shop");
  const refs = aFixtureRefs();
  for (const [rel, text] of Object.entries(refs)) {
    const abs = join(home, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text);
  }
  const bytes = Buffer.from(`${JSON.stringify(aManifest("shop"))}\n`);
  const manifestPath = join(home, "cimedic.json");
  writeFileSync(manifestPath, bytes);
  const repoReal = realpathSync(repo);
  const tooBig = (rel: string): void => {
    const fd = openSync(join(home, rel), "r+");
    try {
      ftruncateSync(fd, 32 * 1024 * 1024 + 1);
    } finally {
      closeSync(fd);
    }
  };
  tooBig("mocks/off-by-one.json");
  expect(gatherFixtureFacts({ repoRoot: repoReal, manifestPath })).toBeUndefined();
  writeFileSync(join(home, "mocks/off-by-one.json"), refs["mocks/off-by-one.json"] ?? "{}\n");
  tooBig("scripts/off-by-one.json");
  expect(gatherFixtureFacts({ repoRoot: repoReal, manifestPath })).toBeUndefined();
});
