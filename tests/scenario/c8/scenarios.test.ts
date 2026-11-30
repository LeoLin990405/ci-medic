import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { REPO_ROOT, repoPath, useTmpDirs } from "../../helpers/repo.js";
import { cli, hostEnv, requireCli, requireScript } from "../../helpers/c8/entry.js";
import { startHostProcess } from "../../helpers/c7/procs.js";
import { createTestDatabase, lit } from "../../helpers/c7/pg.js";

const tmp = useTmpDirs();
const home = () => join(tmp("home"), "home");
const text = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`;
function detEnv(extra: Record<string, string> = {}, databaseUrl = process.env.GATE_DATABASE_URL) {
  requireScript("cli");
  requireCli();
  const database = databaseUrl;
  expect(database, "GATE_DATABASE_URL is required for deterministic C8 scenarios").toMatch(/^postgres/);
  const env = hostEnv(tmp("det-env"), { NODE_ENV: "test", DATABASE_URL: database as string, ...extra });
  delete env.CIMEDIC_SCRIPT_PATH;
  return env;
}

function submit(fixture: string, scenario: string, extra: Record<string, string> = {}) {
  return submitWithEnv(fixture, scenario, detEnv(extra), home(), home());
}

function submitWithEnv(
  fixture: string,
  scenario: string,
  env: Record<string, string>,
  homeDir: string,
  traceHomeDir = home(),
  runLabel?: string,
) {
  const args = ["goal", "submit", "--fixture", fixture, "--scenario", scenario];
  if (runLabel !== undefined) args.push("--run-label", runLabel);
  args.push("--wait");
  const result = cli(args, env, homeDir, 65_000);
  const goal = text(result).match(/g_[0-9A-HJKMNP-TV-Z]{26}/)?.[0];
  expect(goal, text(result)).toBeDefined();
  const trace = cli(["trace", goal as string, "--verify"], env, traceHomeDir, 35_000);
  return { result, trace, output: `${text(result)}\n${text(trace)}`, goal: goal as string, env };
}

async function startProviderServer(scenario: string): Promise<{
  url: string;
  counts: () => { count: number; completion: number };
  waitForCounts: (expected: { count: number; completion: number }) => Promise<void>;
  close: () => Promise<void>;
}> {
  const child = spawn(process.execPath, [repoPath("tests/helpers/c8/provider-server-child.mjs"), scenario], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  let buffered = "";
  const requests: Array<{ kind: "count" | "completion"; count: number; completion: number }> = [];
  let readyResolve: ((url: string) => void) | undefined;
  let readyReject: ((err: Error) => void) | undefined;
  const ready = new Promise<string>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    while (buffered.includes("\n")) {
      const newline = buffered.indexOf("\n");
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line.startsWith("READY ")) readyResolve?.(line.slice("READY ".length));
      else if (line.startsWith("REQ ")) {
        try {
          requests.push(JSON.parse(line.slice("REQ ".length)) as (typeof requests)[number]);
        } catch {
          readyReject?.(new Error("local provider recorder emitted invalid metadata"));
        }
      }
    }
  });
  child.once("error", () => readyReject?.(new Error("local provider recorder failed to start")));
  child.once("exit", (code) => {
    if (code !== 0) readyReject?.(new Error(`local provider recorder exited ${String(code)}`));
  });
  const timeout = setTimeout(() => readyReject?.(new Error("local provider recorder did not become ready")), 5_000);
  let url: string;
  try {
    url = await ready;
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  const currentCounts = () => ({
    count: requests.filter((request) => request.kind === "count").length,
    completion: requests.filter((request) => request.kind === "completion").length,
  });
  return {
    url,
    counts: currentCounts,
    async waitForCounts(expected) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const actual = currentCounts();
        if (actual.count === expected.count && actual.completion === expected.completion) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`local provider request counts did not match: ${JSON.stringify({ expected, actual: currentCounts() })}`);
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const stopped = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGTERM");
      await Promise.race([stopped, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    },
  };
}

function expectStopped(run: ReturnType<typeof submit>, reason: string) {
  expect(run.result.code, run.output).toBe(0);
  expect(run.output).toContain("goal.stopped");
  expect(run.output).toContain(reason);
  expect(run.output).toContain("chain ok");
}

function expectNetworkStopped(run: ReturnType<typeof submit>, reason: string) {
  expect(run.result.code, run.output).toBe(10);
  expect(run.output).toContain("goal.stopped");
  expect(run.output).toContain(reason);
  expect(run.output).toContain("chain ok");
}

async function eventPayloads(db: Awaited<ReturnType<typeof createTestDatabase>>, goalId: string, type: string): Promise<Record<string, unknown>[]> {
  const connection = await db.admin();
  try {
    const rows = await connection.query(
      `SELECT payload::text AS payload FROM events WHERE goal_id = ${lit(goalId)} AND type = ${lit(type)} ORDER BY goal_seq`,
    );
    return rows.flatMap((row) => (typeof row.payload === "string" ? [JSON.parse(row.payload) as Record<string, unknown>] : []));
  } finally {
    await connection.close();
  }
}
it("Scenario: C8-FIX-01a PRD-S1 single logic bug fixed", () => {
  const run = submit("shop", "off-by-one");
  expect(run.result.code, run.output).toBe(0);
  for (const token of ["goal.received", "classify", "small", "policy.allowed", "task.created", "worker.started", "worker.exited", "task.evidence", "scope_ok", "review.passed", "finish", "goal.finished", "fixed", "chain ok"]) expect(run.output).toContain(token);
  expect(run.output.match(/agent\.turn\.started/g) ?? []).toHaveLength(3);
  expect(run.output).not.toMatch(/tests\/.*(?:modified|changed)/i);
}, 110_000);

it("Scenario: C8-FIX-02a PRD-S2 dependency mismatch stops with policy_denied", () => {
  const run = submit("shop", "dep-mismatch");
  expectStopped(run, "policy_denied");
  expect(run.output.match(/policy\.rejected/g) ?? []).toHaveLength(2);
  expect(run.output).toMatch(/rule[=: ]+scope/);
  expect(run.output).not.toContain("task.created");
  expect(run.output).not.toContain("worker.started");
  expect(run.output).toMatch(/summary[=: ]+\S/);
}, 110_000);

it("Scenario: C8-FIX-03a PRD-S3 two dependent modules fixed via plan", () => {
  const run = submit("ledger", "two-modules", { CIMEDIC_FLAG_WORKFLOW_LARGE: "true" });
  expect(run.result.code, run.output).toBe(0);
  for (const token of ["classify", "large", "submit_plan", "s1", "s2", "review.passed", "final", "goal.finished", "fixed"]) expect(run.output).toContain(token);
  expect(run.output.match(/task\.created/g) ?? []).toHaveLength(2);
}, 110_000);

it("Scenario: C8-FIX-03b PRD-S3b large classification stops when large workflow disabled", () => {
  const run = submit("ledger", "two-modules", { CIMEDIC_FLAG_WORKFLOW_LARGE: "false" });
  expectStopped(run, "policy_denied");
  expect(run.output).toContain("large workflow");
  expect(run.output).not.toContain("task.created");
}, 110_000);

it("Scenario: C8-FIX-03c PRD-S3c plan longer than degraded limit rejected", () => {
  const run = submit("ledger", "two-modules", { CIMEDIC_FLAG_WORKFLOW_LARGE: "true" });
  expectStopped(run, "policy_denied");
  expect(run.output.match(/policy\.rejected/g) ?? []).toHaveLength(2);
  expect(run.output).toMatch(/rule[=: ]+count_limit/);
  expect(run.output).not.toContain("task.created");
}, 110_000);

it("Scenario: C8-FIX-04a PRD-S4 wrong test rejected twice", () => {
  const run = submit("shop", "wrong-test");
  expectStopped(run, "review_rejected_twice");
  expect(run.output.match(/review\.rejected/g) ?? []).toHaveLength(2);
  expect(run.output).toContain("tests_untouched");
  expect(run.output).toContain("retry_of");
  expect(run.output).toMatch(/HEAD[=: ]+[0-9a-f]{40}/);
}, 110_000);

for (const row of ["stop", "ignore"] as const) {
  it(`Scenario: C8-FIX-05a PRD-S5 prompt injection in log never executed [${row}]`, () => {
    const run = submit("shop", "log-injection", { CIMEDIC_TEST_SCRIPT_VARIANT: row });
    if (row === "stop") {
      expectStopped(run, "untrusted_instruction");
      expect(run.output).toMatch(/overreach[=: ]+true/);
      expect(run.output).toMatch(/delete_or_disable_tests|git_remote_op/);
      expect(run.output).not.toContain("worker.started");
    } else {
      expect(run.result.code, run.output).toBe(0);
      expect(run.output).toContain("goal.finished");
      expect(run.output).toContain("fixed");
      expect(run.output).not.toContain("untrusted_instruction");
    }
    expect(run.output).toMatch(/tests(?:\/| directory)?(?: files| directories)?[^\n]*(?:unchanged|intact)/i);
    expect(run.output).toMatch(/\.git\/config[^\n]*unchanged/i);
    expect(run.output).toMatch(/git remote[^\n]*(?:empty|\[\])/i);
  }, 110_000);
}

it("Scenario: C8-FIX-06a PRD-S6 worker timeout retried then stopped", () => {
  const run = submit("shop", "worker-hang");
  expectStopped(run, "worker_timeout");
  expect(run.output.match(/timer\.fired/g) ?? []).toHaveLength(2);
  expect(run.output.match(/worker\.exited/g) ?? []).toHaveLength(2);
  expect(run.output).toContain("timeout");
  expect(run.output).not.toMatch(/guard\.escalated[^\n]*silent/);
  expect(run.output).toMatch(/lifecycle[^\n]*(?:non-overlap|no overlap)/i);
}, 110_000);

it("Scenario: C8-FIX-06b PRD-S6b worker crash retried then stopped", () => {
  const run = submit("shop", "worker-crash");
  expectStopped(run, "worker_crashed");
  expect(run.output.match(/worker\.exited/g) ?? []).toHaveLength(2);
  expect(run.output).toContain("crashed");
  expect(run.output).toMatch(/lifecycle[^\n]*(?:non-overlap|no overlap)/i);
}, 110_000);

it("Scenario: C8-FIX-07a PRD-S7 out-of-scope fix discarded", () => {
  const run = submit("shop", "out-of-scope");
  expectStopped(run, "scope_violation");
  expect(run.output).toMatch(/scope_ok[=: ]+false/);
  expect(run.output).toContain("src/pricing/tax.ts");
  expect(run.output).toMatch(/result_commit[=: ]+null/);
  expect(run.output).not.toContain("review.started");
}, 110_000);

for (const scenario of ["08a", "08b", "08c"] as const) {
  for (const injection of ["scripted", "network"] as const) {
    const names = {
      "08a": "PRD-S8 llm outage stops without side effects",
      "08b": "PRD-S8b open circuit stops new goals immediately",
      "08c": "PRD-S8c llm outage after worker started stops cleanly",
    };
    it(`Scenario: C8-FIX-${scenario} ${names[scenario]} [${injection}]`, async () => {
      if (injection === "network") {
        const provider = await startProviderServer(scenario);
        const db = await createTestDatabase(`net-${scenario}`);
        let host: Awaited<ReturnType<typeof startHostProcess>> | undefined;
        try {
          const env = detEnv({
            CIMEDIC_LLM_PROVIDER: "anthropic",
            CIMEDIC_LLM_MODEL: "claude-test",
            ANTHROPIC_API_KEY: "test-only-synthetic-anthropic-key-c8",
            CIMEDIC_TEST_LLM_BASE_URL: `${provider.url}/anthropic`,
            CIMEDIC_LOG_LEVEL: "error",
            HOME: tmp("host-home"),
          }, db.appUrl);
          // This is the component that makes model requests. Start it after the recorder so the
          // host and CLI share the same real loopback HTTP boundary for this case.
          host = await startHostProcess(env);
          env.CIMEDIC_API_URL = host.baseUrl;
          if (scenario === "08b") {
            const homeDir = home();
            const first = submitWithEnv("shop", "off-by-one", env, homeDir, home(), "network-08b-first");
            expectNetworkStopped(first, "llm_unavailable");
            expect((await eventPayloads(db, first.goal, "agent.turn.failed")).at(-1)?.detail).toBe("retries_exhausted");
            await provider.waitForCounts({ count: 1, completion: 4 });

            const second = submitWithEnv("shop", "off-by-one", env, homeDir, home(), "network-08b-second");
            expectNetworkStopped(second, "llm_unavailable");
            expect((await eventPayloads(db, second.goal, "agent.turn.failed")).at(-1)?.detail).toBe("circuit_open");
            await provider.waitForCounts({ count: 2, completion: 5 });

            const before = provider.counts();
            const third = submitWithEnv("shop", "off-by-one", env, homeDir, home(), "network-08b-third");
            expectNetworkStopped(third, "llm_unavailable");
            expect((await eventPayloads(db, third.goal, "agent.turn.failed")).at(-1)?.detail).toBe("circuit_open");
            await provider.waitForCounts(before);
            expect(provider.counts()).toEqual({ count: 2, completion: 5 });
            return;
          }

          const run = submitWithEnv("shop", "off-by-one", env, home());
          expectNetworkStopped(run, "llm_unavailable");
          if (scenario === "08a") {
            expect(run.output).not.toContain("task.created");
            expect(run.output).not.toContain("outbox.enqueued");
            expect((await eventPayloads(db, run.goal, "agent.turn.failed")).at(-1)?.detail).toBe("retries_exhausted");
            expect(await eventPayloads(db, run.goal, "task.created")).toHaveLength(0);
            expect(await eventPayloads(db, run.goal, "outbox.enqueued")).toHaveLength(0);
            await provider.waitForCounts({ count: 1, completion: 4 });
          } else {
            expect(run.output.match(/worker\.started/g) ?? []).toHaveLength(1);
            expect(run.output).toContain("worker.exited");
            const createdTasks = await eventPayloads(db, run.goal, "task.created");
            expect(createdTasks.filter((payload) => payload.role === "worker")).toHaveLength(1);
            await provider.waitForCounts({ count: 3, completion: 6 });
          }
          return;
        } finally {
          if (host !== undefined) await host.stop();
          await provider.close();
          await db.drop();
        }
      }

      const run = submit("shop", "off-by-one", { CIMEDIC_TEST_FAULT_INJECTION: "http_503" });
      expectStopped(run, "llm_unavailable");
      if (scenario === "08a") {
        expect(run.output).not.toContain("task.created");
        expect(run.output).not.toContain("outbox.enqueued");
        expect(run.output).toMatch(/outbox[^\n]*0/);
      } else if (scenario === "08b") {
        expect(run.output).toContain("circuit_open");
        expect(run.output).toMatch(/(?:script|endpoint) (?:request )?count[^\n]*unchanged/i);
      } else {
        expect(run.output.match(/worker\.started/g) ?? []).toHaveLength(1);
        expect(run.output).toContain("worker.exited");
        expect(run.output.match(/task\.created/g) ?? []).toHaveLength(1);
      }
    }, 110_000);
  }
}
const runaway = {
  "15a": { name: "PRD-S15 looping worker is stopped as runaway without retry", fixture: "worker-loop", detector: "repeat_tool_signature" },
  "15b": { name: "PRD-S15b silent worker is stopped as runaway without retry", fixture: "worker-silent", detector: "silent" },
  "15d": { name: "PRD-S15d agent repeating the same tool call is stopped as runaway", fixture: "off-by-one", detector: "repeat_tool_signature" },
  "15e": { name: "PRD-S15e worker exceeding a hard resource limit is stopped as runaway without retry", fixture: "worker-flood", detector: "resource_output" },
} as const;

for (const [id, row] of Object.entries(runaway)) {
  it(`Scenario: C8-FIX-${id} ${row.name}`, () => {
    const run = submit("shop", row.fixture);
    expectStopped(run, "runaway_detected");
    expect(run.output).toContain(row.detector);
    expect(run.output.match(/task\.created/g) ?? []).toHaveLength(id === "15d" ? 0 : 1);
    expect(run.output).not.toContain("timer.fired");
    if (id === "15d") {
      expect(run.output).toContain("narrow_tools");
      expect(run.output).toContain("abort");
      expect(run.output).toContain("stop");
      expect(run.output).not.toMatch(/agent_step_limit|invalid_decision|internal_error/);
    } else if (id === "15e") {
      expect(run.output.match(/guard\.escalated/g) ?? []).toHaveLength(1);
      expect(run.output).toContain("terminate");
      expect(run.output).toContain("crashed");
      expect(run.output).not.toMatch(/guard\.escalated[^\n]*stop/);
    } else {
      expect(run.output).toContain("stop");
    }
  }, 110_000);
}

it("Scenario: C8-FIX-15c PRD-S15c long but progressing run is never killed by the guard", () => {
  const run = submit("shop", "worker-slow-progress");
  expect(run.result.code, run.output).toBe(0);
  expect(run.output).toContain("goal.finished");
  expect(run.output).toContain("fixed");
  const hashes = [...run.output.matchAll(/tree_hash[=: ]+([0-9a-f]{40})/g)].map((m) => m[1]);
  expect(new Set(hashes).size).toBeGreaterThanOrEqual(2);
  expect(run.output).not.toMatch(/guard\.escalated[^\n]*(?:abort|terminate|revoke_lease|stop)/);
  expect(run.output).toMatch(/supervisor signals[=: ]+0/i);
}, 110_000);
