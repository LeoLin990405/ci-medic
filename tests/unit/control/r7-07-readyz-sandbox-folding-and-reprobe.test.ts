// R7-07 / R19-03 Canon TDD tests (A1 C4: C1-CON-12 line 332, C7-API-02, C7-API-10):
// 1. `/readyz` computes readiness strictly from the 8 `options.readiness` checks. `sandbox.write_confinement`
//    is diagnostic-only per C1-CON-12 line 332: when all 8 checks return true and the confinement probe
//    reports `"none"`, `/readyz` MUST still return 200 `{ ready: true, sandbox: { write_confinement: "none" } }`.
//    When `readiness.sandbox()` itself returns false, `/readyz` returns 503 with `failing: ["sandbox"]`.
// 2. A transient `"none"` diagnostic probe is NOT permanently cached: subsequent `/readyz` calls re-probe,
//    observe `"seatbelt"` / `"bwrap"` once confinement succeeds, and cache positive results.
// 3. During graceful `closing`, `/readyz` with all 8 checks healthy and diagnostic `"none"` reports
//    draining fallback `failing: ["scheduler"]` (never injecting synthetic `"sandbox"`).
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createHttpServer } from "../../../src/control/index.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_TEXT = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const TV = "viewer-token-0123456789abcdef0123456789";
const TO = "operator-token-0123456789abcdef01234567";
const TA = "admin-token-0123456789abcdef01234567890";

function makeBaseOpts() {
  return {
    openApiYaml: OPENAPI_TEXT,
    tokens: { viewer: TV, operator: TO, admin: TA },
    allowNonLoopback: false,
    logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
    telemetry: {
      startSpan: () => ({ setAttr() {}, recordError() {}, end() {} }),
      counter: () => ({ inc() {} }),
      histogram: () => ({ observe() {} }),
    },
    goalService: {
      submitGoal: async () => ({ created: true, goal: { id: "g_01JD00000000000000000000G1" } }),
      getGoal: async () => null,
      getGoalEvents: async () => null,
      killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
      killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
    },
    traceService: {
      getGoalTrace: async () => null,
      getGoalEvents: async () => null,
    },
    readiness: {
      db: async () => true,
      migrations: async () => true,
      events_append_only: async () => true,
      artifacts: async () => true,
      sandbox: async () => true,
      agent_runtime: async () => true,
      flags_preconditions: async () => true,
      sandbox_topology: async () => true,
      scheduler: async () => true,
    },
    auditSink: { recordOperatorAction: async () => undefined },
  };
}

describe("R7-07 / R19-03 /readyz diagnostic write_confinement and transient re-probe", () => {
  it("A1 C4 (C1-CON-12): returns 200 when all 8 readiness checks pass even if diagnostic write_confinement is 'none', and 503 only when readiness.sandbox() itself fails", async () => {
    // 1. Default assembly: all 8 readiness checks return true, diagnostic confinement probe returns "none"
    //    -> MUST return 200 `{ ready: true, sandbox: { write_confinement: "none" } }`!
    const srvDefault = createHttpServer({
      ...makeBaseOpts(),
      confinementProbe: () => "none",
    });
    try {
      const res = await srvDefault.inject({ method: "GET", url: "/readyz" });
      expect(res.status).toBe(200);
      expect(res.json()).toEqual({
        ready: true,
        sandbox: { write_confinement: "none" },
      });
    } finally {
      await srvDefault.close();
    }

    // 2. When `readiness.sandbox()` itself returns false -> MUST return 503 with `failing: ["sandbox"]`!
    const baseOpts = makeBaseOpts();
    const srvSandboxFail = createHttpServer({
      ...baseOpts,
      readiness: {
        ...baseOpts.readiness,
        sandbox: async () => false,
      },
      confinementProbe: () => "none",
    });
    try {
      const res = await srvSandboxFail.inject({ method: "GET", url: "/readyz" });
      expect(res.status).toBe(503);
      expect(res.json()).toEqual({
        ready: false,
        failing: ["sandbox"],
        sandbox: { write_confinement: "none" },
      });
    } finally {
      await srvSandboxFail.close();
    }

    // 3. During graceful closing with all 8 checks passing and diagnostic writeConfinement: "none",
    //    MUST NOT inject synthetic "sandbox" failure (uses draining fallback ["scheduler"]).
    let releaseWrite: (() => void) | undefined;
    let writeEntered!: () => void;
    const writeStarted = new Promise<void>((r) => {
      writeEntered = r;
    });
    const baseClosing = makeBaseOpts();
    const srvClosing = createHttpServer({
      ...baseClosing,
      writeConfinement: "none",
      goalService: {
        ...baseClosing.goalService,
        submitGoal: async () => {
          writeEntered();
          await new Promise<void>((r) => {
            releaseWrite = r;
          });
          return { created: true, goal: { id: "g_01JD00000000000000000000G1" } };
        },
      },
      writeBudgetMs: 5_000,
      shutdownTimeoutMs: 5_000,
    });
    let closeP: Promise<void> | undefined;
    try {
      const writeP = srvClosing.inject({
        method: "POST",
        url: "/v1/goals",
        headers: {
          authorization: `Bearer ${TO}`,
          "content-type": "application/json",
          "idempotency-key": "r19-03-closing-none-001",
        },
        body: "{}",
      });
      await writeStarted;
      closeP = srvClosing.close();
      await new Promise((r) => setTimeout(r, 20));

      const closingRes = await srvClosing.inject({ method: "GET", url: "/readyz" });
      expect(closingRes.status).toBe(503);
      expect(closingRes.headers["x-cimedic-draining"]).toBe("true");
      expect(closingRes.json()).toEqual({
        ready: false,
        failing: ["scheduler"],
        sandbox: { write_confinement: "none" },
      });

      releaseWrite?.();
      await writeP;
      await closeP;
    } finally {
      releaseWrite?.();
      await closeP?.catch(() => undefined);
      await srvClosing.close().catch(() => undefined);
    }
  });

  it("A1 Imp-2 / R19-03: does not permanently cache transient 'none' diagnostic confinement; re-probes on next /readyz and caches once healthy", async () => {
    let probeCalls = 0;
    const srv = createHttpServer({
      ...makeBaseOpts(),
      confinementProbe: () => {
        probeCalls += 1;
        return probeCalls === 1 ? "none" : "seatbelt";
      },
    });
    try {
      // Call 1: transient "none" diagnostic -> 200 ready: true (all 8 checks pass), NOT permanently cached
      const r1 = await srv.inject({ method: "GET", url: "/readyz" });
      expect(r1.status).toBe(200);
      expect(r1.json()).toEqual({
        ready: true,
        sandbox: { write_confinement: "none" },
      });
      expect(probeCalls).toBe(1);

      // Call 2: re-probes -> observes "seatbelt" -> 200 ready: true!
      const r2 = await srv.inject({ method: "GET", url: "/readyz" });
      expect(r2.status).toBe(200);
      expect(r2.json()).toEqual({
        ready: true,
        sandbox: { write_confinement: "seatbelt" },
      });
      expect(probeCalls).toBe(2);

      // Call 3: positive result IS cached -> still 200, no extra probe!
      const r3 = await srv.inject({ method: "GET", url: "/readyz" });
      expect(r3.status).toBe(200);
      expect(r3.json()).toEqual({
        ready: true,
        sandbox: { write_confinement: "seatbelt" },
      });
      expect(probeCalls).toBe(2);
    } finally {
      await srv.close();
    }
  });
});
