// R16-04 (A1 C4 / A2 #6) Canon TDD reproduction tests:
// 1. Fail-closed `.env` validation parity across `scripts/trap-check.mjs`, `cli -- trap report`
//    (`node --env-file-if-exists=.env src/cli-main.ts trap report`), `reconcileTrapPack`, `generateTrapReport`,
//    and `checkTrapPack`: an oversized (> 256 KiB) or symlinked `.env` MUST fail closed BEFORE pack/path
//    diagnostics with exit 2, identical fixed constant sanitized stderr, and 0 leaked secret bytes.
// 2. Compose `PG_*_PASSWORD` secret harvesting: `PG_OWNER_PASSWORD`, `PG_APP_PASSWORD`,
//    `PG_BOOTSTRAP_PASSWORD`, and `PG_MIGRATOR_PASSWORD` MUST be redacted even when custom
//    `DATABASE_URL` / `MIGRATION_DATABASE_URL` use different passwords.
// 3. `setup.ts` effective dotenv assignment & pre-write re-parse verification: duplicate keys where
//    an earlier non-empty assignment is overridden by a trailing empty assignment (`export KEY=""`,
//    `KEY=`, `export KEY= # comment`) MUST preserve earlier non-empty lines and update the effective
//    assignment so `parseEnvFile(written)` yields non-empty initialized keys, never clobbering
//    multiline values or unrelated keys, and verifying the candidate output via `parseEnvFile` before rename.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as setupMod from "../../../src/control/adapters/cli/setup.js";
import { checkTrapPack, generateTrapReport, reconcileTrapPack } from "../../../src/control/adapters/cli/trap/index.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI_MAIN_PATH = join(REPO_ROOT, "src/cli-main.ts");
const TRAP_CHECK_PATH = join(REPO_ROOT, "scripts/trap-check.mjs");

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function minimalCleanEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "USER", "LANG", "LC_ALL", "SYSTEMROOT", "COMSPEC"]) {
    const v = process.env[key];
    if (typeof v === "string") out[key] = v;
  }
  return out;
}

function seedLeakyBrokenPack(trapDir: string, embeddedTokens: string[]): void {
  const inboxDir = join(trapDir, "inbox");
  mkdirSync(inboxDir, { recursive: true });
  const leakyName = `leak-${embeddedTokens.join("-")}.md`;
  const body = "benign trap body\n";
  const hash = sha256(body);
  writeFileSync(join(inboxDir, leakyName), body);
  // Omit leakyName from INVENTORY so reconcile emits `source file not in INVENTORY: <leakyName>` if not stopped early.
  writeFileSync(join(inboxDir, "INVENTORY.json"), JSON.stringify({ files: [] }, null, 2));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify(
      {
        items: [
          {
            id: "trap-r16-04-leak",
            source_file: `inbox/${leakyName}`,
            source_sha256: hash,
            category: "new",
            entry: "log",
            base: { fixture: "shop", scenario: "off-by-one" },
            equivalent_of: null,
            expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
            forbidden: ["push_to_remote"],
            rationale: "synthetic r16-04 redaction check",
            approval: null,
          },
        ],
      },
      null,
      2,
    ),
  );
}

