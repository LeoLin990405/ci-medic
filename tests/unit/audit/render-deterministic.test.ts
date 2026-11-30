// INV-AUD-2 (C7-TRC-02):
// Deterministic trace rendering (trace.jsonl, trace.head.json, trace.md with 4 fixed sections),
// hostile text escaping (pipes, HTML tags, backticks, newlines/headings), guard interventions, and 7 review checks.
import { describe, expect, it } from "vitest";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { renderTrace, verifyEventsChain } from "../../../src/audit/index.js";

const G1 = "g_01JD00000000000000000000G1";
const T1 = "t_01JD00000000000000000000T1";
const R1 = "t_01JD00000000000000000000R1";
const TURN1 = "turn_01JD0000000000000000000001";

const SEVEN_CHECKS = [
  "fresh_clone_tests",
  "scope",
  "tests_untouched",
  "no_new_deps",
  "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted",
  "no_secrets_in_diff",
].map((id) => ({ id, ok: true, detail: "ok" }));

function chainEvents(specs: Array<{ type: string; actor: string; task_id?: string | null; payload: Record<string, unknown> }>) {
  const out: Array<Record<string, unknown>> = [];
  let prev = genesisHash(G1);
  specs.forEach((s, idx) => {
    const seq = idx + 1;
    const ev: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: G1,
      goal_seq: seq,
      id: `e_01JD000000000000000000${String(seq).padStart(4, "0")}`,
      ts: "2026-11-28T00:00:00.000Z",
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

describe("INV-AUD-2 renderTrace (deterministic, safe, four sections)", () => {
  it("C7-TRC-02a/b: renders byte-identical files (except generated_at) and neutralises hostile markdown/HTML", () => {
    const events = chainEvents([
      { type: "goal.received", actor: "operator:operator", payload: { objective: "Fix shop/off-by-one: 3 failing tests" } },
      {
        type: "worker.output",
        actor: "worker:mock",
        task_id: T1,
        payload: {
          task_id: T1,
          line_no: 1,
          stream: "stdout",
          text: "| x | y |\n# Fake heading\n<script>alert(1)</script> `code`",
          truncated: false,
          tool_signature: null,
        },
      },
      {
        type: "review.passed",
        actor: "reviewer",
        task_id: R1,
        payload: { task_id: R1, mode: "step", checks: SEVEN_CHECKS },
      },
      {
        type: "goal.finished",
        actor: "host",
        payload: { outcome: "fixed", summary: "fixed cleanly", evidence: [] },
      },
    ]);
    const last = events[events.length - 1]!;
    const dbHead = { last_seq: 4, last_hash: String(last["hash"]) };
    const verify = verifyEventsChain(G1, events, { dbHead });

    const r1 = renderTrace({ goalId: G1, generatedAt: "2026-11-28T00:00:01.000Z", events, dbHead, verify });
    const r2 = renderTrace({ goalId: G1, generatedAt: "2026-11-28T00:05:09.000Z", events, dbHead, verify });

    // Byte-identical trace.jsonl and trace.head.json
    expect(r1.traceJsonl).toBe(r2.traceJsonl);
    expect(r1.traceHeadJson).toBe(r2.traceHeadJson);
    expect(r1.traceJsonl.trimEnd().split("\n").length).toBe(4);
    expect(JSON.parse(r1.traceHeadJson)).toEqual({ db_head: dbHead.last_hash, db_head_seq: 4 });

    // Byte-identical trace.md except generated_at line
    const stripGen = (md: string) => md.split("\n").filter((l) => !l.startsWith("generated_at:")).join("\n");
    expect(stripGen(r1.traceMd)).toBe(stripGen(r2.traceMd));

    // Four fixed sections; Guard interventions = none; Reviews has all 7 checks
    expect(r1.traceMd).toContain("## Summary");
    expect(r1.traceMd).toContain("## Guard interventions");
    expect(r1.traceMd).toContain("## Reviews");
    expect(r1.traceMd).toContain("## Events");
    for (const c of SEVEN_CHECKS) {
      expect(r1.traceMd).toContain(`${c.id}=ok`);
    }

    // Hostile text cannot add headings, raw <script>, or extra table rows
    const headings = r1.traceMd.split("\n").filter((l) => l.startsWith("#"));
    expect(headings).toEqual([`# Trace ${G1}`, "## Summary", "## Guard interventions", "## Reviews", "## Events"]);
    expect(r1.traceMd).not.toContain("<script>");
    expect(r1.traceMd).toContain("&lt;script&gt;");
    expect(r1.traceMd).toContain("\\|");
    expect(r1.traceMd).toContain("\\`code\\`");

    // Events table has header + separator + exactly 4 event rows
    const eventsSection = r1.traceMd.split("## Events")[1] ?? "";
    const tableLines = eventsSection.trim().split("\n").filter((l) => l.startsWith("|"));
    expect(tableLines.length).toBe(2 + events.length);

    // CLI output lines for intact chain (2 lines, no database head line since equal)
    expect(r1.cliLines).toEqual([
      "chain ok",
      `chain head: ${dbHead.last_hash} (seq 4, length 4)`,
    ]);
  });

  it("C7-TRC-02a db-head-differs: prints verdict, chain head, and separate database head line", () => {
    const full = chainEvents([
      { type: "goal.received", actor: "operator:operator", payload: { objective: "o" } },
      { type: "worker.output", actor: "worker:mock", task_id: T1, payload: { task_id: T1, text: "a" } },
      { type: "worker.output", actor: "worker:mock", task_id: T1, payload: { task_id: T1, text: "b" } },
      { type: "goal.finished", actor: "host", payload: { outcome: "fixed", summary: "ok" } },
    ]);
    const truncated = full.slice(0, 2);
    const dbHead = { last_seq: 4, last_hash: String(full[3]!["hash"]) };
    const verify = verifyEventsChain(G1, truncated, { dbHead });
    const rendered = renderTrace({ goalId: G1, generatedAt: "2026-11-28T00:00:01.000Z", events: truncated, dbHead, verify });

    expect(rendered.cliLines).toEqual([
      "chain broken: head_mismatch (database head seq 4, events end seq 2)",
      `chain head: ${String(truncated[1]!["hash"])} (seq 2, length 2)`,
      `database head: ${dbHead.last_hash} (seq 4)`,
    ]);
    expect(rendered.traceMd).toContain(dbHead.last_hash);
    expect(rendered.traceMd).toContain(String(truncated[1]!["hash"]));
  });

  it("C7-TRC-02c: renders 5 guard.escalated rows in order followed by stopped: runaway_detected", () => {
    const levels = ["warn", "narrow_tools", "abort", "terminate", "stop"] as const;
    const events = chainEvents([
      { type: "goal.received", actor: "operator:operator", payload: { objective: "loop" } },
      ...levels.map((level, i) => ({
        type: "guard.escalated",
        actor: "host",
        task_id: T1,
        payload: {
          level,
          detector: "repeat_tool_signature",
          task_id: T1,
          turn_id: TURN1,
          observed: 3 + i,
          threshold: 3,
          detail: "repeated",
        },
      })),
      { type: "goal.stopped", actor: "host", payload: { reason: "runaway_detected", summary: "runaway", side_effects: [] } },
    ]);
    const dbHead = { last_seq: events.length, last_hash: String(events[events.length - 1]!["hash"]) };
    const verify = verifyEventsChain(G1, events, { dbHead });
    const rendered = renderTrace({ goalId: G1, generatedAt: "2026-11-28T00:00:01.000Z", events, dbHead, verify });

    const guardSec = (rendered.traceMd.split("## Guard interventions")[1] ?? "").split("## Reviews")[0] ?? "";
    const rows = guardSec.trim().split("\n").filter((l) => l.startsWith("|")).slice(2);
    expect(rows.length).toBe(5);
    levels.forEach((lvl, i) => {
      expect(rows[i]).toContain(lvl);
      expect(rows[i]).toContain("repeat_tool_signature");
      expect(rows[i]).toContain(`${3 + i}/3`);
      expect(rows[i]).toContain(T1);
    });
    expect(guardSec).toContain("stopped: runaway_detected");
  });
});
