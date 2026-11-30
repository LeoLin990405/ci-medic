// R7-04 Canon TDD tests (A1 C5, A2 #6: C7-KILL-02, C7-API-11b [global-budget]):
// 1. GoalEventStorePort.requestKill strictly types `onRegistered?: (killId: string, goalIds: readonly string[]) => void`
//    with ZERO unsafe `as` casts in r6-05 or port consumers.
// 2. Strictly typed port-contract test proves:
//    - Registration commits `kill_id` + full `goal_ids` set via `opts.onRegistered?.(killId, committedIds)`.
//    - Member kill fan-out stops cleanly on `deadline_ms` / `opts.signal` abort when HTTP `writeBudgetMs` expires,
//      returning HTTP `202 { accepted: true, request_id, kill_id, goal_ids }` with all committed members.
//    - Subsequent `store.resumeKill(killId)` finishes remaining members idempotently (calling twice yields
//      the same member set and emits exactly one `operator.kill` per member).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createHttpServer,
  type ControlLogger,
  type ControlTelemetry,
  type ControlTraceService,
  type ReadinessChecks,
} from "../../../src/control/index.js";
import { createGoalService } from "../../../src/orchestration/application/goal-service.js";
import type {
  ArtifactBlobStorePort,
  GoalEventStorePort,
  TrustedFixtureLoaderPort,
} from "../../../src/orchestration/ports/goal-service-ports.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_TEXT = readFileSync(resolve(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const MEMBERS = [
  "g_01JD00000000000000000000G1",
  "g_01JD00000000000000000000G2",
  "g_01JD00000000000000000000G3",
  "g_01JD00000000000000000000G4",
  "g_01JD00000000000000000000G5",
] as const;
const TV = "viewer-token-0123456789abcdef012345";
const TO = "operator-token-0123456789abcdef0123";
const TA = "admin-token-0123456789abcdef0123456";

function makeLogger(): ControlLogger {
  const log: ControlLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => log,
  };
  return log;
}

function makeTelemetry(): ControlTelemetry {
  return {
    startSpan: () => ({ setAttr: () => undefined, recordError: () => undefined, end: () => undefined }),
    counter: () => ({ inc: () => undefined }),
    histogram: () => ({ observe: () => undefined }),
  };
}

function okReadiness(): ReadinessChecks {
  return {
    db: async () => true,
    migrations: async () => true,
    events_append_only: async () => true,
    agent_runtime: async () => true,
    flags_preconditions: async () => true,
    sandbox: async () => true,
    sandbox_topology: async () => true,
    scheduler: async () => true,
  };
}

const dummyTraceService: ControlTraceService = { getTrace: async () => null };
const emptyFixtureLoader: TrustedFixtureLoaderPort = { loadForTarget: () => null };
const dummyArtifactStore: ArtifactBlobStorePort = {
  putBlob: async () => ({ sha256: "a".repeat(64), bytes: 1 }),
  getArtifact: async () => null,
};

