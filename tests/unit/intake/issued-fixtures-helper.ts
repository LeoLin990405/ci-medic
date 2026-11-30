// Test-only helper that materializes a scratch fixtures/ repo with a strictly C1-valid,
// fully issued TRUSTED.lock (populating `expected` for every `base_tree` and `trusted_trees` entry)
// without modifying the protected repository `fixtures/TRUSTED.lock` (R7-05 / A1 C6 / A2 #5).
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(process.cwd());

interface LockScenarioShape {
  id: string;
  base_commit: string;
  base_tree: string;
  trusted_trees: string[];
  expected: Record<string, { ids_sha256: string; all_ok: boolean }>;
  [k: string]: unknown;
}

interface LockEntryShape {
  name: string;
  manifest_sha256: string;
  scenarios: LockScenarioShape[];
  [k: string]: unknown;
}

interface LockDocShape {
  entries: LockEntryShape[];
  [k: string]: unknown;
}

/**
 * Returns a strictly schema-valid copy of the shipped `fixtures/TRUSTED.lock` where every scenario's
 * `expected` map contains valid entries (`{ ids_sha256, all_ok }`) for `base_tree` and every `trusted_trees` hash.
 */
export function buildStrictlyIssuedLockDocument(rawLock?: unknown): LockDocShape {
  const base: LockDocShape =
    rawLock !== undefined
      ? (JSON.parse(JSON.stringify(rawLock)) as LockDocShape)
      : (JSON.parse(readFileSync(join(REPO_ROOT, "fixtures", "TRUSTED.lock"), "utf8")) as LockDocShape);

  for (const fx of base.entries) {
    for (const sc of fx.scenarios) {
      const nextExpected: Record<string, { ids_sha256: string; all_ok: boolean }> = {
        ...(sc.expected ?? {}),
      };
      const allTrees = [sc.base_tree, ...(sc.trusted_trees ?? [])];
      for (const tree of allTrees) {
        if (!nextExpected[tree]) {
          const isBase = tree === sc.base_tree;
          const idsSha = createHash("sha256").update(`${fx.name}/${sc.id}/${tree}`).digest("hex");
          nextExpected[tree] = { ids_sha256: idsSha, all_ok: !isBase };
        }
      }
      sc.expected = nextExpected;
    }
  }
  return base;
}

let cachedIssuedRepoRoot: string | null = null;

/**
 * Returns a per-worker cached temporary repo root containing copies of `fixtures/` and a strictly
 * issued `fixtures/TRUSTED.lock` passing C1 `trusted-lock.v1.schema.json` with `allowHeldEmptyExpected: false`.
 * Cleaned up automatically on process exit.
 */
export function getSharedIssuedFixtureRepoRoot(): string {
  if (cachedIssuedRepoRoot !== null) {
    return cachedIssuedRepoRoot;
  }
  const dir = mkdtempSync(join(tmpdir(), "cimedic-issued-repo-"));
  const fixturesDir = join(dir, "fixtures");
  mkdirSync(fixturesDir, { recursive: true });
  cpSync(join(REPO_ROOT, "fixtures"), fixturesDir, { recursive: true });
  const issuedLock = buildStrictlyIssuedLockDocument();
  writeFileSync(join(fixturesDir, "TRUSTED.lock"), `${JSON.stringify(issuedLock, null, 2)}\n`);
  cachedIssuedRepoRoot = dir;
  process.once("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error on exit
    }
  });
  return dir;
}

/**
 * Writes a strictly issued `TRUSTED.lock` inside a scratch `fixturesDir`.
 */
export function writeIssuedTrustedLock(fixturesDir: string, rawLock?: unknown): LockDocShape {
  const issued = buildStrictlyIssuedLockDocument(rawLock);
  writeFileSync(join(fixturesDir, "TRUSTED.lock"), `${JSON.stringify(issued, null, 2)}\n`);
  return issued;
}
