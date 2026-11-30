// R13-02 Canon TDD regression tests (Auditor 2 #6, Imp #2: C7-TRC-02, C7-TRC-03a [lying-server]):
// 1. `cimedic trace <Goal A>` & `trace <Goal A> --verify`: if a lying server returns Goal B's valid
//    chain + matching `db_head` (or Goal B's `goal_id` in response or any event), CLI MUST fail with
//    `EXIT_CODES.TRACE_INTEGRITY_FAILURE` (5), NEVER print `chain ok`, and NEVER overwrite `runs/<Goal A>/`.
// 2. Pure `verifyEventsChain(goalId, events)` rejects any event whose `goal_id` is missing or differs
//    from `goalId` (even if its `prev_hash` and `hash` were recomputed to chain cleanly).
// 3. Invalid Goal ID in `cimedic trace ../escape` exits `USAGE_OR_INPUT` (2) with 0 HTTP calls and
//    0 directory creations.
// 4. Symlinked `runs` or `--out` ancestor is rejected BEFORE `mkdirSync` creates any nested directory
//    inside the symlink target.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyEventsChain } from "../../../src/audit/index.js";
import { ApiClientFactory, EXIT_CODES, runCli } from "../../../src/control/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";

const GOAL_A = "g_01JD0000000000000000R1302A";
const GOAL_B = "g_01JD0000000000000000R1302B";
const VIEWER_TOK = "viewer_r13_02_token_0123456789abcdef012345";

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (c: string) => {
        stdout += c;
      },
      stderr: (c: string) => {
        stderr += c;
      },
      isTTY: false,
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function buildValidChain(goalId: string, count = 2): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  let prev = genesisHash(goalId);
  for (let seq = 1; seq <= count; seq += 1) {
    const payload = seq === 1 ? { objective: `Fix ${goalId}` } : { outcome: "fixed", summary: "ok" };
    const ev: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id: `e_01JD000000000000000000${String(seq).padStart(4, "0")}`,
      ts: `2026-11-28T17:00:0${seq}.000Z`,
      task_id: null,
      causation_id: null,
      type: seq === 1 ? "goal.received" : "goal.finished",
      v: 1,
      actor: seq === 1 ? "operator:operator" : "host",
      payload,
      payload_sha256: payloadSha256(payload),
      idem_key: `k:${goalId}:${seq}`,
      prev_hash: prev,
    };
    ev["hash"] = eventHash(ev);
    prev = String(ev["hash"]);
    events.push(ev);
  }
  return events;
}

