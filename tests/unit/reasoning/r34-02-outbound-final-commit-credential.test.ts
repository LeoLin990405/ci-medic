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
  type Telemetry,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  countReply,
  isCountPath,
  providerReply,
  startRecordingServer,
  type RecordingServer,
} from "../../helpers/c5/recording-server.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const KEY = "sk-ant-r34-02-final-commit-123456";

const openServers: RecordingServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await s.close();
  }
});

function makeLogger(): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return logger;
}

function makeGoalView(): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "dispatch",
        objective: "o",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      };
    },
    async listTasks() {
      return [];
    },
    async getTaskResult() {
      return null;
    },
    async readPointer() {
      return null;
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeTurnReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 15_000,
  };
}

function spanCollector(): { telemetry: Telemetry; attrs: Record<string, unknown> } {
  const attrs: Record<string, unknown> = {};
  const telemetry: Telemetry = {
    startSpan(name) {
      return {
        setAttr(k, v) {
          if (name === "reasoning.turn") attrs[k] = v;
        },
        recordError() {},
        end() {},
      };
    },
    counter() {
      return { inc() {} };
    },
    histogram() {
      return { observe() {} };
    },
    flush: async () => {},
  };
  return { telemetry, attrs };
}

// Revokes the synthetic credential inside the provider's FINAL commit clock sample — the LAST
// clock.now() before req.end(). That sample is located relative to the last successful sync credential
// verification (`secrets.get` inside authorizeWrite): the gate takes one more boundary clock sample and
// then the final commit sample, i.e. commitNow == credentialVerifiedAtSample + 2 (true for BOTH the
// count and stream deferred gates). A transport that only re-checks abort/deadline after that final
// sample still flushes the revoked credential (R33 bug); the R34-02 sync credential re-confirm after the
// final sample writes 0 bytes. `verifiedAt` exposes the credential-verification sample so a test can
// prove the revocation landed strictly AFTER authorization, at the final commit.
function revokingClockAndSecrets(revokeAtSample: number): {
  clock: MonotonicClock;
  secrets: SecretProvider;
  samples: () => number;
  revokedAt: () => number;
  verifiedAt: () => number;
  disable: () => void;
} {
  let samples = 0;
  let revoked = false;
  let revokedAt = -1;
  let verifiedAt = -1;
  let enabled = true;
  const clock: MonotonicClock = {
    now: () => {
      samples += 1;
      if (enabled && samples === revokeAtSample) {
        revoked = true;
        revokedAt = samples;
      }
      return samples * 10;
    },
  };
  const secrets: SecretProvider = {
    get: (k) => {
      if (k === "ANTHROPIC_API_KEY" && !revoked) {
        verifiedAt = samples;
        return KEY;
      }
      return undefined;
    },
    allValues: () => (revoked ? [] : [KEY]),
  };
  return {
    clock,
    secrets,
    samples: () => samples,
    revokedAt: () => revokedAt,
    verifiedAt: () => verifiedAt,
    disable: () => {
      enabled = false;
      revoked = false;
    },
  };
}

async function makeAnthropicRuntime(
  server: RecordingServer,
  secrets: SecretProvider,
  clock: MonotonicClock,
  telemetry: Telemetry,
) {
  const provHandle = LLMProviderFactory.create("anthropic", {
    model: "claude-test",
    base_url: server.url,
    count_timeout_ms: 5000,
    attempt_timeout_ms: 30000,
  });
  await provHandle.start();
  const rt = AgentRuntimeFactory.create("pi", {
    provider: provHandle.provider,
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    clock,
    secrets,
    logger: makeLogger(),
    telemetry,
    max_steps: 1,
  });
  await rt.start();
  return { rt, provHandle };
}

describe("R34-02 (A1 #2 + A2 #2): atomic outbound final clock + sync credential re-confirm before req.end()", () => {
  it("(a) count: credential revoked inside the final commit clock sample -> 0 count requests, 0 usage", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer((req) =>
      isCountPath(req.path)
        ? countReply(10)
        : providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } }),
    );
    openServers.push(server);
    const { clock, secrets, samples, revokedAt, verifiedAt } = revokingClockAndSecrets(28);
    const { telemetry, attrs } = spanCollector();
    const { rt, provHandle } = await makeAnthropicRuntime(server, secrets, clock, telemetry);
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("342A"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(
        server.counts.count,
        `samples=${samples()} verifiedAt=${verifiedAt()} revokedAt=${revokedAt()} kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`,
      ).toBe(0);
      expect(revokedAt(), "revocation landed after authorization, at the final commit sample").toBeGreaterThan(verifiedAt());
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("credential_missing");
      }
      expect(res.usage.input_tokens + res.usage.output_tokens).toBe(0);
      expect(attrs["request_attempts"]).toBe(0);
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });

  it("(b) stream: credential revoked inside the final commit clock sample -> 0 completion requests, slot released, 0 usage", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer((req) =>
      isCountPath(req.path)
        ? countReply(10)
        : providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } }),
    );
    openServers.push(server);
    const { clock, secrets, samples, revokedAt, verifiedAt, disable } = revokingClockAndSecrets(48);
    const { telemetry, attrs } = spanCollector();
    const { rt, provHandle } = await makeAnthropicRuntime(server, secrets, clock, telemetry);
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("342B"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(
        server.counts.completion,
        `samples=${samples()} verifiedAt=${verifiedAt()} revokedAt=${revokedAt()} count=${server.counts.count} kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`,
      ).toBe(0);
      expect(server.counts.count, "count request still reached the server").toBe(1);
      expect(revokedAt(), "revocation landed after authorization, at the final commit sample").toBeGreaterThan(verifiedAt());
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("credential_missing");
      }
      expect(res.usage.input_tokens + res.usage.output_tokens).toBe(0);
      expect(attrs["request_attempts"]).toBe(0);

      // The unsent breaker slot must be released: a follow-up turn (revocation disabled) reaches the wire.
      disable();
      const res2 = await rt.runtime.runTurn({
        ...makeTurnReq("342C"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res2.kind, "follow-up turn delivers after slot release").toBe("decision");
      expect(server.counts.completion, "follow-up completion reached the server").toBe(1);
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });
});
