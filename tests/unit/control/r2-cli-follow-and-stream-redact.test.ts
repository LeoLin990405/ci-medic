// R2-4 Canon TDD tests for A2 C7, A1 Imp #1/#2/#3, and A2 Imp #3:
// - Persist original actor_role + kill_id on pending kills and reuse original role on --resume.
// - Distinguish POST 404 from confirmation-read 404 (never delete pending kill after POST 202).
// - Distinguish empty pending-kill dir from corrupt JSON records and unreadable dir.
// - Bound followGoal / waitForGoal to waitTimeoutMs even during hung fetchPage or hung post-timeout getGoal,
//   and drain historical terminal state via server clock without an extra 5 s client wait.
// - Stream-redact and bound host CommandRunner output to <= 1 MiB tail buffer incrementally using C1 createStreamRedactor.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sealKillStream, stoppedKillEvent } from "../../helpers/c1-kill-envelope.js";
import {
  ApiClientFactory,
  ApiHttpError,
  EXIT_CODES,
  followGoal,
  runCli,
  waitForGoal,
  type ApiClient,
  type CliContext,
} from "../../../src/control/index.js";
import { CommandRunnerFactory, removeReadOnlyTree, resetFixture } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "../intake/issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "../intake/nested-custody-harness.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const G1 = "g_01JD00000000000000000000G1";
const T1 = "t_01JD00000000000000000000T1";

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

