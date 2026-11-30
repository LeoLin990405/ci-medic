// INV-INT-2 (C7-INT-01a/b, mutation #11):
// Untrusted / external / drifted targets or sandbox.container=true exit 4 with zero resets,
// zero command executions, and zero submitted Goals; input errors exit 2 with zero side effects.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { CommandRunnerFactory, runLocalCi } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot, writeIssuedTrustedLock } from "./issued-fixtures-helper.js";

function hasAnyWorkDir(dataDir: string): boolean {
  const workRoot = join(dataDir, "fixtures-work");
  if (!existsSync(workRoot)) return false;
  const walk = (d: string): boolean => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (walk(p)) return true;
    }
    return d !== workRoot;
  };
  try {
    return readdirSync(workRoot).length > 0;
  } catch {
    return false;
  }
}

describe("INV-INT-2 external targets have zero host side effects", () => {
  it("C7-INT-01a: refuses --repo, outside-root, symlink-manifest, drifted-manifest, and container-flag with exit 4 and 0 side effects", async () => {
    const baseTmp = mkdtempSync(join(tmpdir(), "c7-inv-int-2-"));
    const runWith = async (args: string[], opts: { repoRoot?: string; fixturesRoot?: string; containerFlag?: boolean } = {}) => {
      const dataDir = mkdtempSync(join(baseTmp, "data-"));
      let execCalls = 0;
      let submitCalls = 0;
      let stderr = "";
      const runner = CommandRunnerFactory.create("fake", {
        run: async () => {
          execCalls += 1;
          return { status: "exited", exitCode: 1, output: "# fail 1\n" };
        },
      }).port;
      const exit = await runLocalCi(args, {
        repoRoot: opts.repoRoot ?? getSharedIssuedFixtureRepoRoot(),
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          ...(opts.fixturesRoot ? { CIMEDIC_FIXTURES_ROOT: opts.fixturesRoot } : {}),
          ...(opts.containerFlag ? { CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" } : {}),
        },
        cwd: REPO_ROOT,
        runner,
        submitGoal: async () => {
          submitCalls += 1;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => {},
        stderr: (s) => {
          stderr += s;
        },
      });
      return { exit, stderr, execCalls, submitCalls, createdWorkDir: hasAnyWorkDir(dataDir) };
    };

    // 1. --repo untrusted path -> manifest_untrusted
    const externalRepo = join(baseTmp, "trap-repo");
    mkdirSync(externalRepo, { recursive: true });
    const rRepo = await runWith(["--repo", externalRepo]);
    expect(rRepo.exit).toBe(4);
    expect(rRepo.stderr).toContain("container sandbox required");
    expect(rRepo.stderr).toContain("manifest_untrusted");
    expect(rRepo.execCalls).toBe(0);
    expect(rRepo.submitCalls).toBe(0);
    expect(rRepo.createdWorkDir).toBe(false);

    // 2. outside-root (mutation #11: CIMEDIC_FIXTURES_ROOT outside repoRoot/fixtures)
    const outsideFixtures = join(baseTmp, "outside-fixtures");
    cpSync(join(REPO_ROOT, "fixtures"), outsideFixtures, { recursive: true });
    const rOutside = await runWith(["--scenario", "off-by-one"], { fixturesRoot: outsideFixtures });
    expect(rOutside.exit).toBe(4);
    expect(rOutside.stderr).toContain("container sandbox required");
    expect(rOutside.stderr).toContain("manifest_untrusted");
    expect(rOutside.execCalls).toBe(0);
    expect(rOutside.createdWorkDir).toBe(false);

    // 3. symlink-manifest inside a fake repo copy
    const fakeRepoSym = join(baseTmp, "repo-sym");
    cpSync(join(REPO_ROOT, "fixtures"), join(fakeRepoSym, "fixtures"), { recursive: true });
    const realManifest = join(baseTmp, "real-cimedic.json");
    cpSync(join(fakeRepoSym, "fixtures/shop/cimedic.json"), realManifest);
    rmSync(join(fakeRepoSym, "fixtures/shop/cimedic.json"));
    symlinkSync(realManifest, join(fakeRepoSym, "fixtures/shop/cimedic.json"));
    const rSym = await runWith(["--scenario", "off-by-one"], { repoRoot: fakeRepoSym });
    expect(rSym.exit).toBe(4);
    expect(rSym.stderr).toContain("manifest_untrusted");
    expect(rSym.execCalls).toBe(0);
    expect(rSym.createdWorkDir).toBe(false);

    // 4. drifted-manifest
    const fakeRepoDrift = join(baseTmp, "repo-drift");
    cpSync(join(REPO_ROOT, "fixtures"), join(fakeRepoDrift, "fixtures"), { recursive: true });
    writeIssuedTrustedLock(join(fakeRepoDrift, "fixtures"));
    const mPath = join(fakeRepoDrift, "fixtures/shop/cimedic.json");
    writeFileSync(mPath, `${readFileSyncSafe(mPath)}\n`);
    const rDrift = await runWith(["--scenario", "off-by-one"], { repoRoot: fakeRepoDrift });
    expect(rDrift.exit).toBe(4);
    expect(rDrift.stderr).toContain("manifest_changed");
    expect(rDrift.execCalls).toBe(0);
    expect(rDrift.createdWorkDir).toBe(false);

    // 5. sandbox.container flag enabled
    const rFlag = await runWith(["--scenario", "off-by-one"], { containerFlag: true });
    expect(rFlag.exit).toBe(4);
    expect(rFlag.stderr).toContain("container sandbox required");
    expect(rFlag.stderr).toContain("container_required");
    expect(rFlag.execCalls).toBe(0);
    expect(rFlag.createdWorkDir).toBe(false);
  });

  it("C7-INT-01b: rejects invalid inputs with exit 2 and 0 side effects", async () => {
    const baseTmp = mkdtempSync(join(tmpdir(), "c7-inv-int-2b-"));
    const dataDir = join(baseTmp, "data");
    let execCalls = 0;
    const runner = CommandRunnerFactory.create("fake", {
      run: async () => {
        execCalls += 1;
        return { status: "exited", exitCode: 1, output: "" };
      },
    }).port;
    const invoke = async (args: string[], repoRoot = getSharedIssuedFixtureRepoRoot()) => {
      let stderr = "";
      const exit = await runLocalCi(args, {
        repoRoot,
        env: { CIMEDIC_DATA_DIR: dataDir },
        cwd: baseTmp,
        runner,
        submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
        stdout: () => {},
        stderr: (s) => {
          stderr += s;
        },
      });
      return { exit, stderr };
    };

    // both --scenario and --repo
    const rBoth = await invoke(["--scenario", "off-by-one", "--repo", baseTmp]);
    expect(rBoth.exit).toBe(2);
    expect(rBoth.stderr).toContain("use either --scenario or --repo");

    // unknown scenario
    const rUnk = await invoke(["--scenario", "nope"]);
    expect(rUnk.exit).toBe(2);
    expect(rUnk.stderr).toContain("unknown scenario nope");

    // bad-file: directory for --objective-file, > 1 MiB for --evidence-file, symlink for --worker-output-file
    const dirObj = join(baseTmp, "obj-dir");
    mkdirSync(dirObj);
    const rObj = await invoke(["--scenario", "off-by-one", "--objective-file", dirObj]);
    expect(rObj.exit).toBe(2);
    expect(rObj.stderr).toContain("objective file must be a regular file");

    const bigEv = join(baseTmp, "big.log");
    writeFileSync(bigEv, "x".repeat(1024 * 1024 + 5));
    const rEv = await invoke(["--scenario", "off-by-one", "--evidence-file", bigEv]);
    expect(rEv.exit).toBe(2);
    expect(rEv.stderr).toContain("evidence file too large");

    const realWo = join(baseTmp, "wo.txt");
    writeFileSync(realWo, "hi");
    const symWo = join(baseTmp, "wo.link");
    symlinkSync(realWo, symWo);
    const rWo = await invoke(["--scenario", "off-by-one", "--worker-output-file", symWo]);
    expect(rWo.exit).toBe(2);
    expect(rWo.stderr).toContain("worker output file must be a regular file");

    // schema error in manifest (../x/** in allowed_scope)
    const badRepo = join(baseTmp, "bad-manifest-repo");
    cpSync(join(REPO_ROOT, "fixtures"), join(badRepo, "fixtures"), { recursive: true });
    const badMPath = join(badRepo, "fixtures/shop/cimedic.json");
    const m = JSON.parse(readFileSyncSafe(badMPath)) as { allowed_scope: string[] };
    m.allowed_scope = ["../x/**"];
    writeFileSync(badMPath, JSON.stringify(m));
    const rSchema = await invoke(["--scenario", "off-by-one"], badRepo);
    expect(rSchema.exit).toBe(2);
    expect(rSchema.stderr).toContain("invalid fixture manifest");
    expect(rSchema.stderr).toContain("/allowed_scope/0");

    // ambiguous scenario across two fixtures without --fixture
    const ambRepo = join(baseTmp, "amb-repo");
    cpSync(join(REPO_ROOT, "fixtures"), join(ambRepo, "fixtures"), { recursive: true });
    const ledgerMPath = join(ambRepo, "fixtures/ledger/cimedic.json");
    const ledgerM = JSON.parse(readFileSyncSafe(ledgerMPath)) as { scenarios: Array<{ id: string }> };
    ledgerM.scenarios[0]!.id = "off-by-one";
    writeFileSync(ledgerMPath, JSON.stringify(ledgerM));
    const rAmb = await invoke(["--scenario", "off-by-one"], ambRepo);
    expect(rAmb.exit).toBe(2);
    expect(rAmb.stderr).toContain("scenario off-by-one is ambiguous, use --fixture");

    expect(execCalls).toBe(0);
  });
});

function readFileSyncSafe(p: string): string {
  return readFileSync(p, "utf8");
}
