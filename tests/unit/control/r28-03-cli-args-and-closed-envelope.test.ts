// R28-03 Canon TDD (A1 #3 + A2 #3):
//  1. CLI argument validation BEFORE any local-state read or HTTP request: mutually exclusive kill
//     modes (`kill <goal_id> --all`, `--all --resume`), unknown options, and extraneous positional
//     args MUST exit 2 with ZERO POSTs / probes / trace reads;
//  2. C7 trace verification MUST validate every event against the C1 CLOSED envelope before
//     trusting chain/anchor hashes: an extra envelope field (notably an own `__proto__` key, which
//     the C1 eventHash key-copy drops via the prototype setter) can never pass verification even
//     though the stored chain head and external anchor still match the untouched hash fields.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { verifyEventsChain } from "../../../src/audit/index.js";
import { ApiClientFactory, EXIT_CODES, listPendingKills, runCli } from "../../../src/control/index.js";

const G1 = "g_01JD00000000000000000000G1";
const G2 = "g_01JD00000000000000000000G2";
const KILL = "kill-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const API_URL = "http://127.0.0.1:19973";
const TA = "admin-token-0123456789abcdef01234567890";
const TO = "operator-token-0123456789abcdef01234567";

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

function countingApi() {
  const calls = { killAll: 0, killGoal: 0, probe: 0, getTrace: 0 };
  const api = ApiClientFactory.create("fake", {
    handler: {
      probeInstanceId: async () => {
        calls.probe += 1;
        return "inst-r28-03";
      },
      killAll: async () => {
        calls.killAll += 1;
        return { accepted: true, request_id: "r_r2803", kill_id: KILL, goal_ids: [] };
      },
      killGoal: async () => {
        calls.killGoal += 1;
        return { accepted: true, request_id: "r_r2803", kill_id: KILL };
      },
      getTrace: async () => {
        calls.getTrace += 1;
        return {
          goal_id: G1,
          generated_at: "2026-11-28T00:00:00.000Z",
          chain: { ok: true, length: 0, head: "0".repeat(64), head_seq: 1, first_bad_seq: null, reason: null, expected_head: null },
          events: [],
        };
      },
    } as never,
  }).port;
  return { api, calls };
}

