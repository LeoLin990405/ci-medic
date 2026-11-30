// R3-1 Canon TDD tests for A1-#1/#2, A2-#1/#5:
// - fixtures/TRUSTED.lock and candidate lock outputs strictly conform to C1 contracts/trusted-lock.v1.schema.json.
// - writeStaticFixturesLock internally blocks direct TRUSTED.lock target, symlink file alias, symlink parent dir alias,
//   and hardlink (dev, ino) alias, leaving fixtures/TRUSTED.lock byte-identical.
// - Standalone resetFixture requires valid TRUSTED.lock, matching manifest_sha256, and valid 40-hex base_tree
//   BEFORE creating fixtures-work or invoking git (0 git calls).
import {
  cpSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resetFixture, validateTrustedLockDocument, writeStaticFixturesLock } from "../../../src/intake/index.js";
import { writeIssuedTrustedLock } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function makeRepoCopy(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cpSync(join(REPO_ROOT, "fixtures"), join(dir, "fixtures"), { recursive: true });
  cpSync(join(REPO_ROOT, "contracts"), join(dir, "contracts"), { recursive: true });
  return dir;
}

describe("R3-1 C1 trusted-lock schema, internal candidate-lock isolation, and standalone resetFixture lock gate", () => {
  it("A1-#2: shipped fixtures/TRUSTED.lock and writeStaticFixturesLock candidate strictly validate against C1 trusted-lock.v1.schema.json (with explicit R48-held empty expected opt-in)", () => {
    const rawLock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as Record<string, unknown>;
    const check = validateTrustedLockDocument(rawLock, { allowHeldEmptyExpected: true });
    expect(check.ok, check.ok ? "" : check.errors.join("; ")).toBe(true);
    expect(Array.isArray(rawLock["entries"])).toBe(true);
    expect("version" in rawLock).toBe(false);
    expect("fixtures" in rawLock).toBe(false);

    const repoCopy = makeRepoCopy("cimedic-r3-cand-schema-");
    try {
      writeStaticFixturesLock({ repoRoot: repoCopy });
      const cand = JSON.parse(readFileSync(join(repoCopy, "fixtures/TRUSTED.lock.candidate"), "utf8")) as Record<
        string,
        unknown
      >;
      const candCheck = validateTrustedLockDocument(cand, { allowHeldEmptyExpected: true });
      expect(candCheck.ok, candCheck.ok ? "" : candCheck.errors.join("; ")).toBe(true);
    } finally {
      rmSync(repoCopy, { recursive: true, force: true });
    }
  }, 60_000);

  it("A1-#1 / A2-#1: writeStaticFixturesLock internally rejects direct TRUSTED.lock, symlink file alias, symlink parent alias, and hardlink alias without altering TRUSTED.lock", () => {
    const repoCopy = makeRepoCopy("cimedic-r3-lock-iso-");
    const extraTmp = mkdtempSync(join(tmpdir(), "cimedic-r3-lock-alias-"));
    try {
      const runtimeLock = join(repoCopy, "fixtures/TRUSTED.lock");
      const beforeBytes = readFileSync(runtimeLock, "utf8");

      // Tamper manifest slightly so any accidental overwrite would change TRUSTED.lock bytes!
      const mPath = join(repoCopy, "fixtures/shop/cimedic.json");
      writeFileSync(mPath, `${readFileSync(mPath, "utf8")}\n`);

      // Case 1: Direct outPath === fixtures/TRUSTED.lock
      expect(() => writeStaticFixturesLock({ repoRoot: repoCopy, outPath: runtimeLock })).toThrow(
        /runtime.*TRUSTED\.lock|cannot overwrite|refus/i,
      );
      expect(readFileSync(runtimeLock, "utf8")).toBe(beforeBytes);

      // Case 2: Default candidate path is a symlink to fixtures/TRUSTED.lock
      const defaultCand = join(repoCopy, "fixtures/TRUSTED.lock.candidate");
      symlinkSync(runtimeLock, defaultCand);
      expect(() => writeStaticFixturesLock({ repoRoot: repoCopy })).toThrow(/symlink|cannot overwrite|refus/i);
      expect(readFileSync(runtimeLock, "utf8")).toBe(beforeBytes);
      unlinkSync(defaultCand);

      // Case 3: Symlink parent directory aliasing fixtures/ -> <aliasDir>/TRUSTED.lock
      const symDir = join(extraTmp, "fixtures-alias");
      symlinkSync(join(repoCopy, "fixtures"), symDir);
      expect(() => writeStaticFixturesLock({ repoRoot: repoCopy, outPath: join(symDir, "TRUSTED.lock") })).toThrow(
        /symlink|cannot overwrite|refus/i,
      );
      expect(readFileSync(runtimeLock, "utf8")).toBe(beforeBytes);

      // Case 4: Hardlink (same dev, ino) pointing to fixtures/TRUSTED.lock
      const hardAlias = join(repoCopy, "fixtures/TRUSTED.lock.hardlink");
      linkSync(runtimeLock, hardAlias);
      expect(() => writeStaticFixturesLock({ repoRoot: repoCopy, outPath: hardAlias })).toThrow(
        /alias|same file|cannot overwrite|refus/i,
      );
      expect(readFileSync(runtimeLock, "utf8")).toBe(beforeBytes);
    } finally {
      rmSync(repoCopy, { recursive: true, force: true });
      rmSync(extraTmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("A2-#5: standalone resetFixture rejects missing TRUSTED.lock, manifest_sha256 drift, and missing scenario BEFORE creating fixtures-work or invoking git", () => {
    const repoCopy = makeRepoCopy("cimedic-r3-reset-lock-");
    writeIssuedTrustedLock(join(repoCopy, "fixtures"));
    const dataBase = mkdtempSync(join(tmpdir(), "cimedic-r3-reset-data-"));
    try {
      const lockPath = join(repoCopy, "fixtures/TRUSTED.lock");
      const origLockText = readFileSync(lockPath, "utf8");

      // Case 1: Missing TRUSTED.lock -> throws, 0 git calls, no fixtures-work created
      unlinkSync(lockPath);
      const data1 = join(dataBase, "d1");
      let gitCalls1 = 0;
      expect(() =>
        resetFixture("shop", "off-by-one", {
          repoRoot: repoCopy,
          dataDir: data1,
          runGit: () => {
            gitCalls1 += 1;
            return { status: 0, stdout: "", stderr: "" };
          },
        }),
      ).toThrow(/TRUSTED\.lock/i);
      expect(gitCalls1).toBe(0);
      expect(existsSync(join(data1, "fixtures-work"))).toBe(false);

      // Case 2: manifest_sha256 drift in TRUSTED.lock -> throws, 0 git calls, no fixtures-work created
      writeFileSync(lockPath, origLockText);
      const mPath = join(repoCopy, "fixtures/shop/cimedic.json");
      const origManifest = readFileSync(mPath, "utf8");
      writeFileSync(mPath, `${origManifest}\n`);
      const data2 = join(dataBase, "d2");
      let gitCalls2 = 0;
      expect(() =>
        resetFixture("shop", "off-by-one", {
          repoRoot: repoCopy,
          dataDir: data2,
          runGit: () => {
            gitCalls2 += 1;
            return { status: 0, stdout: "", stderr: "" };
          },
        }),
      ).toThrow(/manifest_sha256|mismatch|untrusted/i);
      expect(gitCalls2).toBe(0);
      expect(existsSync(join(data2, "fixtures-work"))).toBe(false);
      writeFileSync(mPath, origManifest);

      // Case 3: TRUSTED.lock missing the requested scenario -> throws, 0 git calls, no fixtures-work created
      const parsed = JSON.parse(origLockText) as {
        entries?: Array<{ name: string; scenarios: Array<{ id: string }> }>;
        fixtures?: Array<{ name: string; scenarios: Array<{ id: string }> }>;
      };
      const list = parsed.entries ?? parsed.fixtures ?? [];
      const shop = list.find((f) => f.name === "shop")!;
      shop.scenarios = shop.scenarios.filter((s) => s.id !== "off-by-one");
      writeFileSync(lockPath, JSON.stringify(parsed, null, 2));

      const data3 = join(dataBase, "d3");
      let gitCalls3 = 0;
      expect(() =>
        resetFixture("shop", "off-by-one", {
          repoRoot: repoCopy,
          dataDir: data3,
          runGit: () => {
            gitCalls3 += 1;
            return { status: 0, stdout: "", stderr: "" };
          },
        }),
      ).toThrow(/base_tree|scenario|TRUSTED\.lock/i);
      expect(gitCalls3).toBe(0);
      expect(existsSync(join(data3, "fixtures-work"))).toBe(false);
    } finally {
      rmSync(repoCopy, { recursive: true, force: true });
      rmSync(dataBase, { recursive: true, force: true });
    }
  });
});
