// R26-04 Canon TDD (A2 #3): the Trace output directory MUST be created/opened/verified and its 3 files
// published via the kernel-pinned handle-anchored walk, so an ancestor swapped to a bystander symlink
// right at the directory-creation boundary writes 0 files/dirs off-tree. The old `ensureSafeDirNoSymlink`
// verified ancestors and then invoked full-path `mkdirSync`, leaving a TOCTOU window where the creation +
// writes were redirected into the bystander.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ApiClientFactory, EXIT_CODES, runCli } from "../../../src/control/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";

const GOAL_A = "g_01JD0000000000000000R2604A";
const VIEWER_TOK = "viewer_r26_04_token_0123456789abcdef012345";

const mockState = vi.hoisted(() => ({
  active: false,
  fired: false,
  swapAtMkdirDir: null as string | null,
  swapAtMkdirMoved: null as string | null,
  swapAtMkdirBystander: null as string | null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actualFs = await importOriginal<typeof import("node:fs")>();
  return {
    ...actualFs,
    mkdirSync: ((p: Parameters<typeof actualFs.mkdirSync>[0], opts?: Parameters<typeof actualFs.mkdirSync>[1]) => {
      // Swap the ancestor to a bystander symlink right at the directory-creation boundary. `tmpdir()`
      // returns `/var/folders/...` (a symlink to `/private/var/folders/...`), so canonicalize before
      // comparing against the walk's `process.cwd()` (which the kernel resolves canonically).
      if (mockState.active && !mockState.fired && mockState.swapAtMkdirDir !== null) {
        const abs = resolve(String(p));
        const swapDir = mockState.swapAtMkdirDir;
        let canonicalSwap = swapDir;
        try {
          canonicalSwap = actualFs.realpathSync(swapDir);
        } catch {
          canonicalSwap = swapDir;
        }
        if (
          abs === swapDir ||
          abs === canonicalSwap ||
          abs.startsWith(`${canonicalSwap}/`) ||
          abs.startsWith(`${swapDir}/`)
        ) {
          mockState.fired = true;
          actualFs.renameSync(swapDir, mockState.swapAtMkdirMoved!);
          actualFs.symlinkSync(mockState.swapAtMkdirBystander!, swapDir, "dir");
        }
      }
      return actualFs.mkdirSync(p, opts as never);
    }) as typeof actualFs.mkdirSync,
  };
});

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
      ts: `2026-11-28T18:00:0${seq}.000Z`,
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

describe("R26-04 trace output directory ancestor-swap TOCTOU elimination", () => {
  it("A2 #3: ancestor swapped to a bystander symlink right at the directory-creation boundary writes 0 off-tree files/dirs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r26-04-trace-"));
    const writable = join(tmp, "writable");
    const bystander = join(tmp, "bystander");
    mkdirSync(writable, { mode: 0o700 });
    mkdirSync(bystander, { mode: 0o700 });

    const chainA = buildValidChain(GOAL_A);
    const headA = String(chainA[chainA.length - 1]!["hash"]);
    const api = ApiClientFactory.create("fake", {
      handler: {
        getTrace: async () => ({
          goal_id: GOAL_A,
          generated_at: "2026-11-28T18:05:00.000Z",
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

    mockState.active = true;
    mockState.fired = false;
    mockState.swapAtMkdirDir = writable;
    mockState.swapAtMkdirMoved = join(tmp, "writable-moved");
    mockState.swapAtMkdirBystander = bystander;

    try {
      const io = makeIo();
      const code = await runCli(["trace", GOAL_A, "--out", "writable/sub/out"], {
        env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: io.io,
        apiClient: api,
      });
      expect(code, `stderr=${io.stderr}`).not.toBe(EXIT_CODES.SUCCESS);
      // The bystander (the swap target) MUST receive 0 off-tree directory/file writes.
      expect(readdirSync(bystander), "0 off-tree writes into the bystander symlink target").toEqual([]);
      // The bystander must not have been created into; also no trace files appeared off-tree.
      expect(existsSync(join(bystander, "sub"))).toBe(false);
    } finally {
      mockState.active = false;
      mockState.swapAtMkdirDir = null;
      mockState.swapAtMkdirMoved = null;
      mockState.swapAtMkdirBystander = null;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