describe("R2-4 CLI kill --resume role/corrupt hardening, follow wait/drain bounds, and streaming host redaction", () => {
  it("A2 C7: persists original actor_role and kill_id on admin-initiated single-goal kill and reuses admin token on --resume", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r2-role-resume-"));
    try {
      const seenTokens: string[] = [];
      let confirmReady = false;
      const api = makeFakeApi({
        killGoal: async (_goalId, _key, token) => {
          seenTokens.push(token);
          return { accepted: true, request_id: "r_1", kill_id: "kill-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
        },
        getGoal: async () => ({
          id: G1,
          state: confirmReady ? "stopped" : "classify",
          last_seq: confirmReady ? 3 : 1,
        }),
        getGoalEvents: async () => ({
          events: confirmReady
            ? sealKillStream([
                { goal_id: G1, goal_seq: 1, type: "outbox.enqueued", task_id: T1, payload: { kind: "start_worker", task_id: T1, outbox_id: "o_01JD00000000000000000000C1", idem_key: `start_worker:${T1}` } },
                { goal_id: G1, goal_seq: 2, type: "worker.exited", task_id: T1, payload: { task_id: T1, outbox_id: "o_01JD00000000000000000000C1", exit_code: null, signal: "SIGKILL", reason: "killed", duration_ms: 10, detail: "stopped" } },
                { goal_id: G1, goal_seq: 3, type: "goal.stopped", payload: { reason: "kill_switch", summary: "killed", side_effects: [] } },
              ])
            : [{ goal_id: G1, goal_seq: 1, type: "outbox.enqueued", task_id: T1, payload: { kind: "start_worker", task_id: T1, outbox_id: "o_01JD00000000000000000000C1", idem_key: `start_worker:${T1}` } }],
          next_after: null,
        }),
      });

      // Step 1: Initiate single-goal kill using ONLY CIMEDIC_TOKEN_ADMIN -> unconfirmed (exit 11)
      const io1 = makeIo();
      const code1 = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_ADMIN: "adm-token-only-0123456789abcdef01" },
        cwd: dataDir,
        io: io1.io,
        apiClient: api,
        killConfirmTimeoutMs: 30,
        pollIntervalMs: 5,
      });
      expect(code1).toBe(EXIT_CODES.NOT_CONFIRMED_IN_TIME);

      const pendingDir = join(dataDir, "cli/pending-kill");
      const files = readdirSync(pendingDir).filter((f) => f.endsWith(".json"));
      expect(files.length).toBe(1);
      const saved = JSON.parse(readFileSync(join(pendingDir, files[0]!), "utf8")) as Record<string, unknown>;
      expect(saved["actor_role"]).toBe("admin");
      expect(saved["kill_id"]).toBe("kill-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

      // Step 2: If only operator token is later set (admin missing), --resume MUST NOT send operator token!
      const io2 = makeIo();
      const code2 = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "op-token-later-0123456789abcdef01" },
        cwd: dataDir,
        io: io2.io,
        apiClient: api,
        killConfirmTimeoutMs: 50,
        pollIntervalMs: 5,
      });
      expect(code2).toBe(EXIT_CODES.AUTH_FAILED);
      expect(io2.err()).toContain("CIMEDIC_TOKEN_ADMIN");
      expect(seenTokens).toEqual(["adm-token-only-0123456789abcdef01"]);

      // Step 3: When BOTH operator AND admin tokens are set, --resume MUST use admin token (matching original role)!
      confirmReady = true;
      const io3 = makeIo();
      const code3 = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_TOKEN_OPERATOR: "op-token-later-0123456789abcdef01",
          CIMEDIC_TOKEN_ADMIN: "adm-token-only-0123456789abcdef01",
        },
        cwd: dataDir,
        io: io3.io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(code3).toBe(EXIT_CODES.SUCCESS);
      expect(seenTokens).toEqual([
        "adm-token-only-0123456789abcdef01",
        "adm-token-only-0123456789abcdef01",
      ]);
      expect(readdirSync(pendingDir).filter((f) => f.endsWith(".json"))).toEqual([]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 C7: preserves pending-kill record when POST kill succeeds (202) and confirmation read throws 404", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r2-confirm404-"));
    try {
      const api = makeFakeApi({
        killGoal: async () => ({
          accepted: true,
          request_id: "r_post_ok",
          kill_id: "kill-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        }),
        getGoalEvents: async () => {
          throw new ApiHttpError(404, "not_found", "not found", "r_ev_404");
        },
      });
      const io = makeIo();
      const code = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "op-token-0123456789abcdef01234567" },
        cwd: dataDir,
        io: io.io,
        apiClient: api,
        killConfirmTimeoutMs: 50,
        pollIntervalMs: 5,
      });
      expect(code).not.toBe(0);
      const pendingDir = join(dataDir, "cli/pending-kill");
      const files = readdirSync(pendingDir).filter((f) => f.endsWith(".json"));
      expect(files.length).toBe(1);
      const saved = JSON.parse(readFileSync(join(pendingDir, files[0]!), "utf8")) as Record<string, unknown>;
      expect(saved["kill_id"]).toBe("kill-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A1 Imp #1: kill --resume distinguishes corrupt records and unreadable directory from empty pending-kill dir while still attempting valid records", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r2-corrupt-"));
    const pendingDir = join(dataDir, "cli/pending-kill");
    mkdirSync(pendingDir, { recursive: true });
    try {
      // Case 1: Only a corrupt JSON record -> MUST NOT say "no pending kills" or exit 0
      writeFileSync(join(pendingDir, "00-corrupt.json"), "{ not valid json");
      const io1 = makeIo();
      const code1 = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "op-tok" },
        cwd: dataDir,
        io: io1.io,
        apiClient: makeFakeApi(),
      });
      expect(code1).not.toBe(0);
      expect(io1.out()).not.toContain("no pending kills");
      expect(io1.err()).toMatch(/corrupt/i);

      // Case 2: Corrupt record + 1 valid record -> valid record STILL runs and confirms, final exit is non-zero
      writeFileSync(
        join(pendingDir, "01-valid.json"),
        JSON.stringify({
          idempotency_key: "01-valid",
          scope: "goal",
          goal_id: G1,
          actor_role: "operator",
          api_url: "http://127.0.0.1:8787",
        }),
      );
      const resent: string[] = [];
      const api = makeFakeApi({
        killGoal: async (_gid, key) => {
          resent.push(key);
          return { accepted: true, request_id: "r_ok", kill_id: "kill-cccccccccccccccccccccccccccccccc" };
        },
        getGoal: async () => ({ id: G1, state: "stopped", last_seq: 1 }),
        getGoalEvents: async () => ({
          events: [stoppedKillEvent(G1)],
          next_after: null,
        }),
      });
      const io2 = makeIo();
      const code2 = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "op-tok" },
        cwd: dataDir,
        io: io2.io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(resent).toEqual(["01-valid"]);
      expect(existsSync(join(pendingDir, "01-valid.json"))).toBe(false);
      expect(code2).not.toBe(0);
      expect(io2.err()).toMatch(/corrupt/i);

      // Case 3: Unreadable pending-kill directory -> MUST NOT say "no pending kills" or exit 0
      chmodSync(pendingDir, 0o000);
      try {
        const io3 = makeIo();
        const code3 = await runCli(["kill", "--resume"], {
          env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "op-tok" },
          cwd: dataDir,
          io: io3.io,
          apiClient: api,
        });
        expect(code3).not.toBe(0);
        expect(io3.out()).not.toContain("no pending kills");
      } finally {
        chmodSync(pendingDir, 0o700);
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A1 Imp #2 / A2 Imp #3: enforces waitTimeoutMs during hung fetchPage and hung post-timeout getGoal, and drains historical terminal state via server clock without waiting 5s", async () => {
    // 1. Hung fetchPage MUST still time out right at waitTimeoutMs
    let receivedSignal: AbortSignal | undefined;
    const t0 = Date.now();
    const res1 = await followGoal({
      goalId: G1,
      waitTimeoutMs: 70,
      pollIntervalMs: 10,
      fetchPage: (_after, _limit, signal?: AbortSignal) => {
        receivedSignal = signal;
        return new Promise(() => undefined);
      },
      onEvent: () => undefined,
    });
    expect(res1.timedOut).toBe(true);
    expect(res1.terminal).toBeNull();
    expect(receivedSignal?.aborted).toBe(true);
    expect(Date.now() - t0).toBeLessThan(500);

    // 2. waitForGoal with hung getGoalEvents AND hung post-timeout getGoal MUST still return exit 11 promptly
    const io = makeIo();
    const api = makeFakeApi({
      getGoalEvents: () => new Promise(() => undefined),
      getGoal: () => new Promise(() => undefined),
    });
    const ctx: CliContext = {
      env: {},
      cwd: tmpdir(),
      dataDir: tmpdir(),
      io: io.io,
      getApiClient: () => api,
      compositionRoots: {},
      pollIntervalMs: 10,
      killConfirmTimeoutMs: 100,
      now: () => Date.now(),
    };
    const t1 = Date.now();
    const waitCode = await waitForGoal(G1, 0.07, "tok", ctx);
    expect(waitCode).toBe(EXIT_CODES.NOT_CONFIRMED_IN_TIME);
    expect(Date.now() - t1).toBeLessThan(800);

    // 3. Historical terminal state with server_now_ms > terminal.ts + 5 s drains immediately on poll 1 (0 sleeps)
    let sleeps = 0;
    const histRes = await followGoal({
      goalId: G1,
      fetchPage: async () => ({
        events: [
          { goal_id: G1, goal_seq: 1, type: "outbox.enqueued", ts: "2026-01-01T00:00:00.000Z", task_id: T1, payload: { kind: "start_worker", task_id: T1 } },
          { goal_id: G1, goal_seq: 2, type: "goal.stopped", ts: "2026-01-01T00:00:01.000Z", task_id: null, payload: { reason: "kill_switch", summary: "killed", side_effects: [] } },
        ],
        next_after: null,
        server_now_ms: Date.parse("2026-01-01T00:01:00.000Z"),
      }),
      onEvent: () => undefined,
      sleep: async () => {
        sleeps += 1;
      },
      nowMs: () => Date.parse("2026-01-01T00:00:02.000Z"),
    });
    expect(histRes.terminal?.state).toBe("stopped");
    expect(sleeps).toBe(0);
  }, 3000);

  it("A1 Imp #3: host CommandRunner incrementally stream-redacts cross-chunk secrets and bounds output tail to <= 1 MiB", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r2-stream-redact-"));
    let snapParent: string | null = null;
    try {
      const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
        entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
      };
      const shopEntry = lock.entries.find((f) => f.name === "shop")!;
      const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
      expect(snap.ok && snap.dir).toBeTruthy();
      snapParent = dirname(snap.dir!);

      const secretPartA = "sk-ant-api03-STREAMTEST";
      const secretPartB = "1234567890abcdef1234567890";
      const fullSecret = secretPartA + secretPartB;
      const script = [
        'const block = "A".repeat(65536) + "\\n";',
        "for (let i = 0; i < 36; i++) process.stdout.write(block);",
        `process.stdout.write("secret-split=" + ${JSON.stringify(secretPartA)});`,
        `process.stdout.write(${JSON.stringify(secretPartB)} + "\\n");`,
        'process.stdout.write("not ok 1 - tail-marker\\n# fail 2\\n");',
        "process.exitCode = 1;",
      ].join(" ");
      const argv = [process.execPath, "-e", script];

      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
      }).port;
      const res = await runner.run({
        snapshotDir: snap.dir!,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shopEntry,
        timeoutMs: 10_000,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
        knownSecrets: [fullSecret],
        maxOutputBytes: 1024 * 1024,
      } as Parameters<typeof runner.run>[0]);

      expect(res.status).toBe("exited");
      if (res.status !== "exited") return;
      expect(res.exitCode).toBe(1);
      expect(Buffer.byteLength(res.output, "utf8")).toBeLessThanOrEqual(1024 * 1024);
      expect(res.output.startsWith("…[truncated ")).toBe(true);
      expect(res.output).not.toContain(fullSecret);
      expect(res.output).toContain("[REDACTED:");
      expect(res.output).toContain("# fail 2");
    } finally {
      if (snapParent) removeReadOnlyTree(snapParent);
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 15_000);
});
