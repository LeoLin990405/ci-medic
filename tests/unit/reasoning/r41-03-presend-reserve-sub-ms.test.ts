import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  countReply,
  isCountPath,
  providerReply,
  startRecordingServer,
  type RecordingServer,
} from "./raw-recording-server.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const KEY = ["sk", "ant", "r41", "rsv", "03"].join("-");
const openServers: RecordingServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (openServers.length > 0) await openServers.pop()!.close();
});

function makeLogger(): Logger {
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return logger; }, flush: async () => {} };
  return logger;
}
function makeGoalView(): GoalView {
  return {
    async getGoal() {
      return { goal_id: GOAL_A, tenant_id: "default", fixture: "fix-math", scenario: "s1", origin: "fixture", state: "dispatch", objective: "o", allowed_scope: ["src/**"], evidence: [], budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 }, spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 } };
    },
    async listTasks() { return []; },
    async getTaskResult() { return null; },
    async readPointer() { return null; },
    async readEvent() { return null; },
    async listEvents() { return []; },
  };
}
function makeTurnReq(suffix: string, deadlineMs: number): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: 100000, deadline_ms: deadlineMs };
}
function stopResponder(req: Parameters<Parameters<typeof startRecordingServer>[0]>[0]) {
  return isCountPath(req.path)
    ? countReply(10)
    : providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } });
}
function breakerKeyFor(server: RecordingServer): { providerId: string; hostKey: string } {
  return { providerId: "anthropic", hostKey: new URL(server.url).host };
}
function tripToHalfOpen(breakers: BreakerRegistry, key: { providerId: string; hostKey: string }, nowMs: number): void {
  for (let i = 0; i < 5; i += 1) {
    const slot = breakers.tryClaimSendSlot(key, nowMs);
    expect(slot.ok).toBe(true);
    if (slot.ok) breakers.recordFailure(key, slot, "http_5xx", nowMs);
  }
  expect(breakers.getState(key)).toBe("open");
}

// R41-03 (A2 #3): the injected clock is a CONSTANT 40000 and deadline_ms = 2000, so startNow = 40000,
// deadlineAt = 42000 and latestSendAtMs = deadlineAt - 1000 = 41000 for the first count AND stream
// attempts. A one-shot jump armed inside the final credential confirmation (c2) lands the LAST clock
// sample t3 EXACTLY on latestSendAtMs (41000). The legacy t1-anchored envelope stays far below the
// reserve, so the paired post-t3 reserve gate is the sole bound on the COMPLETION path (attemptTimeoutMs
// = 30000 -> callDeadline >> latestSendAtMs). c3 is a no-op get whose real host elapsed is sub-ms
// (> 0, < 1): Math.floor(c3Elapsed) === 0 lets the buggy gate pass at t3 === latestSendAtMs and write
// bytes BELOW the 1s/5s minimum-remaining reserve; the exact un-rounded projection
// (t3 + c3Elapsed > latestSendAtMs) must reject with 0 bytes. freezeHostAtArm holds the host monotonic
// clock still across c3 so c3Elapsed === 0 (exact equality paired === latestSendAtMs passes strict >).
function makeBoundaryClockAndSecrets(armGets: number, jumpTarget: number, hostGapMs: number | null) {
  let samples = 0;
  let armed = false;
  let consumed = false;
  let gets = 0;
  let hostFrozen = false;
  let hostBase = 0;
  let postArmNows = 0;
  const realNow = performance.now.bind(performance);
  if (hostGapMs !== null) {
    vi.spyOn(performance, "now").mockImplementation(() => {
      if (!hostFrozen) return realNow();
      postArmNows += 1;
      // 1st post-arm sample is the t3 anchor. The next sample is monoAfterC3, so the
      // reserve gate sees exactly hostGapMs (0 keeps paired === latestSendAtMs).
      return postArmNows >= 2 ? hostBase + hostGapMs : hostBase;
    });
  }
  const clock: MonotonicClock = {
    now: () => {
      samples += 1;
      if (armed && !consumed) { consumed = true; return jumpTarget; }
      return 40_000;
    },
  };
  const secrets: SecretProvider = {
    get: (k) => {
      gets += 1;
      if (gets >= armGets) {
        armed = true;
        if (hostGapMs !== null && !hostFrozen) { hostFrozen = true; hostBase = realNow(); }
      }
      return k === "ANTHROPIC_API_KEY" ? KEY : undefined;
    },
    allValues: () => [KEY],
  };
  return { clock, secrets, consumed: () => consumed, samples: () => samples, gets: () => gets, hostGapMs };
}
async function makeRuntime(server: RecordingServer, breakers: BreakerRegistry, clock: MonotonicClock, secrets: SecretProvider) {
  const prov = LLMProviderFactory.create("anthropic", { model: "claude-test", base_url: server.url, count_timeout_ms: 5000, attempt_timeout_ms: 30000 });
  await prov.start();
  const rt = AgentRuntimeFactory.create("pi", { provider: prov.provider, goalView: makeGoalView(), breakers, clock, secrets, logger: makeLogger(), max_steps: 1 });
  await rt.start();
  return { prov, rt };
}

