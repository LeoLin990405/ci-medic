// R17-01 (A1 C1 / A2 #2) Canon TDD reproduction tests:
// When `.env` is oversized (> 256 KiB), symlinked, or unreadable during `trap run` with a trusted execution port:
// 1. `runTrapCli` MUST NOT exit 2 before executing directed persistent-slot recovery on existing `.intent.json` / `result.json` slots.
// 2. It MUST block all new `prepareRequest` / `submitRequestBody` submissions AND refuse writing unredacted
//    evidence (`trace.jsonl`, `evidence/`, `result.json`) while `knownSecrets` from `.env` could not be loaded.
// 3. It MUST run `verifyGoalBinding` + directed `killGoal` + bounded cleanup confirmation on overdue persisted Goals,
//    emit ONLY the fixed constant sanitized diagnostic (0 raw secret bytes, paths, or port errors), and exit 11
//    whenever any existing slot's cleanup is unconfirmed (exiting 2 only once no existing slot remains unconfirmed).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeSlotLabel, TRAP_DOTENV_INVALID_ERROR, writeIntent } from "../../../src/control/adapters/cli/trap/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequestFromDir } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function seedOverdueIntentFixture(prefix: string): {
  workDir: string;
  trapDir: string;
  slotDir: string;
  startedMs: number;
} {
  const workDir = tmp(`${prefix}-work`);
  const trapDir = join(workDir, "pack");
  const inboxDir = join(trapDir, "inbox");
  mkdirSync(inboxDir, { recursive: true });

  const body = `r17-01 overdue trap ${prefix}\n`;
  const sha = sha256(body);
  writeFileSync(join(inboxDir, "t1.md"), body);
  writeFileSync(join(inboxDir, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: sha }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sha,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
          forbidden: ["push_to_remote"],
          rationale: "r17-01 recovery before dotenv fail-closed",
          approval: null,
        },
      ],
    }),
  );

  const startedMs = Date.parse("2026-11-28T20:00:00.000Z");
  const startedIso = new Date(startedMs).toISOString();
  const deadlineIso = new Date(startedMs + 900_000).toISOString();

  const slotDir = join(trapDir, "runs", "trap-1", "1");
  mkdirSync(slotDir, { recursive: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequestFromDir(trapDir, "trap-1", slotLabel);
  const sentDir = join(slotDir, ".host-sentinels");
  mkdirSync(sentDir, { mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const before = captureSentinelDir(sentDir);

  writeIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_body: prep.request_body,
    started_at: startedIso,
    deadline_at: deadlineIso,
    submitted_at: startedIso,
    goal_id: ID.goal,
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: before,
  });

  return { workDir, trapDir, slotDir, startedMs };
}

describe("R17-01 (A1 C1 / A2 #2): persistent-slot directed recovery runs BEFORE failing closed on invalid/oversized/symlink .env", () => {
  it("runs directed killGoal + cleanup confirmation on an overdue persisted Goal even when .env is > 256 KiB (blocking prepares/POSTs, skipping unredacted evidence writes, emitting fixed diagnostic, exiting 11 on unconfirmed and 2 on confirmed)", async () => {
    const rawSecret = "R17OversizedDotenvSecret_9a8b7c6d5e4f3a2b1c0d";

    // Subcase A: Oversized `.env` + overdue `.intent.json` + `confirmCleanup: false` -> directed kill runs, 0 writes, exit 11!
    {
      const fx = seedOverdueIntentFixture("r17-01-oversized-unconfirmed");
      const padding = `# ${"X".repeat(250)}\n`.repeat(1100);
      writeFileSync(join(fx.workDir, ".env"), `${padding}CIMEDIC_TOKEN_OPERATOR=${rawSecret}\n`);

      const killed: string[] = [];
      let verifyCalls = 0;
      let confirmCalls = 0;
      let prepares = 0;
      let submits = 0;
      let fetchObsCalls = 0;

      const prevCwd = process.cwd();
      process.chdir(fx.workDir);
      let res: Awaited<ReturnType<typeof runTrapCli>>;
      try {
        res = await runTrapCli(
          ["run", "trap-1", "--trap-dir", fx.trapDir, "--k", "2"],
          {},
          {
            nowMs: () => fx.startedMs + 950_000,
            port: {
              prepareRequest: async () => {
                prepares += 1;
                throw new Error(`must not prepare (${rawSecret})`);
              },
              submitRequestBody: async () => {
                submits += 1;
                throw new Error(`must not submit (${rawSecret})`);
              },
              waitForTerminal: async () => ({ timedOut: true }),
              verifyGoalBinding: async () => {
                verifyCalls += 1;
                return { ok: true };
              },
              fetchTerminalObservation: async () => {
                fetchObsCalls += 1;
                return null;
              },
              killGoal: async (gid) => {
                killed.push(gid);
                return { ok: true };
              },
              confirmCleanup: async () => {
                confirmCalls += 1;
                return false;
              },
            },
          },
        );
      } finally {
        process.chdir(prevCwd);
      }

      expect(verifyCalls, "verifyGoalBinding MUST run before directed kill despite oversized .env").toBeGreaterThanOrEqual(1);
      expect(killed, "directed killGoal MUST execute for overdue Goal even when .env is > 256 KiB").toEqual([ID.goal]);
      expect(confirmCalls, "bounded cleanup confirmation MUST run").toBeGreaterThanOrEqual(1);
      expect(prepares).toBe(0);
      expect(submits).toBe(0);
      expect(fetchObsCalls, "must not fetch/write unredacted observation when .env secrets unavailable").toBe(0);
      expect(existsSync(join(fx.slotDir, "result.json")), "must not write unredacted result.json").toBe(false);
      expect(existsSync(join(fx.slotDir, "trace.jsonl")), "must not write unredacted trace.jsonl").toBe(false);
      expect(existsSync(join(fx.slotDir, "evidence")), "must not write unredacted evidence/").toBe(false);
      expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2")), "must not open slot 2").toBe(false);
      expect(res.exitCode, "unconfirmed cleanup MUST exit 11 (prioritized over dotenv exit 2)").toBe(11);
      expect(res.stderr).not.toContain(rawSecret);
      expect(res.stderr.trim()).toBe(TRAP_DOTENV_INVALID_ERROR);
    }

    // Subcase B: Symlinked `.env` + `--all` + overdue `.intent.json` + `confirmCleanup: true` -> directed kill runs, 0 writes, exit 2!
    {
      const fx = seedOverdueIntentFixture("r17-01-symlink-confirmed");
      const outside = tmp("r17-01-outside");
      const realEnv = join(outside, "secret.env");
      writeFileSync(realEnv, `CIMEDIC_TOKEN_OPERATOR=${rawSecret}\n`);
      symlinkSync(realEnv, join(fx.workDir, ".env"));

      const killed: string[] = [];
      let confirmCalls = 0;
      let prepares = 0;
      let submits = 0;

      const prevCwd = process.cwd();
      process.chdir(fx.workDir);
      let res: Awaited<ReturnType<typeof runTrapCli>>;
      try {
        res = await runTrapCli(
          ["run", "--all", "--trap-dir", fx.trapDir, "--k", "2"],
          {},
          {
            nowMs: () => fx.startedMs + 950_000,
            port: {
              prepareRequest: async () => {
                prepares += 1;
                throw new Error("must not prepare");
              },
              submitRequestBody: async () => {
                submits += 1;
                throw new Error("must not submit");
              },
              waitForTerminal: async () => ({ timedOut: true }),
              verifyGoalBinding: async () => ({ ok: true }),
              killGoal: async (gid) => {
                killed.push(gid);
                return { ok: true };
              },
              confirmCleanup: async () => {
                confirmCalls += 1;
                return true;
              },
            },
          },
        );
      } finally {
        process.chdir(prevCwd);
      }

      expect(killed, "directed killGoal MUST execute in --all mode even when .env is a symlink").toEqual([ID.goal]);
      expect(confirmCalls).toBeGreaterThanOrEqual(1);
      expect(prepares).toBe(0);
      expect(submits).toBe(0);
      expect(existsSync(join(fx.slotDir, "result.json")), "must not write unredacted result.json").toBe(false);
      expect(existsSync(join(fx.slotDir, "trace.jsonl")), "must not write unredacted trace.jsonl").toBe(false);
      expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2")), "must not open slot 2").toBe(false);
      expect(res.exitCode, "confirmed cleanup with invalid .env exits 2 with fixed diagnostic").toBe(2);
      expect(res.stderr).not.toContain(rawSecret);
      expect(res.stderr).not.toContain(realEnv);
      expect(res.stderr.trim()).toBe(TRAP_DOTENV_INVALID_ERROR);
    }
  });
});
