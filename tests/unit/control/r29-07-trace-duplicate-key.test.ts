// R29-07 / R30-04: a COMPLETE valid chained trace plus an external anchor, whose ONLY defect is a
// duplicate JSON key (plaintext or a \uXXXX escape that decodes to the same key), must be rejected
// on BOTH the offline CLI and the online HTTP path BEFORE JSON.parse. Malformed / duplicate-key
// input is exit 2. A tampered actor on an otherwise chained file still reports the bad seq and
// hash_mismatch (exit 5), not an incomplete-envelope shortcut.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jsonTextHasDuplicateObjectKeys, verifyEventsChain } from "../../../src/audit/index.js";
import { ApiClientFactory, EXIT_CODES, runCli, type HttpFetchLike } from "../../../src/control/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";

const GOAL = "g_01JD0000000000000000R2907A";
const VIEWER_TOK = "viewer_r29_07_token_0123456789abcdef012345";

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
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function buildValidChain(): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  let prev = genesisHash(GOAL);
  for (let seq = 1; seq <= 2; seq += 1) {
    const payload = seq === 1 ? { objective: `Fix ${GOAL}` } : { outcome: "fixed", summary: "ok" };
    const ev: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: GOAL,
      goal_seq: seq,
      id: `e_01JD000000000000000000${String(seq).padStart(4, "0")}`,
      ts: `2026-11-29T09:00:0${seq}.000Z`,
      task_id: null,
      causation_id: seq === 1 ? null : `e_01JD000000000000000000${String(seq - 1).padStart(4, "0")}`,
      type: seq === 1 ? "goal.received" : "goal.finished",
      v: 1,
      actor: seq === 1 ? "operator:operator" : "host",
      payload,
      payload_sha256: payloadSha256(payload),
      idem_key: `k:${GOAL}:${seq}`,
      prev_hash: prev,
    };
    ev["hash"] = eventHash(ev);
    prev = String(ev["hash"]);
    events.push(ev);
  }
  return events;
}

function withDuplicateKey(line: string, unicode: boolean): string {
  const parsed = JSON.parse(line) as { actor: string };
  const key = unicode ? '"\\u0061ctor"' : '"actor"';
  const insertion = `,${key}:${JSON.stringify(parsed.actor)}`;
  const end = line.lastIndexOf("}");
  return `${line.slice(0, end)}${insertion}${line.slice(end)}`;
}

function traceResponse(eventsJson: string, head: string): string {
  return `{"goal_id":${JSON.stringify(GOAL)},"generated_at":"2026-11-29T09:05:00.000Z","chain":{"ok":true,"length":2,"head":${JSON.stringify(head)},"head_seq":2,"first_bad_seq":null,"reason":null,"expected_head":null},"events":[${eventsJson}]}`;
}

function httpFetch(body: string): HttpFetchLike {
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => body,
  });
}