describe("R7-04 type-safe GoalEventStorePort.requestKill onRegistered(killId, goalIds) contract", () => {
  it("A1 C5 / A2 #6: GoalEventStorePort declares 2-arg onRegistered(killId, goalIds) and r6-05 has zero unsafe casts", () => {
    const portSrc = readFileSync(resolve(REPO_ROOT, "src/orchestration/ports/goal-service-ports.ts"), "utf8");
    const r605Src = readFileSync(
      resolve(REPO_ROOT, "tests/unit/control/r6-05-async-readyz-global-kill-202-and-duplex.test.ts"),
      "utf8",
    );
    expect(portSrc).toMatch(/onRegistered\?:\s*\(\s*killId:\s*string\s*,\s*goalIds:\s*readonly string\[\]\s*\)\s*=>\s*void/);
    expect(r605Src).not.toMatch(/opts\.onRegistered\s+as\s+/);
  });

  it("A1 C5 / A2 #6: strictly typed store delivers (killId, goalIds), stops member loop on hard deadline/signal abort returning 202, and resumeKill completes remaining members idempotently", async () => {
    const registeredSets = new Map<string, string[]>();
    const operatorKillCount = new Map<string, number>();
    let observedDeadlineMs: number | undefined;
    let observedAbort = false;

    const store: GoalEventStorePort = {
      findGoalByExternalRef: async () => null,
      countActiveGoals: async () => MEMBERS.length,
      createGoal: async () => ({ created: true, goal: { id: MEMBERS[0] }, events: [] }),
      getGoal: async () => null,
      readEvents: async () => [],
      requestKill: async (_target, _actor, killId, opts) => {
        observedDeadlineMs = opts.deadline_ms;
        const committed = [...MEMBERS];
        registeredSets.set(killId, committed);
        // Zero type assertions: GoalEventStorePort.requestKill MUST type onRegistered(killId, goalIds)!
        opts.onRegistered?.(killId, committed);

        for (const gid of committed) {
          if (opts.signal?.aborted || (opts.deadline_ms !== undefined && Date.now() >= opts.deadline_ms)) {
            observedAbort = true;
            break;
          }
          await new Promise<void>((resolveWait) => {
            const timer = setTimeout(resolveWait, 55);
            opts.signal?.addEventListener(
              "abort",
              () => {
                observedAbort = true;
                clearTimeout(timer);
                resolveWait();
              },
              { once: true },
            );
          });
          if (opts.signal?.aborted || (opts.deadline_ms !== undefined && Date.now() >= opts.deadline_ms)) {
            observedAbort = true;
            break;
          }
          operatorKillCount.set(gid, (operatorKillCount.get(gid) ?? 0) + 1);
        }
        return { goal_ids: committed };
      },
      resumeKill: async (killId) => {
        const members = registeredSets.get(killId) ?? [];
        for (const gid of members) {
          if ((operatorKillCount.get(gid) ?? 0) === 0) {
            operatorKillCount.set(gid, 1);
          }
        }
        return { goal_ids: [...members] };
      },
      recordOperatorAction: async () => undefined,
    };

    const goalService = createGoalService({
      store,
      artifactStore: dummyArtifactStore,
      fixtureLoader: emptyFixtureLoader,
      flags: {
        "worker.real": false,
        "sandbox.container": false,
        "review.llm": false,
        "trigger.github": false,
        "workflow.large": false,
        "telemetry.otlp": false,
      },
      knownSecrets: [TO, TA],
      maxActiveGoals: 10,
    });

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService,
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      writeBudgetMs: 90,
      shutdownTimeoutMs: 1_500,
    });

    try {
      const res = await srv.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${TA}`,
          "idempotency-key": "r7-04-typed-global-budget-0001",
        },
      });
      expect(res.status, `body=${res.text}`).toBe(202);
      const body = res.json() as {
        accepted: boolean;
        request_id: string;
        kill_id: string;
        goal_ids: string[];
      };
      expect(body.accepted).toBe(true);
      expect(typeof body.request_id).toBe("string");
      expect(body.kill_id).toMatch(/^kill-[0-9a-f]{32}$/);
      expect(body.goal_ids).toEqual([...MEMBERS]);
      expect(typeof observedDeadlineMs).toBe("number");
      expect(observedAbort, "member kill loop must observe hard deadline/signal abort").toBe(true);

      // Not all 5 members finished within the 90ms HTTP budget; close() drains the in-flight loop cleanly.
      await srv.close();
      const killedBeforeResume = MEMBERS.filter((g) => (operatorKillCount.get(g) ?? 0) > 0).length;
      expect(killedBeforeResume).toBeLessThan(MEMBERS.length);

      // Idempotent resumeKill completes every remaining member exactly once.
      const r1 = await store.resumeKill(body.kill_id);
      const r2 = await store.resumeKill(body.kill_id);
      expect(r1.goal_ids).toEqual([...MEMBERS]);
      expect(r2.goal_ids).toEqual([...MEMBERS]);
      for (const gid of MEMBERS) {
        expect(operatorKillCount.get(gid), `exactly one operator.kill for ${gid}`).toBe(1);
      }
    } finally {
      await srv.close().catch(() => undefined);
    }
  }, 10_000);
});
