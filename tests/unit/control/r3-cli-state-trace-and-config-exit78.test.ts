// R3-3 TDD tests:
// - A1-#5 / A2-#4: kill --resume rejects FIFO/symlink/oversize/key-mismatch non-blockingly, anchors writes/deletes, and still resumes valid records.
// - A1-#6 / A2-Imp4: offline verify-trace distinguishes trace.head.json ENOENT from corrupt/invalid/symlink head files (exit 2, never chain ok).
// - A1-#10: CLI config validation errors map to EXIT_CODES.CONFIG_ERROR (78) from both runLocalCi and real src/cli-main.ts entrypoint.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { stoppedKillEvent } from "../../helpers/c1-kill-envelope.js";
import {
  ApiClientFactory,
  EXIT_CODES,
  runCli,
  type ApiClient,
} from "../../../src/control/index.js";
import { savePendingKill } from "../../../src/control/adapters/cli/cli-state.js";
import { CommandRunnerFactory, runLocalCi } from "../../../src/intake/index.js";

const REPO_ROOT = resolve(process.cwd());
const G1 = "g_01JD00000000000000000000G1";

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
      isTTY: false,
    },
    out: () => stdout,
    err: () => stderr,
  };
}

function makeFakeApi(overrides: Partial<ApiClient> = {}): ApiClient {
  return ApiClientFactory.create("fake", { handler: overrides }).port;
}

function buildChainedEvents(
  goalId: string,
  specs: Array<{ type: string; actor: string; payload: Record<string, unknown> }>,
) {
  const out: Array<Record<string, unknown>> = [];
  let prev = genesisHash(goalId);
  specs.forEach((s, i) => {
    const seq = i + 1;
    const ev: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id: `e_01JD000000000000000000${String(seq).padStart(4, "0")}`,
      ts: `2026-11-28T00:00:0${Math.min(seq, 9)}.000Z`,
      task_id: null,
      causation_id: seq === 1 ? null : "e_01JD0000000000000000000001",
      type: s.type,
      v: 1,
      actor: s.actor,
      payload: s.payload,
      payload_sha256: payloadSha256(s.payload),
      idem_key: `k:${seq}`,
      prev_hash: prev,
    };
    ev["hash"] = eventHash(ev);
    prev = String(ev["hash"]);
    out.push(ev);
  });
  return out;
}

