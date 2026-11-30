// R1-4 RED/GREEN tests: local-ci canonical root check before scanning, single-segment --fixture validation,
// O_NOFOLLOW + fstatSync same-fd regular-file reads, atomic 0600 --out refusing symlinks,
// and complete C1 SecretProvider redaction (including DATABASE_URL / MIGRATION_DATABASE_URL).
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { createSecretProvider } from "../../../src/infra/index.js";
import { CommandRunnerFactory, runLocalCi } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

describe("R1-4 local-ci path safety, O_NOFOLLOW, atomic 0600 --out, and complete C1 secret redaction", () => {
  it("refuses external CIMEDIC_FIXTURES_ROOT with exit 4 BEFORE opening any file inside it", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r1-ext-root-"));
    const extRoot = join(tmp, "external-fixtures");
    const dataDir = join(tmp, "data");
    mkdirSync(join(extRoot, "shop"), { recursive: true });
    const unreadableManifest = join(extRoot, "shop", "cimedic.json");
    writeFileSync(unreadableManifest, '{"name":"shop","scenarios":[]}');
    chmodSync(unreadableManifest, 0o000);

    try {
      let stderr = "";
      const exit = await runLocalCi(["--scenario", "off-by-one"], {
        repoRoot: REPO_ROOT,
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_FIXTURES_ROOT: extRoot },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake").port,
        submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
        stdout: () => {},
        stderr: (s) => {
          stderr += s;
        },
      });
      expect(exit).toBe(4);
      expect(stderr).toContain("manifest_untrusted");
    } finally {
      chmodSync(unreadableManifest, 0o600);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects traversal and multi-segment --fixture values with exit 2", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r1-fix-seg-"));
    const dataDir = join(tmp, "data");
    try {
      for (const badFixture of ["../fixtures/shop", "shop/sub", "..", "shop\\x", "UPPER"]) {
        let stderr = "";
        let submitted = 0;
        const exit = await runLocalCi(["--fixture", badFixture, "--scenario", "off-by-one"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          env: { CIMEDIC_DATA_DIR: dataDir },
          cwd: tmp,
          runner: CommandRunnerFactory.create("fake").port,
          submitGoal: async () => {
            submitted += 1;
            return { created: true, goalId: "g_01JD00000000000000000000G1" };
          },
          stdout: () => {},
          stderr: (s) => {
            stderr += s;
          },
        });
        expect(exit, `expected exit 2 for --fixture ${badFixture}`).toBe(2);
        expect(stderr.toLowerCase()).toContain("fixture");
        expect(submitted).toBe(0);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("never opens symlinked cimedic.json targets (O_NOFOLLOW) and exits 4 manifest_untrusted", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r1-sym-manifest-"));
    const fakeRepo = join(tmp, "repo");
    const dataDir = join(tmp, "data");
    cpSync(join(REPO_ROOT, "fixtures"), join(fakeRepo, "fixtures"), { recursive: true });
    const secretTarget = join(tmp, "unreadable-target.json");
    writeFileSync(secretTarget, '{"secret":true}');
    chmodSync(secretTarget, 0o000);
    rmSync(join(fakeRepo, "fixtures/shop/cimedic.json"));
    symlinkSync(secretTarget, join(fakeRepo, "fixtures/shop/cimedic.json"));

    try {
      let stderr = "";
      const exit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: fakeRepo,
        env: { CIMEDIC_DATA_DIR: dataDir },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake").port,
        submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
        stdout: () => {},
        stderr: (s) => {
          stderr += s;
        },
      });
      expect(exit).toBe(4);
      expect(stderr).toContain("manifest_untrusted");
    } finally {
      chmodSync(secretTarget, 0o600);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("--prepare-only --out refuses symlink targets and atomically replaces existing loose-mode files with 0600", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r1-out-0600-"));
    const dataDir = join(tmp, "data");
    try {
      // 1. Symlink target must be refused (exit 2) and target file untouched
      const victim = join(tmp, "victim.txt");
      writeFileSync(victim, "DO-NOT-TOUCH\n", { mode: 0o644 });
      const symOut = join(tmp, "out-link.json");
      symlinkSync(victim, symOut);

      let stderrSym = "";
      const exitSym = await runLocalCi(
        ["--fixture", "shop", "--scenario", "off-by-one", "--prepare-only", "--out", symOut],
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
            stderrSym += s;
          },
        },
      );
      expect(exitSym).toBe(2);
      expect(stderrSym.toLowerCase()).toContain("symlink");
      expect(readFileSync(victim, "utf8")).toBe("DO-NOT-TOUCH\n");

      // 2. Pre-existing 0644 file must be atomically replaced with mode 0600
      const existingOut = join(tmp, "existing.json");
      writeFileSync(existingOut, "old", { mode: 0o644 });
      chmodSync(existingOut, 0o644);
      expect(statSync(existingOut).mode & 0o777).toBe(0o644);

      const exitReplace = await runLocalCi(
        ["--fixture", "shop", "--scenario", "off-by-one", "--prepare-only", "--out", existingOut],
        {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          env: { CIMEDIC_DATA_DIR: dataDir },
          cwd: tmp,
          runner: CommandRunnerFactory.create("fake", {
            run: async () => ({ status: "exited", exitCode: 1, output: "# fail 1\n" }),
          }).port,
          submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
          stdout: () => {},
          stderr: () => {},
        },
      );
      expect(exitReplace).toBe(0);
      expect(statSync(existingOut).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("redacts the full C1 SecretProvider key set including DATABASE_URL and MIGRATION_DATABASE_URL", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r1-secrets-"));
    const dataDir = join(tmp, "data");
    // Use non-URL-regex secret values so redaction depends strictly on C1 SecretProvider + knownSecrets injection.
    const dbSecret = "db-opaque-secret-value-777777";
    const migSecret = "mig-opaque-secret-value-888888";
    const env = {
      CIMEDIC_DATA_DIR: dataDir,
      DATABASE_URL: dbSecret,
      MIGRATION_DATABASE_URL: migSecret,
      CIMEDIC_TOKEN_ADMIN: "adm-secret-value-999999",
    };

    try {
      let submittedBody: Record<string, unknown> | null = null;
      const exit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env,
        cwd: tmp,
        knownSecrets: [...createSecretProvider(env).allValues(), "extra-injected-secret-666666"],
        runner: CommandRunnerFactory.create("fake", {
          run: async () => ({
            status: "exited",
            exitCode: 1,
            output: `err db=${dbSecret}\nerr mig=${migSecret}\nerr extra=extra-injected-secret-666666\n# fail 1\n`,
          }),
        }).port,
        submitGoal: async (_key, body) => {
          submittedBody = body;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => {},
        stderr: () => {},
      } as Parameters<typeof runLocalCi>[1] & { knownSecrets: readonly string[] });

      expect(exit).toBe(0);
      expect(submittedBody).not.toBeNull();
      const serialized = JSON.stringify(submittedBody);
      expect(serialized).not.toContain(dbSecret);
      expect(serialized).not.toContain(migSecret);
      expect(serialized).not.toContain("extra-injected-secret-666666");

      // Even without explicit knownSecrets option, default env extraction covers all 7 C1 secret keys
      let submittedDefault: Record<string, unknown> | null = null;
      const exitDefault = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env,
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => ({
            status: "exited",
            exitCode: 1,
            output: `fallback db=${dbSecret}\nfallback mig=${migSecret}\n# fail 1\n`,
          }),
        }).port,
        submitGoal: async (_key, body) => {
          submittedDefault = body;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => {},
        stderr: () => {},
      });
      expect(exitDefault).toBe(0);
      expect(JSON.stringify(submittedDefault)).not.toContain(dbSecret);
      expect(JSON.stringify(submittedDefault)).not.toContain(migSecret);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