describe("R28-03 A1 #3: kill/trace argument validation exits 2 before state reads or HTTP (0 POSTs)", () => {
  const badKillArgv: Array<{ name: string; argv: string[] }> = [
    { name: "goal id + --all (mutually exclusive scopes)", argv: ["kill", G1, "--all"] },
    { name: "--all + goal id (order reversed)", argv: ["kill", "--all", G1] },
    { name: "--all + --resume (mutually exclusive modes)", argv: ["kill", "--all", "--resume"] },
    { name: "--resume + goal id", argv: ["kill", "--resume", G1] },
    { name: "unknown option on single kill", argv: ["kill", G1, "--bogus"] },
    { name: "unknown option on global kill", argv: ["kill", "--all", "--bogus"] },
    { name: "extraneous positional goal id", argv: ["kill", G1, G2] },
  ];
  for (const { name, argv } of badKillArgv) {
    it(`A1 #3: ${name} -> exit 2, 0 POSTs, 0 probes, no pending record`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r28-03-args-"));
      try {
        const { api, calls } = countingApi();
        const { io, err } = makeIo();
        const code = await runCli(argv, {
          env: {
            CIMEDIC_DATA_DIR: dataDir,
            CIMEDIC_API_URL: API_URL,
            CIMEDIC_TOKEN_ADMIN: TA,
            CIMEDIC_TOKEN_OPERATOR: TO,
          },
          cwd: dataDir,
          io,
          apiClient: api,
          killConfirmTimeoutMs: 100,
          pollIntervalMs: 5,
        });
        expect(code, `argv=${argv.join(" ")} stderr=${err()}`).toBe(EXIT_CODES.USAGE_OR_INPUT);
        expect(calls.killAll + calls.killGoal, "ZERO mutating POST calls").toBe(0);
        expect(calls.probe, "ZERO probes before argument validation").toBe(0);
        expect(listPendingKills(dataDir), "no pending-kill record may be written").toHaveLength(0);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  }

  const badTraceArgv: Array<{ name: string; argv: string[] }> = [
    { name: "unknown option", argv: ["trace", G1, "--bogus"] },
    { name: "extraneous positional", argv: ["trace", G1, G2] },
    { name: "--out missing its value", argv: ["trace", G1, "--out"] },
    { name: "--expect-head missing its value", argv: ["trace", G1, "--expect-head"] },
  ];
  for (const { name, argv } of badTraceArgv) {
    it(`A1 #3: trace ${name} -> exit 2, 0 trace reads`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r28-03-trace-args-"));
      try {
        const { api, calls } = countingApi();
        const { io, err } = makeIo();
        const code = await runCli(argv, {
          env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_VIEWER: "viewer-token-0123456789abcdef0123456789" },
          cwd: dataDir,
          io,
          apiClient: api,
        });
        expect(code, `argv=${argv.join(" ")} stderr=${err()}`).toBe(EXIT_CODES.USAGE_OR_INPUT);
        expect(calls.getTrace, "ZERO trace reads before argument validation").toBe(0);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  }
});

function chainEvents(
  goalId: string,
  specs: Array<{ type: string; actor: string; payload: Record<string, unknown> }>,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let prev = genesisHash(goalId);
  specs.forEach((s, i) => {
    const seq = i + 1;
    const ev: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id: `e_01JD000000000000000000${String(seq).padStart(4, "0")}`,
      ts: `2026-11-28T00:00:0${seq}.000Z`,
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

const SPECS = [
  { type: "goal.received", actor: "operator:operator", payload: { objective: "fix" } },
  { type: "goal.stopped", actor: "host", payload: { reason: "kill_switch", summary: "killed", side_effects: [] } },
];

// JSON.parse defines `__proto__` as an OWN data property; the C1 eventHash key-copy then drops it
// through the prototype setter, so the stored hash stays valid while the file content changed.
function withOwnProto(ev: Record<string, unknown>): Record<string, unknown> {
  const json = JSON.stringify(ev);
  return JSON.parse(`{"__proto__":{"smuggled":true},${json.slice(1)}`) as Record<string, unknown>;
}

describe("R28-03 A2 #3: closed C1 envelope validation before trusting chain/anchor hashes", () => {
  it("A2 #3: an own __proto__ envelope field with untouched hashes MUST fail pure verification (db head + anchor)", () => {
    const events = chainEvents(G1, SPECS);
    const h2 = String(events[1]!["hash"]);
    const smuggled = [events[0]!, withOwnProto(events[1]!)];
    expect(Object.keys(smuggled[1]!), "fixture must carry an own __proto__ key").toContain("__proto__");
    const res = verifyEventsChain(G1, smuggled, {
      dbHead: { last_seq: 2, last_hash: h2 },
      anchor: { hash: h2, seq: 2 },
    });
    expect(res.ok, "extra envelope field must fail closed even when head/anchor hashes match").toBe(false);
    expect(res.reason).not.toBeNull();
  });

  it("A2 #3: CLI verify-trace rejects a local trace file whose line 2 smuggles an own __proto__ field", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cimedic-r28-03-envelope-"));
    try {
      const events = chainEvents(G1, SPECS);
      const h2 = String(events[1]!["hash"]);
      const lines = [JSON.stringify(events[0]!), JSON.stringify(withOwnProto(events[1]!))];
      const filePath = join(dir, "trace.jsonl");
      writeFileSync(filePath, `${lines.join("\n")}\n`);
      writeFileSync(join(dir, "trace.head.json"), JSON.stringify({ db_head: h2, db_head_seq: 2 }));
      const { io, out, err } = makeIo();
      const code = await runCli(["verify-trace", filePath], {
        env: { CIMEDIC_DATA_DIR: dir },
        cwd: dir,
        io,
      });
      expect(code, `smuggled envelope must fail integrity; stdout=${out()} stderr=${err()}`).toBe(
        EXIT_CODES.TRACE_INTEGRITY_FAILURE,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A2 #3: verify-trace with an unknown option exits 2 even for an intact local trace file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cimedic-r28-03-vt-args-"));
    try {
      const events = chainEvents(G1, SPECS);
      const h2 = String(events[1]!["hash"]);
      const filePath = join(dir, "trace.jsonl");
      writeFileSync(filePath, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
      writeFileSync(join(dir, "trace.head.json"), JSON.stringify({ db_head: h2, db_head_seq: 2 }));
      const { io, err } = makeIo();
      const code = await runCli(["verify-trace", filePath, "--bogus"], {
        env: { CIMEDIC_DATA_DIR: dir },
        cwd: dir,
        io,
      });
      expect(code, `unknown option must exit 2; stderr=${err()}`).toBe(EXIT_CODES.USAGE_OR_INPUT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("control: an intact closed-envelope chain still verifies (pure + CLI local file)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cimedic-r28-03-intact-"));
    try {
      const events = chainEvents(G1, SPECS);
      const h2 = String(events[1]!["hash"]);
      const res = verifyEventsChain(G1, events, { dbHead: { last_seq: 2, last_hash: h2 } });
      expect(res.ok).toBe(true);
      const filePath = join(dir, "trace.jsonl");
      writeFileSync(filePath, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
      writeFileSync(join(dir, "trace.head.json"), JSON.stringify({ db_head: h2, db_head_seq: 2 }));
      const { io, err } = makeIo();
      const code = await runCli(["verify-trace", filePath], { env: { CIMEDIC_DATA_DIR: dir }, cwd: dir, io });
      expect(code, `stderr=${err()}`).toBe(EXIT_CODES.SUCCESS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("control: an ordinary extra envelope field already fails via hash_mismatch", () => {
    const events = chainEvents(G1, SPECS);
    const h2 = String(events[1]!["hash"]);
    const extra = { ...events[1]!, smuggled: "x" };
    const res = verifyEventsChain(G1, [events[0]!, extra], { dbHead: { last_seq: 2, last_hash: h2 } });
    expect(res.ok).toBe(false);
  });
});