describe("R3-3 pending-kill state hardening, offline trace.head.json validation, and CLI config exit 78", () => {
  it("A1-#5 / A2-#4: kill --resume does not hang on a FIFO, rejects symlink/oversize/key-mismatch records, anchors deletes inside pending-kill, and still resumes valid records", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r3-pending-"));
    const dataDir = join(tmp, "data");
    const pendingDir = join(dataDir, "cli", "pending-kill");
    mkdirSync(pendingDir, { recursive: true });
    const outsideSentinel = join(tmp, "outside-target.json");
    writeFileSync(outsideSentinel, JSON.stringify({ idempotency_key: "01-symlink-key", scope: "goal", goal_id: G1 }));

    try {
      // 1. Real FIFO named *.json inside pending-kill/ — opening without O_NONBLOCK hangs forever!
      const fifoPath = join(pendingDir, "00-blocker-fifo.json");
      const mk = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
      expect(mk.status).toBe(0);

      // Verify in a bounded child process that inspectPendingKills does NOT block on the FIFO.
      const probeScript = join(tmp, "probe-fifo.mjs");
      writeFileSync(
        probeScript,
        [
          `import { register } from "node:module";`,
          `import { pathToFileURL } from "node:url";`,
          `await register(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}, pathToFileURL(${JSON.stringify(probeScript)}).href);`,
          `const { inspectPendingKills } = await import(${JSON.stringify(join(REPO_ROOT, "src/control/adapters/cli/cli-state.ts"))});`,
          `const res = inspectPendingKills(${JSON.stringify(dataDir)});`,
          `console.log(JSON.stringify(res));`,
        ].join("\n"),
      );
      const probeRes = spawnSync(process.execPath, [probeScript], {
        encoding: "utf8",
        timeout: 2_500,
      });
      expect(probeRes.error).toBeUndefined();
      expect(probeRes.status).toBe(0);
      const fifoInspected = JSON.parse(probeRes.stdout.trim()) as {
        records: unknown[];
        corruptFiles: string[];
      };
      expect(fifoInspected.records).toEqual([]);
      expect(fifoInspected.corruptFiles.some((f) => f.includes("00-blocker-fifo.json"))).toBe(true);

      // 2. Symlink pointing outside pending-kill/
      symlinkSync(outsideSentinel, join(pendingDir, "01-symlink-key.json"));

      // 3. Oversized (> 64 KiB) file
      writeFileSync(
        join(pendingDir, "02-oversize-key.json"),
        JSON.stringify({
          idempotency_key: "02-oversize-key",
          scope: "goal",
          goal_id: G1,
          padding: "x".repeat(70_000),
        }),
      );

      // 4. Key/filename mismatch & path traversal key attempting to escape pending-kill/
      writeFileSync(
        join(pendingDir, "03-mismatch.json"),
        JSON.stringify({
          idempotency_key: "../../outside-target",
          scope: "goal",
          goal_id: G1,
          actor_role: "operator",
        }),
      );

      // 5. One valid, filename-matched record that MUST still be resumed and confirmed
      writeFileSync(
        join(pendingDir, "04-valid-key-01.json"),
        JSON.stringify({
          idempotency_key: "04-valid-key-01",
          scope: "goal",
          goal_id: G1,
          actor_role: "operator",
          api_url: "http://127.0.0.1:8787",
        }),
      );

      const resentKeys: string[] = [];
      const api = makeFakeApi({
        killGoal: async (_gid, key) => {
          resentKeys.push(key);
          return { accepted: true, request_id: "r_ok", kill_id: "kill-11111111111111111111111111111111" };
        },
        getGoal: async () => ({ id: G1, state: "stopped", last_seq: 1 }),
        getGoalEvents: async () => ({
          events: [stoppedKillEvent(G1)],
          next_after: null,
        }),
      });

      const io = makeIo();
      const code = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "op-token-0123456789abcdef01234567" },
        cwd: dataDir,
        io: io.io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });

      // Valid record WAS resumed and deleted; bad records were rejected; outside sentinel untouched.
      expect(resentKeys).toEqual(["04-valid-key-01"]);
      expect(existsSync(join(pendingDir, "04-valid-key-01.json"))).toBe(false);
      expect(existsSync(outsideSentinel)).toBe(true);
      expect(readFileSync(outsideSentinel, "utf8")).toContain("01-symlink-key");
      expect(code).not.toBe(0);
      expect(io.err()).toContain("00-blocker-fifo.json");
      expect(io.err()).toContain("01-symlink-key.json");
      expect(io.err()).toContain("02-oversize-key.json");
      expect(io.err()).toContain("03-mismatch.json");

      // Direct savePendingKill MUST reject path-traversal or invalid idempotency keys
      expect(() =>
        savePendingKill(dataDir, {
          idempotency_key: "../../escape-write",
          scope: "goal",
          goal_id: G1,
        }),
      ).toThrow(/idempotency/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1-#6 / A2-Imp4: offline verify-trace fails with exit 2 when trace.head.json is corrupt, invalid, or dangling symlink, and only skips when ENOENT", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r3-head-"));
    try {
      const events = buildChainedEvents(G1, [
        { type: "goal.received", actor: "operator:operator", payload: { objective: "Fix shop" } },
        { type: "worker.progress", actor: "host", payload: { worker_count: 1 } },
        { type: "goal.finished", actor: "host", payload: { outcome: "fixed", summary: "ok" } },
      ]);
      const h3 = String(events[2]!["hash"]);

      // Truncated prefix (first 2 of 3 events): self-consistent on its own, fails against seq 3 head.
      const truncatedJsonl = `${JSON.stringify(events[0])}\n${JSON.stringify(events[1])}\n`;

      // Case 1: Intact trace.head.json -> detects truncation (exit 5)
      const dirIntact = join(tmp, "intact");
      mkdirSync(dirIntact, { recursive: true });
      writeFileSync(join(dirIntact, "trace.jsonl"), truncatedJsonl);
      writeFileSync(join(dirIntact, "trace.head.json"), JSON.stringify({ db_head: h3, db_head_seq: 3 }));
      const ioIntact = makeIo();
      const codeIntact = await runCli(["verify-trace", join(dirIntact, "trace.jsonl")], {
        env: { CIMEDIC_DATA_DIR: tmp },
        cwd: tmp,
        io: ioIntact.io,
      });
      expect(codeIntact).toBe(EXIT_CODES.TRACE_INTEGRITY_FAILURE);

      // Case 2: Corrupt JSON trace.head.json -> MUST exit 2 (USAGE_OR_INPUT), NOT 0 / chain ok!
      const dirCorrupt = join(tmp, "corrupt");
      mkdirSync(dirCorrupt, { recursive: true });
      writeFileSync(join(dirCorrupt, "trace.jsonl"), truncatedJsonl);
      writeFileSync(join(dirCorrupt, "trace.head.json"), "{ broken json");
      const ioCorrupt = makeIo();
      const codeCorrupt = await runCli(["verify-trace", join(dirCorrupt, "trace.jsonl")], {
        env: { CIMEDIC_DATA_DIR: tmp },
        cwd: tmp,
        io: ioCorrupt.io,
      });
      expect(codeCorrupt).toBe(EXIT_CODES.USAGE_OR_INPUT);
      expect(ioCorrupt.out()).not.toContain("chain ok");
      expect(ioCorrupt.err()).toMatch(/trace\.head\.json/i);

      // Case 3: Malformed db_head field -> MUST exit 2
      const dirBadField = join(tmp, "badfield");
      mkdirSync(dirBadField, { recursive: true });
      writeFileSync(join(dirBadField, "trace.jsonl"), truncatedJsonl);
      writeFileSync(join(dirBadField, "trace.head.json"), JSON.stringify({ db_head: "not-hex", db_head_seq: 3 }));
      const ioBadField = makeIo();
      const codeBadField = await runCli(["verify-trace", join(dirBadField, "trace.jsonl")], {
        env: { CIMEDIC_DATA_DIR: tmp },
        cwd: tmp,
        io: ioBadField.io,
      });
      expect(codeBadField).toBe(EXIT_CODES.USAGE_OR_INPUT);
      expect(ioBadField.out()).not.toContain("chain ok");

      // Case 4: Dangling symlink trace.head.json -> MUST exit 2
      const dirSymlink = join(tmp, "symlink");
      mkdirSync(dirSymlink, { recursive: true });
      writeFileSync(join(dirSymlink, "trace.jsonl"), truncatedJsonl);
      symlinkSync(join(tmp, "does-not-exist-head.json"), join(dirSymlink, "trace.head.json"));
      const ioSymlink = makeIo();
      const codeSymlink = await runCli(["verify-trace", join(dirSymlink, "trace.jsonl")], {
        env: { CIMEDIC_DATA_DIR: tmp },
        cwd: tmp,
        io: ioSymlink.io,
      });
      expect(codeSymlink).toBe(EXIT_CODES.USAGE_OR_INPUT);
      expect(ioSymlink.out()).not.toContain("chain ok");

      // Case 5: Genuinely absent trace.head.json (ENOENT) -> validates event prefix and exits 0
      const dirAbsent = join(tmp, "absent");
      mkdirSync(dirAbsent, { recursive: true });
      writeFileSync(join(dirAbsent, "trace.jsonl"), truncatedJsonl);
      const ioAbsent = makeIo();
      const codeAbsent = await runCli(["verify-trace", join(dirAbsent, "trace.jsonl")], {
        env: { CIMEDIC_DATA_DIR: tmp },
        cwd: tmp,
        io: ioAbsent.io,
      });
      expect(codeAbsent).toBe(EXIT_CODES.SUCCESS);
      expect(ioAbsent.out()).toContain("chain ok");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1-#10: CLI config validation errors return exit code 78 from both runLocalCi and real src/cli-main.ts", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r3-cfg78-"));
    try {
      // 1. Direct runLocalCi with invalid boolean env -> exit 78, 0 exec
      const dataDir1 = join(tmp, "data1");
      let execCalls = 0;
      let directErr = "";
      const directCode = await runLocalCi(["--scenario", "off-by-one"], {
        repoRoot: REPO_ROOT,
        env: {
          CIMEDIC_FLAG_SANDBOX_CONTAINER: "maybe",
          CIMEDIC_DATA_DIR: dataDir1,
          PATH: process.env["PATH"] ?? "",
        },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => {
            execCalls += 1;
            return { status: "exited", exitCode: 0, output: "" };
          },
        }).port,
        stdout: () => undefined,
        stderr: (s) => {
          directErr += s;
        },
        submitGoal: async () => ({ created: true, goalId: "g_never" }),
      });
      expect(directCode).toBe(EXIT_CODES.CONFIG_ERROR);
      expect(directErr).toMatch(/CIMEDIC_FLAG_SANDBOX_CONTAINER/i);
      expect(execCalls).toBe(0);

      // 2. Real src/cli-main.ts subprocess with invalid sandbox flag -> exits 78
      const dataDir2 = join(tmp, "data2");
      const realEnvRes = spawnSync(
        process.execPath,
        [join(REPO_ROOT, "src/cli-main.ts"), "local-ci", "--scenario", "off-by-one"],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 10_000,
          env: {
            PATH: process.env["PATH"] ?? "",
            HOME: process.env["HOME"] ?? tmp,
            CIMEDIC_DATA_DIR: dataDir2,
            CIMEDIC_TOKEN_OPERATOR: "op-token-0123456789abcdef01234567",
            CIMEDIC_FLAG_SANDBOX_CONTAINER: "maybe",
          },
        },
      );
      expect(realEnvRes.status).toBe(78);
      expect(realEnvRes.stderr).toMatch(/CIMEDIC_FLAG_SANDBOX_CONTAINER/i);
      expect(existsSync(join(dataDir2, "fixtures-work"))).toBe(false);

      // 3. Real src/cli-main.ts subprocess with unreadable/symlink CIMEDIC_CONFIG -> exits 78
      const realFile = join(tmp, "real.yaml");
      writeFileSync(realFile, "flags:\n  sandbox.container: false\n");
      const symCfg = join(tmp, "sym-config.yaml");
      symlinkSync(realFile, symCfg);
      const realSymRes = spawnSync(
        process.execPath,
        [join(REPO_ROOT, "src/cli-main.ts"), "local-ci", "--scenario", "off-by-one"],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 10_000,
          env: {
            PATH: process.env["PATH"] ?? "",
            HOME: process.env["HOME"] ?? tmp,
            CIMEDIC_DATA_DIR: join(tmp, "data3"),
            CIMEDIC_TOKEN_OPERATOR: "op-token-0123456789abcdef01234567",
            CIMEDIC_CONFIG: symCfg,
          },
        },
      );
      expect(realSymRes.status).toBe(78);
      expect(realSymRes.stderr).toMatch(/invalid config/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
