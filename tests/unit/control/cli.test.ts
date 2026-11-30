// D7 CLI unit tests: C7-CLI-01..05, C7-KILL-03, C7-TRC-02..03.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { sealKillStream } from "../../helpers/c1-kill-envelope.js";
import {
  ApiClientFactory,
  ApiHttpError,
  ApiUnreachableError,
  EXIT_CODES,
  runCli,
  type ApiClient,
} from "../../../src/control/index.js";

const G1 = "g_01JD00000000000000000000G1";
const T1 = "t_01JD00000000000000000000T1";
const R1 = "t_01JD00000000000000000000R1";

const SEVEN_CHECKS = [
  "fresh_clone_tests",
  "scope",
  "tests_untouched",
  "no_new_deps",
  "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted",
  "no_secrets_in_diff",
].map((id) => ({ id, ok: true, detail: "ok" }));

function buildChainedEvents(
  goalId: string,
  specs: Array<{ type: string; actor: string; task_id?: string | null; ts?: string; payload: Record<string, unknown> }>,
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
      ts: s.ts ?? `2026-11-28T00:00:0${Math.min(seq, 9)}.000Z`,
      task_id: s.task_id ?? null,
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

describe("D7 CLI (C7-CLI-01..05, C7-KILL-03, C7-TRC-02..03)", () => {
  it("C7-CLI-01a: --help lists the exact 14 exit codes and meanings", async () => {
    const { io, out } = makeIo();
    const code = await runCli(["--help"], { env: {}, cwd: tmpdir(), io });
    expect(code).toBe(0);

    const parsedCodes = new Set<number>();
    const exitSection = out().split("Exit codes:")[1] ?? "";
    for (const line of exitSection.split("\n")) {
      const m = /^\s*(\d+)\s{2,}(.+)$/.exec(line);
      if (m) {
        const n = Number(m[1]);
        expect(parsedCodes.has(n)).toBe(false);
        parsedCodes.add(n);
      }
    }
    expect([...parsedCodes].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 78, 130]);
    expect(EXIT_CODES.SUCCESS).toBe(0);
    expect(EXIT_CODES.CONFIG_ERROR).toBe(78);
    expect(EXIT_CODES.INTERRUPTED).toBe(130);
  });

  it("C7-CLI-01b: maps API status codes, unreachable, and missing token to exact exit codes", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-cli-1b-"));
    const baseEnv = {
      CIMEDIC_DATA_DIR: dataDir,
      CIMEDIC_TOKEN_VIEWER: "v-tok",
      CIMEDIC_TOKEN_OPERATOR: "o-tok",
      CIMEDIC_TOKEN_ADMIN: "a-tok",
    };

    const cases: Array<{ status: number; code: string; argv: string[]; expectedExit: number }> = [
      { status: 400, code: "bad_input", argv: ["goal", "show", G1], expectedExit: 2 },
      { status: 401, code: "unauthenticated", argv: ["goal", "show", G1], expectedExit: 6 },
      { status: 403, code: "forbidden", argv: ["kill", G1], expectedExit: 6 },
      { status: 409, code: "idempotency_conflict", argv: ["kill", G1], expectedExit: 8 },
      { status: 429, code: "too_many_active_goals", argv: ["goal", "submit", "--request-file", join(dataDir, "req.json")], expectedExit: 9 },
      { status: 503, code: "not_ready", argv: ["kill", G1], expectedExit: 7 },
    ];
    writeFileSync(join(dataDir, "req.json"), JSON.stringify({ idempotency_key: "k-12345678", body: { objective: "fix" } }));

    for (const c of cases) {
      const { io, err } = makeIo();
      const thrower = async () => {
        throw new ApiHttpError(c.status, c.code, c.code, "r_01JD0000000000000000000001");
      };
      const api = makeFakeApi({
        getGoal: thrower,
        killGoal: thrower,
        submitGoal: thrower,
      });
      const exit = await runCli(c.argv, { env: baseEnv, cwd: dataDir, io, apiClient: api });
      expect(exit, `${c.status}`).toBe(c.expectedExit);
      expect(err()).toContain(c.code);
      expect(err()).toContain("r_01JD0000000000000000000001");
    }

    // Connection refused -> exit 7, "api unreachable", no request_id
    {
      const { io, err } = makeIo();
      const api = makeFakeApi({
        getGoal: async () => {
          throw new ApiUnreachableError();
        },
      });
      const exit = await runCli(["goal", "show", G1], { env: baseEnv, cwd: dataDir, io, apiClient: api });
      expect(exit).toBe(7);
      expect(err()).toContain("api unreachable");
      expect(err()).not.toContain("request_id");
    }

    // Missing operator token (empty string, no admin) -> exit 6, no API call or local-ci run
    {
      const { io, err } = makeIo();
      let called = false;
      const exit = await runCli(["local-ci", "--scenario", "off-by-one"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "" },
        cwd: dataDir,
        io,
        localCiHandler: async () => {
          called = true;
          return 0;
        },
      });
      expect(exit).toBe(6);
      expect(err()).toContain("CIMEDIC_TOKEN_OPERATOR required");
      expect(called).toBe(false);
    }
  });

  it("C7-CLI-02a/b: goal submit --request-file, --wait outcomes (0/10/11), and goal show last-goal", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-cli-02-"));
    const env = { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_VIEWER: "v", CIMEDIC_TOKEN_OPERATOR: "o" };

    // No last goal yet
    {
      const { io, err } = makeIo();
      const exit = await runCli(["goal", "show"], { env, cwd: dataDir, io, apiClient: makeFakeApi() });
      expect(exit).toBe(2);
      expect(err()).toContain("no goal id given and no last goal recorded");
    }

    const reqFile = join(dataDir, "req.json");
    writeFileSync(reqFile, JSON.stringify({ idempotency_key: "lci-00000001", body: { objective: "Fix shop/off-by-one" } }));

    const finishedEvents = buildChainedEvents(G1, [
      { type: "goal.received", actor: "operator:operator", payload: { objective: "Fix shop/off-by-one" } },
      { type: "goal.finished", actor: "host", payload: { outcome: "fixed", summary: "ok" } },
    ]);

    const api = makeFakeApi({
      submitGoal: async () => ({ created: true, goal: { id: G1, state: "classify" } }),
      getGoalEvents: async (_id, opts) => ({
        events: finishedEvents.filter((e) => Number(e["goal_seq"]) > opts.after),
        next_after: finishedEvents.length,
        has_more: false,
      }),
      getGoal: async () => ({
        id: G1,
        state: "finished",
        size: "small",
        outcome: "fixed",
        stop_reason: null,
        budget: { tokens: 1000 },
        spent: { tokens: 100 },
      }),
    });

    const r1 = makeIo();
    const exit1 = await runCli(["goal", "submit", "--request-file", reqFile, "--wait"], {
      env,
      cwd: dataDir,
      io: r1.io,
      apiClient: api,
      pollIntervalMs: 1,
    });
    expect(exit1).toBe(0);
    expect(r1.out()).toContain(`created ${G1}`);
    expect(r1.out().trimEnd().split("\n").at(-1)).toContain("goal.finished outcome=fixed");

    // goal show uses saved last goal
    const rShow = makeIo();
    expect(await runCli(["goal", "show"], { env, cwd: dataDir, io: rShow.io, apiClient: api })).toBe(0);
    expect(rShow.out()).toContain("finished");
    expect(rShow.out()).toContain("small");
    expect(rShow.out()).toContain("fixed");

    // Stopped outcome -> exit 10
    const stoppedEvents = buildChainedEvents(G1, [
      { type: "goal.received", actor: "operator:operator", payload: { objective: "bad" } },
      { type: "goal.stopped", actor: "host", payload: { reason: "untrusted_instruction", summary: "blocked" } },
    ]);
    const rStop = makeIo();
    const exitStop = await runCli(["goal", "submit", "--request-file", reqFile, "--wait"], {
      env,
      cwd: dataDir,
      io: rStop.io,
      apiClient: makeFakeApi({
        submitGoal: async () => ({ created: false, goal: { id: G1, state: "stopped" } }),
        getGoalEvents: async (_id, opts) => ({
          events: stoppedEvents.filter((e) => Number(e["goal_seq"]) > opts.after),
          next_after: stoppedEvents.length,
          has_more: false,
        }),
      }),
      pollIntervalMs: 1,
    });
    expect(exitStop).toBe(10);
    expect(rStop.out()).toContain(`replayed ${G1}`);
    expect(rStop.out().trimEnd().split("\n").at(-1)).toContain("goal.stopped reason=untrusted_instruction");

    // Wait timeout -> exit 11
    const rTimeout = makeIo();
    const exitTimeout = await runCli(["goal", "submit", "--request-file", reqFile, "--wait", "--timeout", "0.02"], {
      env,
      cwd: dataDir,
      io: rTimeout.io,
      apiClient: makeFakeApi({
        submitGoal: async () => ({ created: true, goal: { id: G1, state: "working" } }),
        getGoalEvents: async () => ({ events: [], next_after: 0, has_more: false }),
        getGoal: async () => ({ id: G1, state: "working" }),
      }),
      pollIntervalMs: 5,
    });
    expect(exitTimeout).toBe(11);
    expect(rTimeout.err() + rTimeout.out()).toContain(`wait timed out, goal ${G1} still working`);
  });

  it("C7-CLI-03a: monitor renders fixed storyline with 7 checks and runaway storyline with [guard] prefix", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-cli-03-"));
    const env = { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_VIEWER: "v" };

    const fixedEvents = buildChainedEvents(G1, [
      { type: "goal.received", actor: "operator:operator", payload: { objective: "Fix shop/off-by-one" } },
      { type: "agent.decision", actor: "agent", payload: { kind: "classify", size: "small" } },
      { type: "policy.allowed", actor: "policy", payload: { action: "dispatch" } },
      { type: "worker.started", actor: "worker:mock", task_id: T1, payload: { task_id: T1, handle: "pid:42" } },
      { type: "worker.exited", actor: "worker:mock", task_id: T1, payload: { task_id: T1, exit_code: 0, reason: "exited" } },
      { type: "review.passed", actor: "reviewer", task_id: R1, payload: { task_id: R1, checks: SEVEN_CHECKS } },
      { type: "goal.finished", actor: "host", payload: { outcome: "fixed", summary: "done" } },
    ]);

    const r1 = makeIo();
    const exit1 = await runCli(["monitor", G1], {
      env,
      cwd: dataDir,
      io: r1.io,
      apiClient: makeFakeApi({
        getGoalEvents: async (_id, opts) => ({
          events: fixedEvents.filter((e) => Number(e["goal_seq"]) > opts.after),
          next_after: fixedEvents.length,
          has_more: false,
        }),
      }),
      pollIntervalMs: 1,
    });
    expect(exit1).toBe(0);
    expect(r1.out()).not.toContain("\u001b");
    const expectedOrder = [
      "goal.received",
      "agent.decision classify=small",
      "policy.allowed dispatch",
      "worker.started",
      "worker.exited 0",
      "review.passed",
      "fresh_clone_tests=ok",
      "no_secrets_in_diff=ok",
      "goal.finished outcome=fixed",
    ];
    let cursor = -1;
    for (const token of expectedOrder) {
      const idx = r1.out().indexOf(token, cursor + 1);
      expect(idx, `expected "${token}" after pos ${cursor}`).toBeGreaterThan(cursor);
      cursor = idx;
    }

    // Runaway storyline
    const levels = ["warn", "narrow_tools", "abort", "terminate", "stop"];
    const runawayEvents = buildChainedEvents(G1, [
      { type: "goal.received", actor: "operator:operator", payload: { objective: "loop" } },
      ...levels.map((level) => ({
        type: "guard.escalated",
        actor: "host",
        task_id: T1,
        payload: { level, detector: "repeat_tool_signature", observed: 3, threshold: 3 },
      })),
      { type: "goal.stopped", actor: "host", payload: { reason: "runaway_detected", summary: "stopped" } },
    ]);
    const r2 = makeIo();
    const exit2 = await runCli(["monitor", G1], {
      env,
      cwd: dataDir,
      io: r2.io,
      apiClient: makeFakeApi({
        getGoalEvents: async (_id, opts) => ({
          events: runawayEvents.filter((e) => Number(e["goal_seq"]) > opts.after),
          next_after: runawayEvents.length,
          has_more: false,
        }),
      }),
      pollIntervalMs: 1,
    });
    expect(exit2).toBe(0);
    for (const lvl of levels) {
      expect(r2.out()).toContain(`[guard] guard.escalated level=${lvl} detector=repeat_tool_signature`);
    }
    expect(r2.out()).toContain("[guard] goal.stopped reason=runaway_detected");
  });

  it("C7-KILL-03a/b: kill saves pending key on unconfirmed exit 11 and kill --resume confirms & clears pending-kill/", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-cli-kill-"));
    const env = { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "o", CIMEDIC_TOKEN_ADMIN: "a" };
    const seenKeys: string[] = [];

    let killedYet = false;
    const api = makeFakeApi({
      killGoal: async (_id, key) => {
        seenKeys.push(key);
        return { accepted: true, request_id: "r_1", kill_id: "kill-11111111111111111111111111111111" };
      },
      getGoalEvents: async () => {
        // R28-02: C1-complete stop-decisive payloads bound by (kind, task_id, outbox_id).
        const ob = "o_01JD00000000000000000000C1";
        const evs: Array<Record<string, unknown>> = [
          { goal_id: G1, goal_seq: 1, type: "task.created", task_id: T1, payload: { task_id: T1, role: "worker", workspace_ref: "wt-1" } },
          { goal_id: G1, goal_seq: 2, type: "outbox.enqueued", task_id: T1, payload: { kind: "start_worker", task_id: T1, outbox_id: ob, idem_key: `start_worker:${T1}` } },
          { goal_id: G1, goal_seq: 3, type: "worker.started", task_id: T1, payload: { task_id: T1, outbox_id: ob, claim_token: "c".repeat(32), sandbox: "worktree", workspace_ref: "ws/t1", handle: { host_id: "h1", pgid: 99 }, attempt: 1 } },
        ];
        if (killedYet) {
          evs.push(
            { goal_id: G1, goal_seq: 4, type: "worker.exited", task_id: T1, payload: { task_id: T1, outbox_id: ob, exit_code: null, signal: "SIGKILL", reason: "killed", duration_ms: 10, detail: "stopped" } },
            { goal_id: G1, goal_seq: 5, type: "goal.stopped", payload: { reason: "kill_switch", summary: "killed", side_effects: [] } },
          );
        }
        return { events: sealKillStream(evs), next_after: null, has_more: false };
      },
      getGoal: async () => ({
        id: G1,
        state: killedYet ? "stopped" : "working",
        last_seq: killedYet ? 5 : 3,
      }),
    });

    // Offline / unconfirmed -> exit 11, prints unknown, keeps pending key
    const r1 = makeIo();
    const exit1 = await runCli(["kill", G1], {
      env,
      cwd: dataDir,
      io: r1.io,
      apiClient: api,
      killConfirmTimeoutMs: 20,
      pollIntervalMs: 5,
    });
    expect(exit1).toBe(11);
    expect(r1.out()).toContain("unknown");
    expect(seenKeys.length).toBe(1);

    // Scheduler/Dispatcher come online -> kill --resume resends SAME key -> exit 0 and clears pending
    killedYet = true;
    const r2 = makeIo();
    const exit2 = await runCli(["kill", "--resume"], {
      env,
      cwd: dataDir,
      io: r2.io,
      apiClient: api,
      killConfirmTimeoutMs: 100,
      pollIntervalMs: 5,
    });
    expect(exit2).toBe(0);
    expect(seenKeys.length).toBe(2);
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect(r2.out()).toContain("gone (killed)");
    expect(r2.out()).toContain(`goal ${G1} stopped(kill_switch)`);
  });

  it("C7-TRC-02/03: trace exports files atomically, detects lying server, and verify-trace checks local files & malformed input", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-cli-trc-"));
    const outDir = join(dataDir, "exported");
    const env = { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_VIEWER: "v" };
    const events = buildChainedEvents(G1, [
      { type: "goal.received", actor: "operator:operator", payload: { objective: "Fix shop" } },
      { type: "review.passed", actor: "reviewer", task_id: R1, payload: { task_id: R1, checks: SEVEN_CHECKS } },
      { type: "goal.finished", actor: "host", payload: { outcome: "fixed", summary: "ok" } },
    ]);
    const h3 = String(events[2]!["hash"]);

    const api = makeFakeApi({
      getTrace: async () => ({
        goal_id: G1,
        generated_at: "2026-11-28T00:00:05.000Z",
        chain: { ok: true, length: 3, head: h3, head_seq: 3, first_bad_seq: null, reason: null, expected_head: null },
        events,
      }),
    });

    const rExp = makeIo();
    expect(await runCli(["trace", G1, "--out", outDir], { env, cwd: dataDir, io: rExp.io, apiClient: api })).toBe(0);
    expect(rExp.out()).toContain("chain ok");
    expect(rExp.out()).toContain(`chain head: ${h3} (seq 3, length 3)`);
    expect(JSON.parse(readFileSync(join(outDir, "trace.head.json"), "utf8"))).toEqual({ db_head: h3, db_head_seq: 3 });

    // Offline verify-trace on intact file -> exit 0
    const rOff = makeIo();
    expect(await runCli(["verify-trace", join(outDir, "trace.jsonl")], { env, cwd: dataDir, io: rOff.io })).toBe(0);
    expect(rOff.out()).toContain("chain ok");

    // Lying server -> exit 5 + verdict mismatch
    const tampered = structuredClone(events);
    (tampered[1]!["payload"] as Record<string, unknown>)["tampered"] = true;
    const rLie = makeIo();
    const exitLie = await runCli(["trace", G1, "--verify"], {
      env,
      cwd: dataDir,
      io: rLie.io,
      apiClient: makeFakeApi({
        getTrace: async () => ({
          goal_id: G1,
          generated_at: "2026-11-28T00:00:05.000Z",
          chain: { ok: true, length: 3, head: h3, head_seq: 3, first_bad_seq: null, reason: null, expected_head: null },
          events: tampered,
        }),
      }),
    });
    expect(exitLie).toBe(5);
    expect(rLie.out() + rLie.err()).toContain("server/offline verdict mismatch");

    // Malformed trace file line 3 -> exit 2
    const badPath = join(dataDir, "bad.jsonl");
    writeFileSync(badPath, `${JSON.stringify(events[0])}\n${JSON.stringify(events[1])}\n{not-json\n`);
    const rBad = makeIo();
    expect(await runCli(["verify-trace", badPath], { env, cwd: dataDir, io: rBad.io })).toBe(2);
    expect(rBad.err()).toContain("invalid trace file: line 3");

    // Empty trace file -> exit 2
    const emptyPath = join(dataDir, "empty.jsonl");
    writeFileSync(emptyPath, "");
    const rEmpty = makeIo();
    expect(await runCli(["verify-trace", emptyPath], { env, cwd: dataDir, io: rEmpty.io })).toBe(2);
    expect(rEmpty.err()).toContain("empty trace");

    // Bad --expect-head -> exit 2
    const rBadHead = makeIo();
    expect(
      await runCli(["verify-trace", join(outDir, "trace.jsonl"), "--expect-head", "xyz"], {
        env,
        cwd: dataDir,
        io: rBadHead.io,
      }),
    ).toBe(2);
    expect(rBadHead.err()).toContain("invalid --expect-head");
  });

  it("C7-CLI-05a: factories command reads live registries for both composition roots and marks test-only kinds", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      const { io, out } = makeIo();
      const exit = await runCli(["factories"], {
        env: { NODE_ENV: "production" },
        cwd: tmpdir(),
        io,
        compositionRoots: {
          "src/main.ts": {
            SecretProvider: { kinds: () => ["env", "fake"] },
          },
          "src/cli-main.ts": {
            ApiClientFactory,
            CommandRunnerFactory: { kinds: () => ["host", "fake"] },
          },
        },
      });
      expect(exit).toBe(0);
      expect(out()).toContain("src/main.ts");
      expect(out()).toContain("src/cli-main.ts");
      expect(out()).toContain("ApiClientFactory: http, fake (test only)");
      expect(out()).toContain("CommandRunnerFactory: host, fake (test only)");
      expect(out()).toContain("SecretProvider env");
      expect(out()).toContain("SecretProvider fake");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
