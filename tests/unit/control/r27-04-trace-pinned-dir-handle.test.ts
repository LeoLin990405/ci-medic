// R27-04 Canon TDD (A1 #5 + A2 #5): the trace output directory MUST be opened/created ONCE as a
// kernel-pinned, dev+ino-verified handle that is retained across ALL THREE trace file publishes.
// A directory swap (rename aside + same-owner replacement) at any point — before the first write on
// an existing dir, after creation before the first write, or between file 1 and file 2/3 — MUST fail
// closed with 0 writes into the swapped-in directory.
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiClientFactory, EXIT_CODES, runCli } from "../../../src/control/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";

const GOAL = "g_01JD0000000000000000R2704A";
const VIEWER_TOK = "viewer_r27_04_token_0123456789abcdef012345";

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

function buildValidChain(goalId: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  let prev = genesisHash(goalId);
  for (let seq = 1; seq <= 2; seq += 1) {
    const payload = seq === 1 ? { objective: `Fix ${goalId}` } : { outcome: "fixed", summary: "ok" };
    const ev: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id: `e_01JD000000000000000000${String(seq).padStart(4, "0")}`,
      ts: `2026-11-29T09:00:0${seq}.000Z`,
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

function traceApi() {
  const chain = buildValidChain(GOAL);
  const head = String(chain[chain.length - 1]!["hash"]);
  return ApiClientFactory.create("fake", {
    handler: {
      getTrace: async () => ({
        goal_id: GOAL,
        generated_at: "2026-11-29T09:05:00.000Z",
        chain: {
          ok: true,
          length: chain.length,
          head,
          head_seq: chain.length,
          first_bad_seq: null,
          reason: null,
          expected_head: null,
        },
        events: chain,
      }),
    },
  }).port;
}

const TRACE_FILES = ["trace.jsonl", "trace.head.json", "trace.md"];

describe("R27-04 one pinned verified trace output directory handle across all three publishes", () => {
  for (const scenario of [
    { name: "existing dir swapped before first write", precreate: true, swapAt: 0 },
    { name: "created dir swapped after creation before first write", precreate: false, swapAt: 0 },
    { name: "dir swapped between file 1 and file 2/3 publishes", precreate: true, swapAt: 1 },
  ]) {
    it(`A1 #5 / A2 #5: ${scenario.name} fails closed with 0 writes into the swapped directory`, async () => {
      const tmp = mkdtempSync(join(tmpdir(), "cimedic-r27-04-trace-"));
      const outDir = join(tmp, "out");
      const outMoved = join(tmp, "out-moved");
      if (scenario.precreate) {
        mkdirSync(outDir, { mode: 0o700 });
      }
      const swap = (): void => {
        renameSync(outDir, outMoved);
        mkdirSync(outDir, { mode: 0o700 });
      };
      try {
        const io = makeIo();
        const code = await runCli(["trace", GOAL, "--out", "out"], {
          env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
          cwd: tmp,
          io: io.io,
          apiClient: traceApi(),
          stateFsOps: {
            beforeTraceFilePublishForTest: (_leaf: string, index: number) => {
              if (index === scenario.swapAt) swap();
            },
          },
        });
        expect(code, `swap must fail closed; stderr=${io.stderr}`).not.toBe(EXIT_CODES.SUCCESS);
        // The swapped-in replacement directory MUST receive 0 trace writes.
        expect(
          readdirSync(outDir).filter((n) => n !== ".DS_Store"),
          "0 writes into the swapped-in directory",
        ).toEqual([]);
        const movedEntries = readdirSync(outMoved).filter((n) => n !== ".DS_Store" && n !== ".trace-export.lock");
        if (scenario.swapAt === 0) {
          expect(movedEntries, "no trace file may be published before the swap is detected").toEqual([]);
        } else {
          // R29-04: a commit that fails on file 2 rolls the whole snapshot back, including file 1.
          expect(
            movedEntries.filter((n) => TRACE_FILES.includes(n)),
            "a failed commit must not leave a partial new snapshot",
          ).toEqual([]);
        }
        expect(movedEntries.some((n) => TRACE_FILES.includes(n) && n !== "trace.jsonl")).toBe(false);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }, 20_000);
  }
});
