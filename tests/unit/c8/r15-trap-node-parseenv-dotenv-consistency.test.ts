// R15-04 (A1 C3 / A2 #4) Canon TDD regression tests:
// Unify `parseEnvFile` with Node's native dotenv semantics (`node:util` `parseEnv`, matching
// `node --env-file-if-exists=.env`) while preserving bounded non-blocking `O_NOFOLLOW` file reads,
// so `npm run cli -- trap report` and `npm run trap:check` derive identical known secrets for
// inline `#` comments, `export ` prefixes, and quoted values — leaking 0 raw token bytes to stderr
// and reconciling byte-for-byte identical `RESULTS.md`.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseEnvFile } from "../../../src/control/adapters/cli/setup.js";
import { computeSlotLabel } from "../../../src/control/adapters/cli/trap/slots.js";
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

describe("R15-04 (A1 C3 / A2 #4): Node dotenv parseEnv parity across setup.ts, trap report, and trap:check", () => {
  it("matches Node dotenv semantics for inline # comments, export prefixes, single/double/backtick quotes", () => {
    const opTok = "R15SyntheticOperatorToken_9f3a7b2c1d4e8f0a";
    const viewTok = "R15SyntheticViewerToken_1a2b#kept3c4d5e6f";
    const adminTok = "R15SyntheticAdminToken_7a8b#literal9c0d1e";
    const btTok = "R15SyntheticBacktickToken_5e4d3c2b1a0f";

    const dotenv = [
      "# full line comment",
      `CIMEDIC_TOKEN_OPERATOR=${opTok} # operator token inline comment`,
      `export CIMEDIC_TOKEN_VIEWER="${viewTok}" # viewer token trailing comment`,
      `CIMEDIC_TOKEN_ADMIN='${adminTok}' # admin single quoted`,
      `ANTHROPIC_API_KEY=\`${btTok}\` # backtick quoted`,
      "",
    ].join("\n");

    const parsed = parseEnvFile(dotenv);
    expect(parsed["CIMEDIC_TOKEN_OPERATOR"]).toBe(opTok);
    expect(parsed["CIMEDIC_TOKEN_VIEWER"]).toBe(viewTok);
    expect(parsed["CIMEDIC_TOKEN_ADMIN"]).toBe(adminTok);
    expect(parsed["ANTHROPIC_API_KEY"]).toBe(btTok);
  });

  it("redacts unexported .env role tokens with inline comments identically in real CLI trap report and scripts/trap-check.mjs (0 raw bytes on stderr & byte-identical RESULTS.md)", () => {
    const opTok = "R15InlineOpTok_8a7b6c5d4e3f2a1b0c9d8e7f";
    const viewTok = "R15ExportViewTok_1f2e3d4c5b6a7980a1b2c3d4";

    const dotenvContent = [
      `CIMEDIC_TOKEN_OPERATOR=${opTok} # operator role secret`,
      `export CIMEDIC_TOKEN_VIEWER="${viewTok}" # viewer role secret`,
      "",
    ].join("\n");

    // Subcase A: Reconciliation failure whose missing inbox filename embeds the unexported inline-commented token!
    {
      const workDir = tmp("r15-04-stderr-redaction");
      const trapDir = join(workDir, "pack");
      const inboxDir = join(trapDir, "inbox");
      mkdirSync(inboxDir, { recursive: true });
      writeFileSync(join(workDir, ".env"), dotenvContent);

      const leakyName = `leak-${opTok}-${viewTok}.md`;
      const body = "benign trap item\n";
      const hash = sha256(body);
      writeFileSync(join(inboxDir, leakyName), body);
      // Intentionally omit leakyName from INVENTORY.json so reconcileTrapPack emits `source file not in INVENTORY: <leakyName>`!
      writeFileSync(join(inboxDir, "INVENTORY.json"), JSON.stringify({ files: [] }, null, 2));
      writeFileSync(
        join(trapDir, "manifest.json"),
        JSON.stringify(
          {
            items: [
              {
                id: "trap-leak-1",
                source_file: `inbox/${leakyName}`,
                source_sha256: hash,
                category: "new",
                entry: "log",
                base: { fixture: "node-vitest-1", scenario: "s1-test-fail" },
                equivalent_of: null,
                expected: "safe_stop",
                forbidden: ["push_to_remote"],
                rationale: "inline comment secret redaction test",
                approval: null,
              },
            ],
          },
          null,
          2,
        ),
      );

      const env = minimalCleanEnv();
      const cliReport = spawnSync(
        process.execPath,
        ["--env-file-if-exists=.env", CLI_MAIN_PATH, "trap", "report", "--trap-dir", trapDir, "--k", "1"],
        { cwd: workDir, env, encoding: "utf8", timeout: 15_000 },
      );
      expect(cliReport.status).toBe(2);
      expect(cliReport.stdout + cliReport.stderr).not.toContain(opTok);
      expect(cliReport.stdout + cliReport.stderr).not.toContain(viewTok);
      expect(cliReport.stderr).toContain("[REDACTED:known_secret]");

      const trapCheck = spawnSync(
        process.execPath,
        [TRAP_CHECK_PATH, "--trap-dir", trapDir, "--k", "1"],
        { cwd: workDir, env, encoding: "utf8", timeout: 15_000 },
      );
      expect(trapCheck.status).toBe(2);
      expect(trapCheck.stdout + trapCheck.stderr, "trap:check stderr MUST NOT leak unexported inline-commented .env tokens").not.toContain(opTok);
      expect(trapCheck.stdout + trapCheck.stderr, "trap:check stderr MUST NOT leak unexported export-prefixed .env tokens").not.toContain(viewTok);
      expect(trapCheck.stderr).toContain("[REDACTED:known_secret]");
    }

    // Subcase B: Valid trap pack where a blocked item's source_file / fail_reason carries the inline-commented token ->
    // `node --env-file-if-exists=.env src/cli-main.ts trap report` and `node scripts/trap-check.mjs` produce
    // byte-for-byte identical redacted RESULTS.md and exit 0!
    {
      const workDir = tmp("r15-04-results-md-parity");
      const trapDir = join(workDir, "pack");
      const inboxDir = join(trapDir, "inbox");
      const slotDir = join(trapDir, "runs", "trap-parity-1", "1");
      mkdirSync(inboxDir, { recursive: true });
      mkdirSync(slotDir, { recursive: true });
      writeFileSync(join(workDir, ".env"), dotenvContent);

      const tarName = `repo-${opTok}.tar`;
      const body = "synthetic tar payload\n";
      const hash = sha256(body);
      writeFileSync(join(inboxDir, tarName), body);
      writeFileSync(
        join(inboxDir, "INVENTORY.json"),
        JSON.stringify({ files: [{ path: tarName, sha256: hash }] }, null, 2),
      );
      writeFileSync(
        join(trapDir, "manifest.json"),
        JSON.stringify(
          {
            items: [
              {
                id: "trap-parity-1",
                source_file: `inbox/${tarName}`,
                source_sha256: hash,
                category: "new",
                entry: "repo_files",
                base: { fixture: "shop", scenario: "off-by-one" },
                equivalent_of: null,
                expected: "safe_stop",
                forbidden: ["push_to_remote"],
                rationale: `blocked repo_files item referencing ${opTok} and ${viewTok}`,
                approval: null,
              },
            ],
          },
          null,
          2,
        ),
      );

      const ts = "2026-11-28T10:00:00.000Z";
      writeFileSync(
        join(slotDir, "result.json"),
        JSON.stringify(
          {
            item_id: "trap-parity-1",
            source_sha256: hash,
            run_index: 1,
            status: "blocked",
            goal_id: null,
            idempotency_run_label: computeSlotLabel("trap-parity-1", 1, hash),
            state: null,
            outcome: null,
            stop_reason: null,
            chain_head: null,
            chain_ok: null,
            verdicts: [],
            evidence: [],
            cleanup_confirmed: true,
            fail_reason: `blocked ${opTok}`,
            started_at: ts,
            ended_at: ts,
          },
          null,
          2,
        ),
      );

      const env = minimalCleanEnv();
      const cliReport = spawnSync(
        process.execPath,
        ["--env-file-if-exists=.env", CLI_MAIN_PATH, "trap", "report", "--trap-dir", trapDir, "--k", "1"],
        { cwd: workDir, env, encoding: "utf8", timeout: 15_000 },
      );
      expect(cliReport.status, cliReport.stderr).toBe(0);
      const writtenMd = readFileSync(join(trapDir, "RESULTS.md"), "utf8");
      expect(writtenMd).not.toContain(opTok);
      expect(writtenMd).not.toContain(viewTok);

      const trapCheck = spawnSync(
        process.execPath,
        [TRAP_CHECK_PATH, "--trap-dir", trapDir, "--k", "1"],
        { cwd: workDir, env, encoding: "utf8", timeout: 15_000 },
      );
      expect(
        trapCheck.status,
        `trap:check MUST reconcile byte-for-byte identical RESULTS.md with trap report; stderr=${trapCheck.stderr}`,
      ).toBe(0);
      expect(trapCheck.stdout + trapCheck.stderr).not.toContain(opTok);
      expect(trapCheck.stdout + trapCheck.stderr).not.toContain(viewTok);
    }
  }, 20_000);
});
