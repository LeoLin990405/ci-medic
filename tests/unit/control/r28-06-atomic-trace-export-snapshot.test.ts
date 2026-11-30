// R28-06 Canon TDD (A1/A2 Imp #2): the --out trace export MUST commit the 3 trace artifacts from ONE
// coherent snapshot. A mid-export write/fsync failure (between file 1 and file 2/3) MUST leave the
// previous intact snapshot completely untouched — never a mix of old + new export files — and leave
// no staging residue. The artifacts are staged in a private verified bundle before any target commit.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiClientFactory, EXIT_CODES, runCli, type CliStateFsOps } from "../../../src/control/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";

const GOAL = "g_01JD0000000000000000R2806A";
const VIEWER_TOK = "viewer_r28_06_token_0123456789abcdef012345";
const TRACE_FILES = ["trace.jsonl", "trace.head.json", "trace.md"];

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
        chain: { ok: true, length: chain.length, head, head_seq: chain.length, first_bad_seq: null, reason: null, expected_head: null },
        events: chain,
      }),
    },
  }).port;
}

function seedOldSnapshot(outDir: string): Record<string, string> {
  const old: Record<string, string> = {
    "trace.jsonl": '{"old":"events-snapshot"}\n',
    "trace.head.json": '{"old":"head-snapshot"}\n',
    "trace.md": "# old trace snapshot\n",
  };
  for (const leaf of TRACE_FILES) {
    writeFileSync(join(outDir, leaf), old[leaf]!, { mode: 0o644 });
  }
  return old;
}

