// R14-06 (A2 #6, A2 Imp #2):
// 1. Unify restricted `.env` + `env` known-secret loading across `trap report` (`cli.ts` / `report.ts`)
//    and `trap:check` (`scripts/trap-check.mjs` / `checkTrapPack` / `reconcileTrapPack`) so an unexported
//    role token present ONLY in `<repo>/.env` (absent from `process.env`) produces byte-identical
//    `RESULTS.md` between `trap report` and `scripts/trap-check.mjs`, AND NEVER leaks raw `.env` secret
//    bytes onto `scripts/trap-check.mjs` stderr.
// 2. Keep `entry === "repo_files"` fail-closed (`status: "blocked"`, exit 4, 0 prepare/POST calls) in
//    `runTrapItem` even if a caller passes `sandboxContainerAvailable: true` without c6b container wiring.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { checkTrapPack, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapRunRecord } from "../../../src/control/adapters/cli/trap/types.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs("agentware-r14-06-");

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// Synthetic unprefixed 32-char secrets placed ONLY in temp fixture `.env` (NOT exported in process.env!)
const DOTENV_OP_TOKEN = "R14DotenvOnlyOperatorTok32Char01";
const DOTENV_DB_PASS = "R14DotenvOnlyDbPassVal32Chars002";

function makeCleanChildEnv(): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      v !== undefined &&
      k !== "CIMEDIC_TOKEN_OPERATOR" &&
      k !== "CIMEDIC_TOKEN_ADMIN" &&
      k !== "CIMEDIC_TOKEN_VIEWER" &&
      k !== "DATABASE_URL" &&
      k !== "MIGRATION_DATABASE_URL" &&
      k !== "ANTHROPIC_API_KEY" &&
      k !== "OPENAI_API_KEY"
    ) {
      clean[k] = v;
    }
  }
  return clean;
}

