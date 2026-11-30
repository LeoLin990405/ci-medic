// R9-02 TDD regression tests (Auditor 2 #2 / Auditor 1 C1):
// 1. Canonical trusted system `git` resolver is shared across `scripts/fixtures-lock.mjs`,
//    `checkFixturesLock`, 2-arg public `resetFixture(name, scenario)`, `resolveTrustedGitBinary`,
//    and `applyFixturePatches` — shadowed `git` in caller PATH (process.env.PATH or options.pathEnv)
//    MUST execute 0 times.
// 2. Drifted `TRUSTED.lock` / `cimedic.json` inputs MUST be rejected BEFORE spawning `git`
//    (0 git executions on drifted lock/manifest inputs in both `checkFixturesLock` and `resetFixture`).
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyFixturePatches,
  checkFixturesLock,
  resetFixture,
  resolveTrustedGitBinary,
} from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

function writeShadowGit(dir: string, logPath: string, tag: string): string {
  const target = join(dir, "git");
  writeFileSync(
    target,
    `#!/bin/sh\necho "${tag}:$*" >> ${JSON.stringify(logPath)}\nexit 99\n`,
    { mode: 0o755 },
  );
  chmodSync(target, 0o755);
  return target;
}

describe("R9-02 shared canonical trusted git and drift pre-git rejection", () => {
  it("A2 #2 / A1 C1: shadowed git in caller PATH executes 0 times across 2-arg resetFixture, fixtures:lock --check, resolveTrustedGitBinary, and applyFixturePatches", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-02-shadow-git-"));
    const poisonBin = join(tmp, "poison-git-bin");
    const dataDir = join(tmp, "data");
    const shadowLog = join(tmp, "shadow-git.log");
    mkdirSync(poisonBin, { recursive: true, mode: 0o700 });
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const shadowGit = writeShadowGit(poisonBin, shadowLog, "SHADOW_GIT");

    const origPath = process.env["PATH"];
    const origFixturesRoot = process.env["CIMEDIC_FIXTURES_ROOT"];
    const origDataDir = process.env["CIMEDIC_DATA_DIR"];
    const poisonedPath = `${poisonBin}:${origPath ?? "/usr/bin:/bin"}`;
    const issuedRoot = getSharedIssuedFixtureRepoRoot();

    try {
      // 1. resolveTrustedGitBinary MUST ignore caller PATH and return canonical system git
      const resolved = resolveTrustedGitBinary(poisonedPath);
      expect(resolved).not.toBe(shadowGit);
      expect(resolved).not.toBe(realpathSync(shadowGit));
      expect(resolved.startsWith(poisonBin)).toBe(false);
      expect(resolved.startsWith(realpathSync(poisonBin))).toBe(false);

      // 2. Public 2-arg resetFixture(name, scenario) with poisoned process.env.PATH
      process.env["PATH"] = poisonedPath;
      process.env["CIMEDIC_FIXTURES_ROOT"] = join(issuedRoot, "fixtures");
      process.env["CIMEDIC_DATA_DIR"] = dataDir;
      const wc = resetFixture("shop", "off-by-one");
      expect(existsSync(wc.path)).toBe(true);
      expect(
        existsSync(shadowLog),
        `2-arg resetFixture ran shadow git: ${existsSync(shadowLog) ? readFileSync(shadowLog, "utf8") : ""}`,
      ).toBe(false);

      // 3. resetFixture with poisoned options.pathEnv
      const wc2 = resetFixture("shop", "off-by-one", {
        repoRoot: issuedRoot,
        dataDir,
        pathEnv: poisonedPath,
      });
      expect(existsSync(wc2.path)).toBe(true);
      expect(existsSync(shadowLog)).toBe(false);

      // 4. applyFixturePatches with poisoned options.pathEnv
      const workCopy = join(tmp, "patch-work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workCopy, { recursive: true });
      const steps = applyFixturePatches(workCopy, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: issuedRoot,
        pathEnv: poisonedPath,
      });
      expect(steps.length).toBe(1);
      expect(existsSync(shadowLog)).toBe(false);

      // 5. checkFixturesLock with poisoned options.pathEnv
      const checkRes = checkFixturesLock({
        repoRoot: REPO_ROOT,
        pathEnv: poisonedPath,
      });
      expect(checkRes.ok, checkRes.errors.join("; ")).toBe(true);
      expect(existsSync(shadowLog)).toBe(false);

      // 6. CLI `scripts/fixtures-lock.mjs --check` with poisoned PATH in child env
      const cliRes = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/fixtures-lock.mjs"), "--check"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: poisonedPath,
        },
      });
      expect(cliRes.status, `stdout=${cliRes.stdout} stderr=${cliRes.stderr}`).toBe(0);
      expect(
        existsSync(shadowLog),
        `scripts/fixtures-lock.mjs --check ran shadow git: ${existsSync(shadowLog) ? readFileSync(shadowLog, "utf8") : ""}`,
      ).toBe(false);
    } finally {
      if (origPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = origPath;
      if (origFixturesRoot === undefined) delete process.env["CIMEDIC_FIXTURES_ROOT"];
      else process.env["CIMEDIC_FIXTURES_ROOT"] = origFixturesRoot;
      if (origDataDir === undefined) delete process.env["CIMEDIC_DATA_DIR"];
      else process.env["CIMEDIC_DATA_DIR"] = origDataDir;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("A2 #2: drifted TRUSTED.lock / manifest inputs reject BEFORE spawning git (0 git executions)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-02-drift-noexec-"));
    const spyDir = join(tmp, "spy-git");
    const spyLog = join(tmp, "git-calls.log");
    mkdirSync(spyDir, { recursive: true, mode: 0o700 });

    const realGit = resolveTrustedGitBinary("/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin");
    const countingGit = join(spyDir, "git");
    writeFileSync(
      countingGit,
      `#!/bin/sh\necho "GIT:$*" >> ${JSON.stringify(spyLog)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
      { mode: 0o755 },
    );
    chmodSync(countingGit, 0o755);

    const readSpyCalls = (): number =>
      existsSync(spyLog)
        ? readFileSync(spyLog, "utf8")
            .split("\n")
            .filter((l) => l.trim().length > 0).length
        : 0;

    try {
      // (a) Manifest drift (manifest_sha256 mismatch) -> 0 git calls in checkFixturesLock
      const repoManDrift = join(tmp, "repo-manifest-drift");
      cpSync(join(REPO_ROOT, "fixtures"), join(repoManDrift, "fixtures"), { recursive: true });
      const mPath = join(repoManDrift, "fixtures/shop/cimedic.json");
      writeFileSync(mPath, `${readFileSync(mPath, "utf8")} `);

      const resMan = checkFixturesLock({
        repoRoot: repoManDrift,
        gitBin: countingGit,
      } as Parameters<typeof checkFixturesLock>[0] & { gitBin?: string });
      expect(resMan.ok).toBe(false);
      expect(resMan.errors.join("\n")).toContain("manifest_sha256 drift: shop");
      expect(readSpyCalls(), "manifest drift must execute 0 git calls").toBe(0);

      // (b) Corrupt TRUSTED.lock JSON -> 0 git calls in checkFixturesLock
      const repoBadLock = join(tmp, "repo-bad-lock");
      cpSync(join(REPO_ROOT, "fixtures"), join(repoBadLock, "fixtures"), { recursive: true });
      writeFileSync(join(repoBadLock, "fixtures/TRUSTED.lock"), "{corrupt-json");
      const resBadLock = checkFixturesLock({
        repoRoot: repoBadLock,
        gitBin: countingGit,
      } as Parameters<typeof checkFixturesLock>[0] & { gitBin?: string });
      expect(resBadLock.ok).toBe(false);
      expect(readSpyCalls(), "corrupt TRUSTED.lock must execute 0 git calls").toBe(0);

      // (c) Extra ghost fixture in TRUSTED.lock -> 0 git calls in checkFixturesLock
      const repoExtraFx = join(tmp, "repo-extra-fx");
      cpSync(join(REPO_ROOT, "fixtures"), join(repoExtraFx, "fixtures"), { recursive: true });
      const lockObj = JSON.parse(readFileSync(join(repoExtraFx, "fixtures/TRUSTED.lock"), "utf8")) as {
        entries: Array<Record<string, unknown>>;
      };
      lockObj.entries.push({ name: "ghost-fx", manifest_sha256: "0".repeat(64), scenarios: [] });
      writeFileSync(join(repoExtraFx, "fixtures/TRUSTED.lock"), JSON.stringify(lockObj, null, 2));
      const resExtra = checkFixturesLock({
        repoRoot: repoExtraFx,
        gitBin: countingGit,
      } as Parameters<typeof checkFixturesLock>[0] & { gitBin?: string });
      expect(resExtra.ok).toBe(false);
      expect(resExtra.errors.join("\n")).toContain("extra fixture in lock: ghost-fx");
      expect(readSpyCalls(), "extra fixture drift must execute 0 git calls").toBe(0);

      // (d) Manifest drift on resetFixture -> throws before spawning git (0 git calls)
      const issuedDrift = join(tmp, "issued-drift");
      cpSync(join(getSharedIssuedFixtureRepoRoot(), "fixtures"), join(issuedDrift, "fixtures"), { recursive: true });
      const imPath = join(issuedDrift, "fixtures/shop/cimedic.json");
      writeFileSync(imPath, `${readFileSync(imPath, "utf8")} `);
      expect(() =>
        resetFixture("shop", "off-by-one", {
          repoRoot: issuedDrift,
          dataDir: join(tmp, "reset-data"),
          gitBin: countingGit,
        } as Parameters<typeof resetFixture>[2] & { gitBin?: string }),
      ).toThrow(/manifest_sha256 mismatch/);
      expect(readSpyCalls(), "resetFixture manifest drift must execute 0 git calls").toBe(0);

      // (e) Positive control: valid repo DOES invoke countingGit via gitBin (> 0 git calls), proving spy is live
      const resClean = checkFixturesLock({
        repoRoot: REPO_ROOT,
        gitBin: countingGit,
      } as Parameters<typeof checkFixturesLock>[0] & { gitBin?: string });
      expect(resClean.ok, resClean.errors.join("; ")).toBe(true);
      expect(readSpyCalls(), "positive control: valid repo must invoke injected test gitBin").toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