describe("R28-06 atomic all-or-nothing 3-file trace export snapshot", () => {
  it("A1/A2 Imp #2: a mid-export fsync failure on file 2 preserves the previous intact snapshot (no old+new mixing, no residue)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r28-06-fsync-"));
    const outDir = join(tmp, "out");
    mkdirSync(outDir, { mode: 0o700 });
    const old = seedOldSnapshot(outDir);
    let fsyncCalls = 0;
    try {
      const io = makeIo();
      const code = await runCli(["trace", GOAL, "--out", "out"], {
        env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: io.io,
        apiClient: traceApi(),
        stateFsOps: {
          fsyncFileSync: () => {
            fsyncCalls += 1;
            if (fsyncCalls === 2) throw new Error("injected mid-export fsync failure (file 2)");
          },
        },
      });
      expect(code, `mid-export failure must fail closed; stderr=${io.stderr}`).not.toBe(EXIT_CODES.SUCCESS);
      // Every artifact MUST still be the OLD snapshot — no new file 1 mixed with old file 2/3.
      for (const leaf of TRACE_FILES) {
        expect(readFileSync(join(outDir, leaf), "utf8"), `${leaf} must remain the old snapshot`).toBe(old[leaf]!);
      }
      expect(
        readdirSync(outDir).filter((n) => n !== ".DS_Store" && n !== ".trace-export.lock").sort(),
        "no staging residue or extra files",
      ).toEqual([...TRACE_FILES].sort());
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A1/A2 Imp #2: a mid-export short-write failure on file 3 preserves the previous intact snapshot", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r28-06-write-"));
    const outDir = join(tmp, "out");
    mkdirSync(outDir, { mode: 0o700 });
    const old = seedOldSnapshot(outDir);
    let writeCalls = 0;
    try {
      const io = makeIo();
      const code = await runCli(["trace", GOAL, "--out", "out"], {
        env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: io.io,
        apiClient: traceApi(),
        stateFsOps: {
          writeBufferSync: (fd, buffer, offset, length, position) => {
            writeCalls += 1;
            if (writeCalls === 3) throw new Error("injected mid-export write failure (file 3)");
            return writeSync(fd, buffer, offset, length, position);
          },
        },
      });
      expect(code, `mid-export write failure must fail closed; stderr=${io.stderr}`).not.toBe(EXIT_CODES.SUCCESS);
      for (const leaf of TRACE_FILES) {
        expect(readFileSync(join(outDir, leaf), "utf8"), `${leaf} must remain the old snapshot`).toBe(old[leaf]!);
      }
      expect(readdirSync(outDir).filter((n) => n !== ".DS_Store" && n !== ".trace-export.lock").sort()).toEqual([...TRACE_FILES].sort());
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("R29-04: a failure on commit rename 2 restores the previous intact snapshot", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r29-04-rename2-"));
    const outDir = join(tmp, "out");
    mkdirSync(outDir, { mode: 0o700 });
    const old = seedOldSnapshot(outDir);
    try {
      const io = makeIo();
      const code = await runCli(["trace", GOAL, "--out", "out"], {
        env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: io.io,
        apiClient: traceApi(),
        stateFsOps: {
          beforeTraceFilePublishForTest: (_leaf, index) => {
            if (index === 1) throw new Error("injected commit rename 2 failure");
          },
        },
      });
      expect(code, io.stderr).not.toBe(EXIT_CODES.SUCCESS);
      for (const leaf of TRACE_FILES) {
        expect(readFileSync(join(outDir, leaf), "utf8"), `${leaf} must remain the old snapshot`).toBe(old[leaf]!);
      }
      expect(readdirSync(outDir).filter((n) => n !== ".DS_Store" && n !== ".trace-export.lock" && !n.startsWith(".trace-stage-")).sort()).toEqual(
        [...TRACE_FILES].sort(),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("R29-04: a directory fsync failure after all 3 renames restores the previous snapshot", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r29-04-fsync-"));
    const outDir = join(tmp, "out");
    mkdirSync(outDir, { mode: 0o700 });
    const old = seedOldSnapshot(outDir);
    let injectedFsync = false;
    try {
      const io = makeIo();
      const code = await runCli(["trace", GOAL, "--out", "out"], {
        env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: io.io,
        apiClient: traceApi(),
        stateFsOps: {
          beforeTraceCommitDirFsyncForTest: () => {
            // R34-03: fail the TRACE-directory fsync once, immediately after the durable
            // `committing` record and all 3 installs. The explicit rolling_back journal write
            // that follows must still be able to reach durability.
            if (!injectedFsync) {
              injectedFsync = true;
              throw new Error("injected directory fsync failure");
            }
          },
        },
      });
      expect(code, io.stderr).not.toBe(EXIT_CODES.SUCCESS);
      for (const leaf of TRACE_FILES) {
        expect(readFileSync(join(outDir, leaf), "utf8"), `${leaf} must remain the old snapshot`).toBe(old[leaf]!);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("R30-02: a real directory swapped in before any staged open does not receive the export", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r30-02-swap-"));
    const outDir = join(tmp, "out");
    const outside = join(tmp, "outside");
    mkdirSync(outDir, { mode: 0o700 });
    mkdirSync(outside, { mode: 0o700 });
    writeFileSync(join(outside, "private-secret.txt"), "secret");
    writeFileSync(join(outside, "trace.jsonl"), "do-not-delete");
    const old = seedOldSnapshot(outDir);
    try {
      const io = makeIo();
      const code = await runCli(["trace", GOAL, "--out", "out"], {
        env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: io.io,
        apiClient: traceApi(),
        stateFsOps: {
          afterTraceStagePinnedForTest: (stageLeaf) => {
            const pinnedPath = join(outDir, stageLeaf);
            renameSync(pinnedPath, join(tmp, "real-stage"));
            renameSync(outside, pinnedPath);
          },
        },
      });
      expect(code, io.stderr).not.toBe(EXIT_CODES.SUCCESS);
      const secret = readdirSync(outDir)
        .map((name) => join(outDir, name, "private-secret.txt"))
        .find((p) => existsSync(p));
      expect(secret, "swapped-in directory must still hold the secret").toBeTruthy();
      expect(readFileSync(secret!, "utf8")).toBe("secret");
      for (const leaf of TRACE_FILES) {
        expect(readFileSync(join(outDir, leaf), "utf8"), `${leaf} must remain the old snapshot`).toBe(old[leaf]!);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("R30-02: install rename 2 restores every backup and does not overwrite a pre-existing bak file", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r30-02-rename-"));
    const outDir = join(tmp, "out");
    mkdirSync(outDir, { mode: 0o700 });
    const old = seedOldSnapshot(outDir);
    writeFileSync(join(outDir, ".bak.trace.jsonl"), "precious-bak\n", { mode: 0o644 });
    try {
      const io = makeIo();
      const code = await runCli(["trace", GOAL, "--out", "out"], {
        env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: io.io,
        apiClient: traceApi(),
        stateFsOps: {
          onTraceInstallRenameForTest: (index: number) => {
            if (index === 1) throw new Error("injected install rename 2");
          },
        } as CliStateFsOps,
      });
      expect(code, io.stderr).not.toBe(EXIT_CODES.SUCCESS);
      for (const leaf of TRACE_FILES) {
        expect(readFileSync(join(outDir, leaf), "utf8"), `${leaf} must remain the old snapshot`).toBe(old[leaf]!);
      }
      expect(readFileSync(join(outDir, ".bak.trace.jsonl"), "utf8")).toBe("precious-bak\n");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("R30-02: a post-commit backup cleanup failure keeps the committed snapshot", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r30-02-cleanup-"));
    const outDir = join(tmp, "out");
    mkdirSync(outDir, { mode: 0o700 });
    seedOldSnapshot(outDir);
    try {
      const io = makeIo();
      const code = await runCli(["trace", GOAL, "--out", "out"], {
        env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: io.io,
        apiClient: traceApi(),
        stateFsOps: {
          onTraceBackupCleanupForTest: (index: number) => {
            if (index === 1) throw new Error("injected backup cleanup failure");
          },
        } as CliStateFsOps,
      });
      expect(code, `committed snapshot must still succeed; stderr=${io.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(`${io.stdout}${io.stderr}`).toContain("committed snapshot kept");
      expect(readFileSync(join(outDir, "trace.jsonl"), "utf8")).toContain(GOAL);
      expect(readFileSync(join(outDir, "trace.jsonl"), "utf8")).not.toContain('"old"');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("R30-02: trace export does not invoke PATH cc or load a runtime .node addon", async () => {
    const src = readFileSync(join(process.cwd(), "src/control/adapters/cli/dirfd-ops.ts"), "utf8");
    expect(src).not.toContain('"cc"');
    expect(src).not.toContain(".node");
    expect(src).toContain("execPath");
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r30-02-cc-"));
    const outDir = join(tmp, "out");
    const bin = join(tmp, "bin");
    mkdirSync(outDir, { mode: 0o700 });
    mkdirSync(bin, { mode: 0o700 });
    const marker = join(tmp, "cc-ran");
    writeFileSync(join(bin, "cc"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 });
    chmodSync(join(bin, "cc"), 0o755);
    seedOldSnapshot(outDir);
    try {
      const io = makeIo();
      const code = await runCli(["trace", GOAL, "--out", "out"], {
        env: { PATH: bin, CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: io.io,
        apiClient: traceApi(),
      });
      expect(code, `stderr=${io.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(existsSync(marker), "PATH cc must not run").toBe(false);
      expect(readFileSync(join(outDir, "trace.jsonl"), "utf8")).toContain(GOAL);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("control: a successful export commits all 3 artifacts from one coherent snapshot", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r28-06-ok-"));
    const outDir = join(tmp, "out");
    mkdirSync(outDir, { mode: 0o700 });
    seedOldSnapshot(outDir);
    try {
      const io = makeIo();
      const code = await runCli(["trace", GOAL, "--out", "out"], {
        env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: io.io,
        apiClient: traceApi(),
      });
      expect(code, `stderr=${io.stderr}`).toBe(EXIT_CODES.SUCCESS);
      const entries = readdirSync(outDir).filter((n) => n !== ".DS_Store" && n !== ".trace-export.lock").sort();
      expect(entries).toEqual([...TRACE_FILES].sort());
      // The new snapshot is coherent: trace.jsonl holds the new events and trace.head.json the new head.
      expect(readFileSync(join(outDir, "trace.jsonl"), "utf8")).toContain(GOAL);
      expect(readFileSync(join(outDir, "trace.jsonl"), "utf8")).not.toContain("old");
      expect(readFileSync(join(outDir, "trace.head.json"), "utf8")).not.toContain("old");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
