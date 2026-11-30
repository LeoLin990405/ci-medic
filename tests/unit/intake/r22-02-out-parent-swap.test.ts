// R22-02 Canon TDD test (A1 #3: C7-INT-05 output-file boundary, TOCTOU parent-dir swap):
// Replacing `parentDir` with a symlink to the moved (bystander) directory AFTER the temp file is
// created/fsynced but BEFORE the final `renameSync` MUST abort cleanly without publishing any
// output into the bystander dir. Fault injection sits at the node:fs dependency boundary:
// the `fsyncSync` wrapper performs the swap exactly when the `.cimedic-prepare-*` temp fd is synced.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CommandRunnerFactory, runLocalCi } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const swapState = vi.hoisted(() => ({
  armed: false,
  parentDir: "",
  movedDir: "",
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    default: actual,
    fsyncSync: (fd: number): void => {
      if (swapState.armed) {
        try {
          const st = actual.fstatSync(fd);
          if (st.isFile()) {
            for (const name of actual.readdirSync(swapState.parentDir)) {
              if (!name.startsWith(".cimedic-prepare-")) continue;
              const tst = actual.lstatSync(`${swapState.parentDir}/${name}`);
              // R24-02: the synced temp file may sit directly in parentDir (legacy) or as `payload`
              // inside a private mode-0o700 staging directory; match either layout by (dev, ino).
              let matched = tst.isFile() && tst.dev === st.dev && tst.ino === st.ino;
              if (!matched && tst.isDirectory()) {
                try {
                  const pst = actual.lstatSync(`${swapState.parentDir}/${name}/payload`);
                  matched = pst.dev === st.dev && pst.ino === st.ino;
                } catch {
                  matched = false;
                }
              }
              if (matched) {
                swapState.armed = false;
                // Swap parentDir -> movedDir, then point parentDir at the moved dir via symlink.
                actual.renameSync(swapState.parentDir, swapState.movedDir);
                actual.symlinkSync(swapState.movedDir, swapState.parentDir);
                break;
              }
            }
          }
        } catch {
          // Injection is best-effort; a missed swap simply leaves the normal path under test.
        }
      }
      actual.fsyncSync(fd);
    },
  };
});

describe("R22-02 --prepare-only --out pinned parentDir identity across temp-create and rename", () => {
  it("A1 #3: parentDir swapped to a symlink/bystander dir before rename aborts cleanly with 0 published bytes in the bystander", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r22-02-swap-"));
    const dataDir = join(tmp, "data");
    const outParent = join(tmp, "out-parent");
    const movedDir = join(tmp, "out-parent-moved");
    mkdirSync(outParent, { recursive: true });
    const outFile = join(outParent, "prepared.json");

    swapState.parentDir = outParent;
    swapState.movedDir = movedDir;
    swapState.armed = true;
    let stderr = "";
    try {
      const exit = await runLocalCi(
        ["--fixture", "shop", "--scenario", "off-by-one", "--prepare-only", "--out", outFile],
        {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          env: { CIMEDIC_DATA_DIR: dataDir },
          cwd: tmp,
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
      expect(exit, `swapped parentDir must abort the --out publish; stderr=${stderr}`).not.toBe(0);
      expect(stderr.toLowerCase()).toContain("symlink");
      expect(existsSync(outFile), "no output may be published through the swapped symlink").toBe(false);
      expect(existsSync(join(movedDir, "prepared.json")), "bystander dir must receive 0 published bytes").toBe(false);
      const movedEntries = existsSync(movedDir) ? readdirSync(movedDir) : [];
      expect(
        movedEntries.filter((n) => !n.startsWith(".cimedic-prepare-") && !n.startsWith(".publish-lock-")),
        "bystander dir may only hold the pre-swap orphaned temp file, never a published output",
      ).toEqual([]);
    } finally {
      swapState.armed = false;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});