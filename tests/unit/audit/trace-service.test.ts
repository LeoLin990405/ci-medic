// D6 unit tests: TraceService (C7-TRC-01a/b) and HTTP GET /v1/goals/{id}/trace integration.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { createTraceService } from "../../../src/audit/index.js";
import { createHttpServer } from "../../../src/control/index.js";

const G1 = "g_01JD00000000000000000000G1";
const TV = "viewer-token-0123456789abcdef0123456789";

function makeEvents(n: number) {
  const out: Array<Record<string, unknown>> = [];
  let prev = genesisHash(G1);
  for (let seq = 1; seq <= n; seq += 1) {
    const payload = { n: seq };
    const ev: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: G1,
      goal_seq: seq,
      id: `e_01JD000000000000000000${String(seq).padStart(4, "0")}`,
      ts: "2026-11-28T00:00:00.000Z",
      task_id: null,
      causation_id: seq === 1 ? null : "e_01JD0000000000000000000001",
      type: "goal.received",
      v: 1,
      actor: "operator:operator",
      payload,
      payload_sha256: payloadSha256(payload),
      idem_key: `k:${seq}`,
      prev_hash: prev,
    };
    ev["hash"] = eventHash(ev);
    prev = String(ev["hash"]);
    out.push(ev);
  }
  return out;
}

describe("D6 C7-TRC-01 TraceService & HTTP endpoint", () => {
  it("C7-TRC-01a: returns db head, length, verifies expect_head/expect_seq, and writes trace_export audit row", async () => {
    const events = makeEvents(3);
    const h3 = String(events[2]!["hash"]);
    const auditRows: Array<Record<string, unknown>> = [];

    const svc = createTraceService({
      reader: {
        getGoal: async (id) => (id === G1 ? { id: G1 } : null),
        readSnapshot: async (id) => (id === G1 ? { events, head: { last_seq: 3, last_hash: h3 } } : null),
        recordOperatorAction: async (row) => void auditRows.push(row as unknown as Record<string, unknown>),
      },
      clock: { now: () => "2026-11-28T00:00:05.000Z" },
    });

    const t1 = await svc.getTrace({ goalId: G1, actorRole: "viewer", requestId: "r_01JD0000000000000000000001" });
    expect(t1?.["chain"]).toEqual({
      ok: true,
      length: 3,
      head: h3,
      head_seq: 3,
      first_bad_seq: null,
      reason: null,
      expected_head: null,
    });

    const t2 = await svc.getTrace({ goalId: G1, expectHead: h3, expectSeq: 3, actorRole: "viewer", requestId: "r_01JD0000000000000000000002" });
    expect((t2?.["chain"] as Record<string, unknown>)["ok"]).toBe(true);

    const otherHash = "a".repeat(64);
    const t3 = await svc.getTrace({ goalId: G1, expectHead: otherHash, actorRole: "viewer", requestId: "r_01JD0000000000000000000003" });
    expect(t3?.["chain"]).toMatchObject({ ok: false, reason: "head_mismatch", expected_head: otherHash });

    const t4 = await svc.getTrace({ goalId: G1, expectSeq: 2, actorRole: "viewer", requestId: "r_01JD0000000000000000000004" });
    expect(t4?.["chain"]).toMatchObject({ ok: false, reason: "head_mismatch" });

    expect(auditRows.length).toBe(4);
    expect(auditRows.every((r) => r["action"] === "trace_export")).toBe(true);
  });

  it("C7-TRC-01b: audit write failure returns 503 and withholds all trace event fields over HTTP", async () => {
    const events = makeEvents(2);
    const h2 = String(events[1]!["hash"]);
    const traceService = createTraceService({
      reader: {
        getGoal: async () => ({ id: G1 }),
        readSnapshot: async () => ({ events, head: { last_seq: 2, last_hash: h2 } }),
        recordOperatorAction: async () => {
          throw new Error("audit db down");
        },
      },
      clock: { now: () => "2026-11-28T00:00:05.000Z" },
    });

    const srv = createHttpServer({
      openApiYaml: readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8"),
      tokens: {
        viewer: TV,
        operator: "operator-token-0123456789abcdef01234567",
        admin: "admin-token-0123456789abcdef01234567890",
      },
      allowNonLoopback: false,
      logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
      telemetry: {
        startSpan: () => ({ setAttr() {}, recordError() {}, end() {} }),
        counter: () => ({ inc() {} }),
        histogram: () => ({ observe() {} }),
      },
      goalService: {
        submitGoal: async () => { throw new Error("unused"); },
        getGoal: async () => null,
        getGoalEvents: async () => null,
        killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
        killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
      },
      traceService,
      readiness: {
        db: async () => true,
        migrations: async () => true,
        events_append_only: async () => true,
        agent_runtime: async () => true,
        flags_preconditions: async () => true,
        sandbox: async () => true,
        sandbox_topology: async () => true,
        scheduler: async () => true,
      },
      auditSink: { recordOperatorAction: async () => undefined },
    });
    try {
      const res = await srv.inject({
        method: "GET",
        url: `/v1/goals/${G1}/trace`,
        headers: { authorization: `Bearer ${TV}` },
      });
      expect(res.status).toBe(503);
      const text = res.text;
      expect(text).not.toContain("events");
      expect(text).not.toContain("payload_sha256");
      const parsed = JSON.parse(text) as { error: { code: string } };
      expect(parsed.error.code).toBe("not_ready");
    } finally {
      await srv.close();
    }
  });
});