describe("R13-02 trace requested-goal binding, per-event goal_id check, and pre-mkdir symlink safety", () => {
  it("A2 #6: requesting trace for Goal A when lying server returns Goal B's valid chain exits 5, never prints chain ok, and never overwrites runs/<Goal A>", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r13-02-trace-swap-"));
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      const chainA = buildValidChain(GOAL_A, 2);
      const chainB = buildValidChain(GOAL_B, 2);
      const headB = String(chainB[chainB.length - 1]!["hash"]);
      const headA = String(chainA[chainA.length - 1]!["hash"]);

      // Pre-seed an existing legitimate export under runs/<GOAL_A> to prove it is NOT overwritten!
      const goalARunsDir = join(tmp, "runs", GOAL_A);
      mkdirSync(goalARunsDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(goalARunsDir, "trace.jsonl"), "SENTINEL_GOAL_A_ORIGINAL\n");

      const lyingApi = ApiClientFactory.create("fake", {
        handler: {
          getTrace: async () => ({
            goal_id: GOAL_B,
            generated_at: "2026-11-28T17:05:00.000Z",
            chain: {
              ok: true,
              length: chainB.length,
              head: headB,
              head_seq: chainB.length,
              first_bad_seq: null,
              reason: null,
              expected_head: null,
            },
            events: chainB,
          }),
        },
      }).port;

      // 1. Export mode (`cimedic trace <GOAL_A>`)
      const ioExport = makeIo();
      const codeExport = await runCli(["trace", GOAL_A], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: ioExport.io,
        apiClient: lyingApi,
      });
      expect(codeExport, `stdout=${ioExport.stdout} stderr=${ioExport.stderr}`).toBe(
        EXIT_CODES.TRACE_INTEGRITY_FAILURE,
      );
      expect(ioExport.stdout).not.toContain("chain ok");
      expect(
        readFileSync(join(goalARunsDir, "trace.jsonl"), "utf8"),
        "lying Goal B trace MUST NOT overwrite runs/<GOAL_A>/trace.jsonl",
      ).toBe("SENTINEL_GOAL_A_ORIGINAL\n");

      // 2. Verify-only mode (`cimedic trace <GOAL_A> --verify`)
      const ioVerify = makeIo();
      const codeVerify = await runCli(["trace", GOAL_A, "--verify"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: ioVerify.io,
        apiClient: lyingApi,
      });
      expect(codeVerify, `stdout=${ioVerify.stdout} stderr=${ioVerify.stderr}`).toBe(
        EXIT_CODES.TRACE_INTEGRITY_FAILURE,
      );
      expect(ioVerify.stdout).not.toContain("chain ok");

      // 3. Even if events are Goal A's valid chain, a mismatched response-level `goal_id: GOAL_B` MUST fail closed!
      const lyingHeaderApi = ApiClientFactory.create("fake", {
        handler: {
          getTrace: async () => ({
            goal_id: GOAL_B,
            generated_at: "2026-11-28T17:05:00.000Z",
            chain: {
              ok: true,
              length: chainA.length,
              head: headA,
              head_seq: chainA.length,
              first_bad_seq: null,
              reason: null,
              expected_head: null,
            },
            events: chainA,
          }),
        },
      }).port;
      const ioHdrMismatch = makeIo();
      const codeHdrMismatch = await runCli(["trace", GOAL_A], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: ioHdrMismatch.io,
        apiClient: lyingHeaderApi,
      });
      expect(codeHdrMismatch).toBe(EXIT_CODES.TRACE_INTEGRITY_FAILURE);
      expect(ioHdrMismatch.stdout).not.toContain("chain ok");
      expect(readFileSync(join(goalARunsDir, "trace.jsonl"), "utf8")).toBe("SENTINEL_GOAL_A_ORIGINAL\n");

      // 4. Pure `verifyEventsChain` rejects a spliced event at seq 2 with foreign `goal_id: GOAL_B`
      //    even when its `prev_hash` and `hash` are freshly recomputed to chain onto seq 1 of Goal A!
      const spliced = structuredClone(chainA);
      spliced[1]!["goal_id"] = GOAL_B;
      spliced[1]!["hash"] = eventHash(spliced[1]!);
      const splicedHead = String(spliced[1]!["hash"]);
      const resSpliced = verifyEventsChain(GOAL_A, spliced, {
        dbHead: { last_seq: 2, last_hash: splicedHead },
      });
      expect(resSpliced.ok, "verifyEventsChain MUST fail when event seq 2 carries foreign goal_id").toBe(false);
      expect(resSpliced.first_bad_seq).toBe(2);

      // Missing `goal_id` on an event MUST also fail verification
      const missingGid = structuredClone(chainA);
      delete missingGid[1]!["goal_id"];
      missingGid[1]!["hash"] = eventHash(missingGid[1]!);
      const resMissing = verifyEventsChain(GOAL_A, missingGid, {
        dbHead: { last_seq: 2, last_hash: String(missingGid[1]!["hash"]) },
      });
      expect(resMissing.ok, "verifyEventsChain MUST fail when event omits goal_id").toBe(false);
      expect(resMissing.first_bad_seq).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A2 Imp #2: invalid Goal ID in `trace ../escape` exits 2 with 0 HTTP calls and 0 directory creations, and symlinked `runs` or `--out` ancestor is rejected before mkdirSync", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r13-02-trace-path-"));
    const dataDir = join(tmp, "data");
    const workDir = join(tmp, "work");
    const outsideDir = join(tmp, "outside-target");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });

    try {
      const chainA = buildValidChain(GOAL_A, 2);
      const headA = String(chainA[chainA.length - 1]!["hash"]);

      // 1. Invalid Goal ID `../escape` -> exit USAGE_OR_INPUT (2), 0 HTTP calls, 0 dirs created!
      let apiCalls = 0;
      const countingApi = ApiClientFactory.create("fake", {
        handler: {
          getTrace: async () => {
            apiCalls += 1;
            return {
              goal_id: GOAL_A,
              generated_at: "2026-11-28T17:05:00.000Z",
              chain: {
                ok: true,
                length: chainA.length,
                head: headA,
                head_seq: chainA.length,
                first_bad_seq: null,
                reason: null,
                expected_head: null,
              },
              events: chainA,
            };
          },
        },
      }).port;

      const ioBadTarget = makeIo();
      const codeBadTarget = await runCli(["trace", "../escape"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: workDir,
        io: ioBadTarget.io,
        apiClient: countingApi,
      });
      expect(codeBadTarget, `stderr=${ioBadTarget.stderr}`).toBe(EXIT_CODES.USAGE_OR_INPUT);
      expect(apiCalls, "invalid Goal ID in `trace` MUST make 0 HTTP calls").toBe(0);
      expect(existsSync(join(tmp, "escape")), "invalid Goal ID MUST create 0 directories").toBe(false);
      expect(existsSync(join(workDir, "runs")), "invalid Goal ID MUST NOT create runs/").toBe(false);

      // 2. Symlinked `runs` -> outsideDir: `cimedic trace <GOAL_A>` MUST fail BEFORE creating `outsideDir/<GOAL_A>`!
      symlinkSync(outsideDir, join(workDir, "runs"));
      const ioSymRuns = makeIo();
      const codeSymRuns = await runCli(["trace", GOAL_A], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: workDir,
        io: ioSymRuns.io,
        apiClient: countingApi,
      });
      expect(codeSymRuns).not.toBe(EXIT_CODES.SUCCESS);
      expect(
        existsSync(join(outsideDir, GOAL_A)),
        "symlinked runs/ MUST NOT allow mkdirSync to create directory inside symlink target",
      ).toBe(false);

      // 3. Symlinked `--out` ancestor (`workDir/link-parent -> outsideDir`, `--out link-parent/nested/sub`):
      //    MUST fail BEFORE creating `outsideDir/nested`!
      symlinkSync(outsideDir, join(workDir, "link-parent"));
      const ioSymOut = makeIo();
      const codeSymOut = await runCli(["trace", GOAL_A, "--out", "link-parent/nested/sub"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: workDir,
        io: ioSymOut.io,
        apiClient: countingApi,
      });
      expect(codeSymOut).not.toBe(EXIT_CODES.SUCCESS);
      expect(
        existsSync(join(outsideDir, "nested")),
        "symlinked --out ancestor MUST NOT allow mkdirSync to create directories outside intended tree",
      ).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
