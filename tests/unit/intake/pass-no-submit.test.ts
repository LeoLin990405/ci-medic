// INV-INT-1 (C7-INT-03a):
// When the acceptance command exits 0, local-ci prints "no failing tests: nothing to submit",
// exits 3, and submits zero Goals.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { CommandRunnerFactory, runLocalCi } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

describe("INV-INT-1 passing tests submit nothing", () => {
  it("C7-INT-03a: acceptance exit 0 returns exit 3 and submits 0 Goals", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-inv-int-1-"));
    let submitted = 0;
    let stderr = "";
    const runner = CommandRunnerFactory.create("fake", {
      run: async () => ({ status: "exited", exitCode: 0, output: "TAP version 13\n# pass 3\n# fail 0\n" }),
    }).port;

    const exit = await runLocalCi(["--scenario", "off-by-one"], {
      repoRoot: getSharedIssuedFixtureRepoRoot(),
      env: { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test" },
      cwd: REPO_ROOT,
      runner,
      submitGoal: async () => {
        submitted += 1;
        return { created: true, goalId: "g_01JD00000000000000000000G1" };
      },
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });

    expect(exit).toBe(3);
    expect(stderr).toContain("no failing tests: nothing to submit");
    expect(submitted).toBe(0);
  }, 30_000);
});