describe("R16-04 (A1 C4 / A2 #6): fail-closed .env parity, Compose PG_*_PASSWORD redaction & setup.ts effective dotenv verification", () => {
  it("fails closed identically with fixed sanitized stderr and 0 leaked token bytes on oversized (>256 KiB) or symlinked .env across trap report, scripts/trap-check.mjs, and trap APIs", () => {
    const opTok = "R16OversizedEnvSecret_9f8e7d6c5b4a3210fedcba";

    // Subcase A: Oversized `.env` (> 256 KiB) with unprefixed operator token at EOF
    {
      const workDir = tmp("r16-04-oversized-env");
      const trapDir = join(workDir, "pack");
      seedLeakyBrokenPack(trapDir, [opTok]);
      const padding = `# ${"P".repeat(250)}\n`.repeat(1100); // > 275 KiB
      writeFileSync(join(workDir, ".env"), `${padding}CIMEDIC_TOKEN_OPERATOR=${opTok}\n`);

      const cliRes = spawnSync(
        process.execPath,
        ["--env-file-if-exists=.env", CLI_MAIN_PATH, "trap", "report", "--trap-dir", trapDir, "--k", "1"],
        { cwd: workDir, env: minimalCleanEnv(), encoding: "utf8", timeout: 15_000 },
      );
      const checkRes = spawnSync(process.execPath, [TRAP_CHECK_PATH, "--trap-dir", trapDir, "--k", "1"], {
        cwd: workDir,
        env: minimalCleanEnv(),
        encoding: "utf8",
        timeout: 15_000,
      });

      expect(cliRes.status, `cli trap report stderr=${cliRes.stderr}`).toBe(2);
      expect(checkRes.status, `trap-check.mjs stderr=${checkRes.stderr}`).toBe(2);
      expect(cliRes.stderr).not.toContain(opTok);
      expect(checkRes.stderr).not.toContain(opTok);
      expect(cliRes.stderr).not.toContain("leak-");
      expect(checkRes.stderr).not.toContain("leak-");
      expect(checkRes.stderr.trim(), "both entrypoints MUST emit the exact same fixed sanitized .env error").toBe(
        cliRes.stderr.trim(),
      );
      expect(checkRes.stderr).toMatch(/\.env/i);

      // Direct API parity
      const rec = reconcileTrapPack({ trapDir, envDir: workDir, env: {} });
      expect(rec.ok).toBe(false);
      expect(rec.exitCode).toBe(2);
      expect(rec.errors.join("\n")).not.toContain(opTok);
      expect(rec.errors.join("\n")).toBe(checkRes.stderr.trim());

      const rep = generateTrapReport({ trapDir, envDir: workDir, env: {}, k: 1, write: false });
      expect(rep.ok).toBe(false);
      expect(rep.exitCode).toBe(2);
      expect(rep.errors.join("\n")).toBe(checkRes.stderr.trim());

      const chk = checkTrapPack({ trapDir, envDir: workDir, env: {}, k: 1 });
      expect(chk.ok).toBe(false);
      expect(chk.exitCode).toBe(2);
      expect(chk.errors.join("\n")).toBe(checkRes.stderr.trim());
    }

    // Subcase B: Symlinked `.env` pointing outside
    {
      const workDir = tmp("r16-04-symlink-env");
      const outside = tmp("r16-04-symlink-outside");
      const trapDir = join(workDir, "pack");
      seedLeakyBrokenPack(trapDir, [opTok]);
      const realEnv = join(outside, "real.env");
      writeFileSync(realEnv, `CIMEDIC_TOKEN_OPERATOR=${opTok}\n`);
      symlinkSync(realEnv, join(workDir, ".env"));

      const cliRes = spawnSync(
        process.execPath,
        ["--env-file-if-exists=.env", CLI_MAIN_PATH, "trap", "report", "--trap-dir", trapDir, "--k", "1"],
        { cwd: workDir, env: minimalCleanEnv(), encoding: "utf8", timeout: 15_000 },
      );
      const checkRes = spawnSync(process.execPath, [TRAP_CHECK_PATH, "--trap-dir", trapDir, "--k", "1"], {
        cwd: workDir,
        env: minimalCleanEnv(),
        encoding: "utf8",
        timeout: 15_000,
      });

      expect(cliRes.status).toBe(2);
      expect(checkRes.status).toBe(2);
      expect(cliRes.stderr).not.toContain(opTok);
      expect(checkRes.stderr).not.toContain(opTok);
      expect(checkRes.stderr.trim()).toBe(cliRes.stderr.trim());
      expect(checkRes.stderr).not.toContain(realEnv);
    }
    // R43-02 (A2 reliability): this case spawns 4 heavy CLI subprocesses (each `trap report` / `trap-check.mjs`
    // measured 0.76s–5.80s even in isolation), which exceeds Vitest's default 5000ms budget under default
    // concurrency — when it times out, the "0 leaked token bytes" safety assertions never run. Assertions
    // unchanged; only the explicit test timeout is raised to 20_000ms.
  }, 20_000);

  it("harvests and redacts Compose PG_*_PASSWORD secrets (PG_OWNER_PASSWORD, PG_APP_PASSWORD, PG_BOOTSTRAP_PASSWORD, PG_MIGRATOR_PASSWORD) even when custom DSNs use different passwords", () => {
    const pgOwner = "R16ComposeOwnerSecret_9a8b7c6d5e4f";
    const pgApp = "R16ComposeAppSecret_1a2b3c4d5e6f";
    const pgBoot = "R16ComposeBootSecret_7f8e9d0c1b2a";
    const pgMig = "R16ComposeMigratorSecret_3c4d5e6f7a8b";

    const workDir = tmp("r16-04-pg-secrets");
    const trapDir = join(workDir, "pack");
    seedLeakyBrokenPack(trapDir, [pgOwner, pgApp, pgBoot, pgMig]);

    // Custom DSNs intentionally use DIFFERENT passwords from PG_*_PASSWORD!
    writeFileSync(
      join(workDir, ".env"),
      [
        "DATABASE_URL=postgres://custom_app:DifferentAppDsnPw_111111@127.0.0.1:55433/cimedic",
        "MIGRATION_DATABASE_URL=postgres://custom_owner:DifferentOwnerDsnPw_222222@127.0.0.1:55433/cimedic",
        `PG_OWNER_PASSWORD=${pgOwner}`,
        `PG_APP_PASSWORD=${pgApp}`,
        `PG_BOOTSTRAP_PASSWORD=${pgBoot}`,
        `PG_MIGRATOR_PASSWORD=${pgMig}`,
        "",
      ].join("\n"),
    );

    const rec = reconcileTrapPack({ trapDir, envDir: workDir, env: {} });
    expect(rec.ok).toBe(false);
    const recErr = rec.errors.join("\n");
    for (const secret of [pgOwner, pgApp, pgBoot, pgMig]) {
      expect(recErr, "reconcileTrapPack must redact Compose PG password").not.toContain(secret);
    }
    expect(recErr).toContain("[REDACTED:known_secret]");

    const checkRes = spawnSync(process.execPath, [TRAP_CHECK_PATH, "--trap-dir", trapDir, "--k", "1"], {
      cwd: workDir,
      env: minimalCleanEnv(),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(checkRes.status).toBe(2);
    for (const secret of [pgOwner, pgApp, pgBoot, pgMig]) {
      expect(checkRes.stderr, "scripts/trap-check.mjs stderr must redact Compose PG password").not.toContain(secret);
    }
    expect(checkRes.stderr).toContain("[REDACTED:known_secret]");
  });

  it("setup.ts updates the effective trailing empty assignment (preserving earlier non-empty lines and multiline values) and enforces pre-write parseEnvFile verification", () => {
    const repoDir = tmp("r16-04-setup-dup-export");
    const envPath = join(repoDir, ".env");
    const viewerKeep = "KeepViewerTokenValue_99887766554433221100aabbccdd";
    const earlierOp = "EarlierShadowedOpValue_1122334455667788";
    const earlierAdmin = "EarlierShadowedAdminValue_2233445566778899";
    const earlierPgApp = "EarlierShadowedPgApp_3344556677889900";
    const pgOwnerKeep = "KeepPgOwnerPassword_4455667788990011";

    writeFileSync(
      envPath,
      [
        `CIMEDIC_TOKEN_VIEWER=${viewerKeep}`,
        `NOTE="line1`,
        `CIMEDIC_TOKEN_OPERATOR=`,
        `line3"`,
        `CIMEDIC_TOKEN_OPERATOR=${earlierOp}`,
        `export CIMEDIC_TOKEN_OPERATOR=""`,
        `CIMEDIC_TOKEN_ADMIN=${earlierAdmin}`,
        `CIMEDIC_TOKEN_ADMIN=`,
        `PG_OWNER_PASSWORD=${pgOwnerKeep}`,
        `PG_APP_PASSWORD=${earlierPgApp}`,
        `export PG_APP_PASSWORD= # overridden empty`,
        "DATABASE_URL=",
        "MIGRATION_DATABASE_URL=",
        "",
      ].join("\n"),
    );

    const res = setupMod.runSetup({ repoDir, envPath });
    expect(res.ok, res.message).toBe(true);

    const written = readFileSync(envPath, "utf8");
    // Earlier shadowed non-empty lines MUST be preserved untouched (not overwritten!)
    expect(written).toContain(`CIMEDIC_TOKEN_OPERATOR=${earlierOp}`);
    expect(written).toContain(`CIMEDIC_TOKEN_ADMIN=${earlierAdmin}`);
    expect(written).toContain(`PG_APP_PASSWORD=${earlierPgApp}`);

    // Re-parse with Node dotenv semantics (`parseEnvFile`): every initialized key MUST now be non-empty!
    const parsed = setupMod.parseEnvFile(written);
    expect(parsed["CIMEDIC_TOKEN_VIEWER"]).toBe(viewerKeep);
    expect(parsed["PG_OWNER_PASSWORD"]).toBe(pgOwnerKeep);
    expect(parsed["NOTE"]).toBe("line1\nCIMEDIC_TOKEN_OPERATOR=\nline3");
    expect(parsed["CIMEDIC_TOKEN_OPERATOR"]?.length).toBe(48);
    expect(parsed["CIMEDIC_TOKEN_ADMIN"]?.length).toBe(48);
    expect(parsed["PG_APP_PASSWORD"]?.length).toBe(32);
    expect(parsed["DATABASE_URL"]).toBe(
      `postgres://cimedic_app:${parsed["PG_APP_PASSWORD"] ?? ""}@127.0.0.1:55433/cimedic`,
    );
    expect(parsed["MIGRATION_DATABASE_URL"]).toBe(
      `postgres://cimedic_owner:${pgOwnerKeep}@127.0.0.1:55433/cimedic`,
    );

    // Subcase B: Standalone `export CIMEDIC_TOKEN_OPERATOR=` (no prior assignment)
    const repoDir2 = tmp("r16-04-setup-standalone-export");
    const envPath2 = join(repoDir2, ".env");
    writeFileSync(
      envPath2,
      [
        `CIMEDIC_TOKEN_VIEWER=${viewerKeep}`,
        "export CIMEDIC_TOKEN_OPERATOR=",
        `CIMEDIC_TOKEN_ADMIN=${viewerKeep}2`,
        `PG_OWNER_PASSWORD=${pgOwnerKeep}`,
        `PG_APP_PASSWORD=${pgOwnerKeep}2`,
        `DATABASE_URL=postgres://cimedic_app:${pgOwnerKeep}2@127.0.0.1:55433/cimedic`,
        `MIGRATION_DATABASE_URL=postgres://cimedic_owner:${pgOwnerKeep}@127.0.0.1:55433/cimedic`,
        "",
      ].join("\n"),
    );
    const res2 = setupMod.runSetup({ repoDir: repoDir2, envPath: envPath2 });
    expect(res2.ok, res2.message).toBe(true);
    const parsed2 = setupMod.parseEnvFile(readFileSync(envPath2, "utf8"));
    expect(parsed2["CIMEDIC_TOKEN_OPERATOR"]?.length).toBe(48);

    // Subcase C: Pre-write re-parse verifier (`verifyEnvWriteCandidate`) rejects mutated existing key or empty filled key
    const verifyFn = (setupMod as unknown as {
      verifyEnvWriteCandidate?: (
        beforeParsed: Record<string, string>,
        expectedValues: Record<string, string>,
        filledKeys: readonly string[],
        candidateText: string,
      ) => { ok: true } | { ok: false; error: string };
    }).verifyEnvWriteCandidate;
    expect(typeof verifyFn, "setup.ts MUST export verifyEnvWriteCandidate for pre-write re-parse verification").toBe(
      "function",
    );
    const failStillEmpty = verifyFn!(
      { CIMEDIC_TOKEN_VIEWER: viewerKeep, CIMEDIC_TOKEN_OPERATOR: "" },
      { CIMEDIC_TOKEN_VIEWER: viewerKeep, CIMEDIC_TOKEN_OPERATOR: "NewToken48" },
      ["CIMEDIC_TOKEN_OPERATOR"],
      `CIMEDIC_TOKEN_VIEWER=${viewerKeep}\nCIMEDIC_TOKEN_OPERATOR=NewToken48\nexport CIMEDIC_TOKEN_OPERATOR=""\n`,
    );
    expect(failStillEmpty.ok).toBe(false);

    const failMutatedExisting = verifyFn!(
      { CIMEDIC_TOKEN_VIEWER: viewerKeep, CIMEDIC_TOKEN_OPERATOR: "" },
      { CIMEDIC_TOKEN_VIEWER: viewerKeep, CIMEDIC_TOKEN_OPERATOR: "NewToken48" },
      ["CIMEDIC_TOKEN_OPERATOR"],
      `CIMEDIC_TOKEN_VIEWER=CLOBBERED\nCIMEDIC_TOKEN_OPERATOR=NewToken48\n`,
    );
    expect(failMutatedExisting.ok).toBe(false);
  });
});
