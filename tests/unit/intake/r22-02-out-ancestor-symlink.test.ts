// R22-02 Canon TDD test (A1 #3: C7-INT-05 output-file boundary):
// `--prepare-only --out` routed through an UPPER-LEVEL symlink directory outside cwd and tmpdir()
// MUST fail closed (exit != 0) with 0 bytes written to the symlink target or any bystander dir.
// The external path is materialized under os.tmpdir() while tmpdir() itself is temporarily
// redirected to a sibling subdirectory, so pickSymlinkAnchor sees a genuinely external --out
// (pre-fix: anchor = dirname(absOut) -> only the leaf filename was checked).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CommandRunnerFactory, runLocalCi } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

describe("R22-02 --prepare-only --out full ancestor symlink rejection on external paths", () => {
  it("A1 #3: external --out through an upper-level symlink directory fails closed with 0 writes to the symlink target", async () => {
    // Resolve the shared issued repo BEFORE redirecting tmpdir() so its cache stays under the real tmpdir.
    const issuedRoot = getSharedIssuedFixtureRepoRoot();
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r22-02-ancestor-"));
    const fakeTmp = join(tmp, "fake-tmp");
    const cwdDir = join(tmp, "cwd");
    const upperReal = join(tmp, "upper-real");
    const upperLink = join(tmp, "upper-link");
    mkdirSync(fakeTmp, { recursive: true });
    mkdirSync(cwdDir, { recursive: true });
    mkdirSync(upperReal, { recursive: true });
    symlinkSync(upperReal, upperLink);
    const outFile = join(upperLink, "sub", "prepared.json");
    const dataDir = join(tmp, "data");

    const prevTmpdir = process.env["TMPDIR"];
    process.env["TMPDIR"] = fakeTmp;
    let stderr = "";
    try {
      const exit = await runLocalCi(
        ["--fixture", "shop", "--scenario", "off-by-one", "--prepare-only", "--out", outFile],
        {
          repoRoot: issuedRoot,
          env: { CIMEDIC_DATA_DIR: dataDir },
          cwd: cwdDir,
          runner: CommandRunnerFactory.create("fake", {
            run: async () => ({ status: "exited", exitCode: 1, output: "# fail 1\n" }),
          }).port,
          submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
          stdout: () => {},
          stderr: (s) => {
            stderr += s;
          },
        },
      );
      expect(exit, `external symlinked --out must fail closed; stderr=${stderr}`).not.toBe(0);
      expect(stderr.toLowerCase()).toContain("symlink");
      expect(existsSync(outFile), "no output file may appear through the symlink").toBe(false);
      expect(existsSync(join(upperReal, "sub")), "no directory may be created inside the symlink target").toBe(false);
      expect(readdirSync(upperReal), "0 bytes written to the symlink target / bystander dir").toEqual([]);
    } finally {
      if (prevTmpdir === undefined) {
        delete process.env["TMPDIR"];
      } else {
        process.env["TMPDIR"] = prevTmpdir;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});