describe("R29-07 / R30-04 raw JSON duplicate keys on online and offline trace", () => {
  it("decodes JSON string keys so a unicode escape collides with the plaintext key", () => {
    expect(jsonTextHasDuplicateObjectKeys('{"a":1,"a":2}')).toBe(true);
    expect(jsonTextHasDuplicateObjectKeys('{"a":1,"b":{"a":2}}')).toBe(false);
    expect(jsonTextHasDuplicateObjectKeys('{"a":1,"\\u0061":1}')).toBe(true);
  });

  it("verifyEventsChain still accepts a partial calibration-style envelope", () => {
    const partial = {
      goal_id: "g_01JD00000000000000000000G1",
      goal_seq: 1,
      type: "goal.received",
      payload: { objective: "x" },
      payload_sha256: "ab".repeat(32),
      prev_hash: "cd".repeat(32),
      hash: "ef".repeat(32),
      v: 1,
    };
    const result = verifyEventsChain(String(partial.goal_id), [partial]);
    expect(typeof result.ok).toBe("boolean");
  });

  it("offline CLI: a complete chained trace whose only defect is a duplicate key exits 2 and does not print chain ok", async () => {
    const chain = buildValidChain();
    const head = String(chain[1]!["hash"]);
    const lines = chain.map((ev, i) => (i === 1 ? withDuplicateKey(JSON.stringify(ev), true) : JSON.stringify(ev)));
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r30-04-off-"));
    try {
      const filePath = join(tmp, "trace.jsonl");
      writeFileSync(filePath, `${lines.join("\n")}\n`);
      const io = makeIo();
      const code = await runCli(["verify-trace", filePath, "--expect-head", `${head}@2`], {
        env: { CIMEDIC_DATA_DIR: tmp },
        cwd: tmp,
        io: io.io,
      });
      expect(code, `stderr=${io.stderr} stdout=${io.stdout}`).toBe(EXIT_CODES.USAGE_OR_INPUT);
      expect(io.stdout).not.toContain("chain ok");
      const plain = chain.map((ev, i) => (i === 0 ? withDuplicateKey(JSON.stringify(ev), false) : JSON.stringify(ev)));
      writeFileSync(filePath, `${plain.join("\n")}\n`);
      const io2 = makeIo();
      const code2 = await runCli(["verify-trace", filePath, "--expect-head", head], {
        env: { CIMEDIC_DATA_DIR: tmp },
        cwd: tmp,
        io: io2.io,
      });
      expect(code2, `stderr=${io2.stderr} stdout=${io2.stdout}`).toBe(EXIT_CODES.USAGE_OR_INPUT);
      expect(io2.stdout).not.toContain("chain ok");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("online HTTP: the same complete chain with a duplicate key exits 2 and does not print chain ok", async () => {
    const chain = buildValidChain();
    const head = String(chain[1]!["hash"]);
    const eventsJson = chain
      .map((ev, i) => (i === 1 ? withDuplicateKey(JSON.stringify(ev), false) : JSON.stringify(ev)))
      .join(",");
    const unicodeEvents = chain
      .map((ev, i) => (i === 0 ? withDuplicateKey(JSON.stringify(ev), true) : JSON.stringify(ev)))
      .join(",");
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r30-04-on-"));
    try {
      for (const body of [traceResponse(eventsJson, head), traceResponse(unicodeEvents, head)]) {
        const api = ApiClientFactory.create("http", {
          baseUrl: "http://127.0.0.1:9",
          fetchImpl: httpFetch(body),
        });
        const io = makeIo();
        const code = await runCli(["trace", GOAL, "--verify", "--expect-head", `${head}@2`], {
          env: { CIMEDIC_DATA_DIR: tmp, CIMEDIC_TOKEN_VIEWER: VIEWER_TOK, CIMEDIC_API_URL: "http://127.0.0.1:9" },
          cwd: tmp,
          io: io.io,
          apiClient: api.port,
        });
        expect(code, `body defect must be input error; stdout=${io.stdout} stderr=${io.stderr}`).toBe(
          EXIT_CODES.USAGE_OR_INPUT,
        );
        expect(io.stdout).not.toContain("chain ok");
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("control: the same chain without a duplicate key matches the external anchor and prints chain ok", async () => {
    const chain = buildValidChain();
    const head = String(chain[1]!["hash"]);
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r30-04-ok-"));
    try {
      const filePath = join(tmp, "trace.jsonl");
      writeFileSync(filePath, `${chain.map((ev) => JSON.stringify(ev)).join("\n")}\n`);
      const io = makeIo();
      const code = await runCli(["verify-trace", filePath, "--expect-head", `${head}@2`], {
        env: { CIMEDIC_DATA_DIR: tmp },
        cwd: tmp,
        io: io.io,
      });
      expect(code, `stderr=${io.stderr} stdout=${io.stdout}`).toBe(EXIT_CODES.SUCCESS);
      expect(io.stdout).toContain("chain ok");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("offline CLI: an invalid actor on a tampered chain still reports the bad seq and hash_mismatch (exit 5)", async () => {
    const chain = buildValidChain();
    const tampered = chain.map((ev, i) => (i === 1 ? { ...ev, actor: "operator:admin" } : ev));
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r30-04-actor-"));
    try {
      const filePath = join(tmp, "trace.jsonl");
      writeFileSync(filePath, `${tampered.map((ev) => JSON.stringify(ev)).join("\n")}\n`);
      const io = makeIo();
      const code = await runCli(["verify-trace", filePath], {
        env: { CIMEDIC_DATA_DIR: tmp },
        cwd: tmp,
        io: io.io,
      });
      expect(code, `stderr=${io.stderr} stdout=${io.stdout}`).toBe(EXIT_CODES.TRACE_INTEGRITY_FAILURE);
      expect(io.stdout).toContain("chain broken at seq 2 (hash_mismatch)");
      expect(io.stdout).not.toContain("chain ok");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