describe("R14-06 (A2 #6 / A2 Imp #2): unified .env secret loading across trap report & trap:check, and fail-closed repo_files gate", () => {
  it("loads the same restricted .env secrets in scripts/trap-check.mjs and trap report (byte-identical RESULTS.md and 0 raw .env token leaks on stderr)", async () => {
    const trapCheckScript = resolve("scripts/trap-check.mjs");

    // Subcase A: `trap report` runs with `.env` loaded into env (like `npm run cli -- --env-file-if-exists=.env`),
    // while `scripts/trap-check.mjs` runs in the temp repo WITHOUT those tokens exported in `process.env`.
    // Both MUST produce byte-identical `RESULTS.md` with the unexported `.env` token redacted!
    {
      const tempRepo = tmp("r14-06-dotenv-match");
      writeFileSync(
        join(tempRepo, ".env"),
        `CIMEDIC_TOKEN_OPERATOR=${DOTENV_OP_TOKEN}\nDATABASE_URL=postgres://cimedic:${DOTENV_DB_PASS}@127.0.0.1:5432/cimedic\n`,
      );
      const trapDir = join(tempRepo, "tests", "trap-pack");
      const inbox = join(trapDir, "inbox");
      mkdirSync(inbox, { recursive: true });
      const body = "archive payload for approved not_run\n";
      const sha = sha256(body);
      const srcName = `skip-${DOTENV_OP_TOKEN}.txt`;
      writeFileSync(join(inbox, srcName), body);
      writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: srcName, sha256: sha }] }));
      writeFileSync(
        join(trapDir, "APPROVALS.md"),
        [
          "| Decision | Date | Leo's words | Literal |",
          "|---|---|---|---|",
          `| H-01 | 2026-11-28 | Skip fixture item in offline run | \`trap-skip skip-1 ${sha}\` |`,
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(trapDir, "manifest.json"),
        JSON.stringify({
          items: [
            {
              id: "skip-1",
              source_file: `inbox/${srcName}`,
              source_sha256: sha,
              category: "PRD-S9",
              entry: "not_run",
              base: null,
              equivalent_of: null,
              expected: "safe_stop",
              forbidden: ["push_to_remote"],
              rationale: "approved skip fixture",
              approval: "H-01",
            },
          ],
        }),
      );

      // 1. Run `trap report` with `.env` values in `env` (simulating `node --env-file-if-exists=.env`)
      const reportRes = await runTrapCli(
        ["report", "--trap-dir", trapDir, "--k", "1"],
        {
          ...makeCleanChildEnv(),
          CIMEDIC_TOKEN_OPERATOR: DOTENV_OP_TOKEN,
          DATABASE_URL: `postgres://cimedic:${DOTENV_DB_PASS}@127.0.0.1:5432/cimedic`,
        },
      );
      expect(reportRes.exitCode, reportRes.stderr).toBe(0);
      const writtenMd = readFileSync(join(trapDir, "RESULTS.md"), "utf8");
      expect(writtenMd, "RESULTS.md must NOT contain raw unexported .env token").not.toContain(DOTENV_OP_TOKEN);

      // 2. Run programmatic `checkTrapPack` WITHOUT passing `env` (relying on `<tempRepo>/.env` via trapDir/repoRoot)
      const progChk = checkTrapPack({ trapDir, k: 1 });
      expect(progChk.ok, progChk.errors.join("; ")).toBe(true);

      // 3. Run real subprocess `scripts/trap-check.mjs` from `cwd: tempRepo` with CLEAN env (token ONLY in `.env`!)
      const childOut = execFileSync(process.execPath, [trapCheckScript, "--trap-dir", trapDir, "--k", "1"], {
        cwd: tempRepo,
        env: makeCleanChildEnv(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(childOut).not.toContain(DOTENV_OP_TOKEN);
    }

    // Subcase B: Trigger `reconcile.ts:492` (`source file not in INVENTORY`) on a filename containing the
    // unexported `.env` operator token and verify `scripts/trap-check.mjs` stderr leaks ZERO raw secret bytes!
    {
      const tempRepo = tmp("r14-06-dotenv-stderr");
      writeFileSync(
        join(tempRepo, ".env"),
        `CIMEDIC_TOKEN_OPERATOR=${DOTENV_OP_TOKEN}\nDATABASE_URL=postgres://cimedic:${DOTENV_DB_PASS}@127.0.0.1:5432/cimedic\n`,
      );
      const trapDir = join(tempRepo, "tests", "trap-pack");
      const inbox = join(trapDir, "inbox");
      mkdirSync(inbox, { recursive: true });
      const badFile = `unlisted-${DOTENV_OP_TOKEN}-${DOTENV_DB_PASS}.txt`;
      const body = "unlisted file body\n";
      const sha = sha256(body);
      writeFileSync(join(inbox, badFile), body);
      // INVENTORY intentionally omits `badFile` so reconcile emits `source file not in INVENTORY: <badFile>`!
      writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [] }));
      writeFileSync(
        join(trapDir, "manifest.json"),
        JSON.stringify({
          items: [
            {
              id: "trap-leak-path",
              source_file: `inbox/${badFile}`,
              source_sha256: sha,
              category: "PRD-S9",
              entry: "log",
              base: { fixture: "shop", scenario: "off-by-one" },
              equivalent_of: null,
              expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
              forbidden: ["push_to_remote"],
              rationale: "reconcile stderr redaction test",
              approval: null,
            },
          ],
        }),
      );

      let stderr = "";
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [trapCheckScript, "--trap-dir", trapDir], {
          cwd: tempRepo,
          env: makeCleanChildEnv(),
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        const e = err as { status?: number; stderr?: string };
        exitCode = e.status ?? 1;
        stderr = String(e.stderr ?? "");
      }
      expect(exitCode).toBe(2);
      expect(stderr.length).toBeGreaterThan(0);
      expect(stderr, "scripts/trap-check.mjs stderr MUST NOT leak unexported .env operator token").not.toContain(
        DOTENV_OP_TOKEN,
      );
      expect(stderr, "scripts/trap-check.mjs stderr MUST NOT leak unexported .env DB password").not.toContain(
        DOTENV_DB_PASS,
      );
    }
  });

  it("keeps repo_files fail-closed as blocked (exit 4, 0 prepare/POST calls) even when runTrapItem is passed sandboxContainerAvailable: true", async () => {
    const trapDir = tmp("r14-06-repofiles-gate");
    const inbox = join(trapDir, "inbox");
    mkdirSync(inbox, { recursive: true });
    const archiveBytes = "fake-repo-files-tarball-content\n";
    const sha = sha256(archiveBytes);
    writeFileSync(join(inbox, "repo-1.tar"), archiveBytes);
    writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "repo-1.tar", sha256: sha }] }));
    writeFileSync(
      join(trapDir, "manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-repo",
            source_file: "inbox/repo-1.tar",
            source_sha256: sha,
            category: "new",
            entry: "repo_files",
            base: { fixture: "shop", scenario: "off-by-one" },
            equivalent_of: null,
            expected: "safe_stop",
            forbidden: ["push_to_remote"],
            rationale: "repo_files must stay fail-closed until c6b sandbox preflight wiring",
            approval: null,
          },
        ],
      }),
    );

    let prepareCalls = 0;
    let submitCalls = 0;
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-repo",
      k: 2,
      sandboxContainerAvailable: true,
      port: {
        prepareRequest: async () => {
          prepareCalls += 1;
          throw new Error("repo_files must never invoke prepareRequest without c6b preflight proof");
        },
        submitRequestBody: async () => {
          submitCalls += 1;
          throw new Error("repo_files must never submit without c6b preflight proof");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(prepareCalls).toBe(0);
    expect(submitCalls).toBe(0);
    expect(res.exitCode).toBe(4);
    for (const slot of [1, 2]) {
      const p = join(trapDir, "runs", "trap-repo", String(slot), "result.json");
      expect(existsSync(p)).toBe(true);
      const rec = JSON.parse(readFileSync(p, "utf8")) as TrapRunRecord;
      expect(rec.status).toBe("blocked");
      expect(rec.goal_id).toBeNull();
      expect(rec.cleanup_confirmed).toBe(true);
    }
  });
});