describe("R41-03 (A2 #3): pre-send minimum-remaining reserve uses exact un-rounded monotonic elapsed (count + completion)", () => {
  it("(a) completion: count delivers, stream t3 === latestSendAtMs with sub-ms c3 elapsed -> 0 stream bytes, 0 usage, probe released (no Math.floor relaxation)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer(stopResponder);
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    const { clock, secrets, consumed, samples, gets, hostGapMs } = makeBoundaryClockAndSecrets(16, 41_000, 0.5);
    const { prov, rt } = await makeRuntime(server, breakers, clock, secrets);
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("413A", 2000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(hostGapMs, "deterministic sub-ms c3 gap").toBe(0.5);
      expect(Math.floor(hostGapMs)).toBe(0);
      expect(consumed(), `gets=${gets()} samples=${samples()} stream t3 jumped onto latestSendAtMs`).toBe(true);
      expect(server.counts.count, "count delivered (comfortably in budget)").toBe(1);
      expect(server.counts.completion, `samples=${samples()} kind=${res.kind} sub-ms stream c3 at t3===latestSendAtMs must write 0 stream bytes`).toBe(0);
      expect(server.completionRawBytes(), `samples=${samples()} completion connection wrote raw bytes`).toBe(0);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged").toBe(0);
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("413B", 15_000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, `follow-up delivers after probe release: ${JSON.stringify(res2)} state=${breakers.getState(key)}`).toBe("decision");
      expect(breakers.getState(key), "probe succeeded -> closed").toBe("closed");
    } finally {
      await rt.dispose();
      await prov.dispose();
    }
  });

  it("(b) completion: stream t3 === latestSendAtMs with ZERO c3 elapsed (exact equality) -> stream delivers (strict > boundary passes)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer(stopResponder);
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    const { clock, secrets, consumed, samples, gets } = makeBoundaryClockAndSecrets(16, 41_000, 0);
    const { prov, rt } = await makeRuntime(server, breakers, clock, secrets);
    try {
      await rt.runtime.runTurn({ ...makeTurnReq("413C", 2000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(consumed(), `gets=${gets()} samples=${samples()} stream t3 jumped onto latestSendAtMs`).toBe(true);
      expect(server.counts.count, "count delivered").toBe(1);
      expect(server.counts.completion, `samples=${samples()} exact equality (paired===latestSendAtMs) must pass the strict > gate`).toBe(1);
    } finally {
      await rt.dispose();
      await prov.dispose();
    }
  });

  it("(c) count: t3 at the reserve line with sub-ms c3 elapsed -> 0 count bytes, 0 usage, probe released (reserve enforced on count)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer(stopResponder);
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    const { clock, secrets, consumed, samples, gets, hostGapMs } = makeBoundaryClockAndSecrets(8, 41_000, 0.5);
    const { prov, rt } = await makeRuntime(server, breakers, clock, secrets);
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("413D", 2000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(hostGapMs).toBe(0.5);
      expect(Math.floor(hostGapMs)).toBe(0);
      expect(consumed(), `gets=${gets()} samples=${samples()} count t3 jumped onto latestSendAtMs`).toBe(true);
      expect(server.counts.count, `samples=${samples()} kind=${res.kind} count at/below the reserve line must write 0 count bytes`).toBe(0);
      expect(server.rawSocketBytes(), "0 raw socket bytes").toBe(0);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged").toBe(0);
      expect(res.kind, `count timeout at the turn-clamped deadline: ${JSON.stringify(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("413E", 15_000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, `follow-up delivers after probe release: ${JSON.stringify(res2)} state=${breakers.getState(key)}`).toBe("decision");
      expect(server.counts.count, "follow-up count reached server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> closed").toBe("closed");
    } finally {
      await rt.dispose();
      await prov.dispose();
    }
  });

  it("(d) count: t3 comfortably inside the reserve -> count delivers (in-budget count not falsely rejected)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer(stopResponder);
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    const { clock, secrets, consumed, samples, gets } = makeBoundaryClockAndSecrets(8, 40_500, null);
    const { prov, rt } = await makeRuntime(server, breakers, clock, secrets);
    try {
      await rt.runtime.runTurn({ ...makeTurnReq("413F", 2000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(consumed(), `gets=${gets()} samples=${samples()} count t3 jumped inside the reserve`).toBe(true);
      expect(server.counts.count, `samples=${samples()} in-budget count (t3 < latestSendAtMs) must deliver`).toBe(1);
      expect(server.rawSocketBytes(), "count bytes written").toBeGreaterThan(0);
    } finally {
      await rt.dispose();
      await prov.dispose();
    }
  });
});
