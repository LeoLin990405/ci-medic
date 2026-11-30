// Developer tests for the D4 prepare pipeline, fingerprints, entry matrix, and hashes.
import { expect, it } from "vitest";
import { jcs, sha256hex } from "../../helpers/jcs.js";
import { importAllOrFail } from "../../helpers/importOrFail.js";

const GOAL = "g_01JD00000000000000000000G1";
const TASK = "t_01JD00000000000000000000T1";
const CAUSE = "e_01JD00000000000000000000C1";
const OUTBOX = "o_01JD00000000000000000000B1";
const TS = "2026-11-28T00:00:00.000Z";
const SHA = "ab".repeat(32);
const SECRET = "SyntheticSecretValue";

async function api() {
  return importAllOrFail("src/infra/store/index.ts", [
    "allowedTypes",
    "commandFingerprint",
    "eventFingerprint",
    "newEventId",
    "prepareArtifactText",
    "prepareAudit",
    "prepareEvent",
    "prepareLastError",
    "EntryNotAllowed",
    "InvalidEvent",
  ]);
}

function independent(envelope: Record<string, unknown>): { payload_sha256: string; hash: string } {
  const header: Record<string, unknown> = {};
  for (const key of Object.keys(envelope)) {
    if (key === "hash" || key === "payload") continue;
    header[key] = envelope[key];
  }
  const prev = typeof envelope["prev_hash"] === "string" ? envelope["prev_hash"] : "";
  return {
    payload_sha256: sha256hex(jcs(envelope["payload"])),
    hash: sha256hex(prev + jcs(header)),
  };
}

function outputDraft(line: number, text = "line") {
  return {
    type: "worker.output",
    v: 1,
    actor: "worker:mock",
    task_id: TASK,
    causation_id: CAUSE,
    idem_key: `worker.output:${line}`,
    payload: {
      task_id: TASK,
      line_no: line,
      stream: "stdout",
      text,
      truncated: false,
      tool_signature: null,
    },
  };
}

it("C2-IDEM-01 event fingerprint includes actor, causation, and json null", async () => {
  const { eventFingerprint } = await api();
  const base = {
    type: "worker.output",
    v: 1,
    actor: "worker:mock",
    task_id: null,
    causation_id: null,
    payload_sha256: SHA,
  };
  const stored = eventFingerprint(base);
  const again = sha256hex(jcs({
    causation_id: null,
    actor: "worker:mock",
    payload_sha256: SHA,
    task_id: null,
    type: "worker.output",
    v: 1,
  }));
  expect(stored).toBe(again);
  expect(eventFingerprint({ ...base, actor: "worker:codex" })).not.toBe(stored);
  expect(eventFingerprint({ ...base, causation_id: CAUSE })).not.toBe(stored);
  expect(eventFingerprint({ ...base, task_id: TASK })).not.toBe(stored);
});

it("C2-CMD-08 command fingerprint compares kind, task, and payload", async () => {
  const { commandFingerprint } = await api();
  const left = commandFingerprint({
    kind: "start_worker",
    task_id: TASK,
    payload: { b: 1, a: "x" },
  });
  const right = sha256hex(jcs({ payload: { a: "x", b: 1 }, task_id: TASK, kind: "start_worker" }));
  expect(left).toBe(right);
  expect(commandFingerprint({
    kind: "start_worker",
    task_id: TASK,
    payload: { b: 2, a: "x" },
  })).not.toBe(left);
});

it("C2-PORT-03 newEventId is an event id from the injected clock", async () => {
  const { newEventId } = await api();
  const id = newEventId(1_700_000_000_000, () => 0);
  expect(id).toMatch(/^e_[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(newEventId(1_700_000_000_000, () => 0)).toBe(id);
  expect(newEventId(1_700_000_000_001, () => 0)).not.toBe(id);
});

it("C2-PORT-05 entry matrix is table driven and worker.output needs no outbox id", async () => {
  const { allowedTypes, prepareEvent, EntryNotAllowed } = await api();
  expect(allowedTypes("withGoalTx")).not.toContain("worker.exited");
  expect(allowedTypes("withGoalTx")).toContain("task.created");
  expect(allowedTypes("appendCommandEvents", "start_worker")).toEqual([
    "worker.started",
    "worker.output",
    "worker.progress",
  ]);
  expect(allowedTypes("completeCommand", "start_worker")).toContain("worker.exited");
  expect(allowedTypes("completeCommand", "start_worker")).toContain("guard.escalated");
  expect(allowedTypes("appendCommandEvents", "stop_worker")).toEqual([]);
  expect(allowedTypes("completeCommand", "stop_worker")).toEqual(["worker.exited", "review.rejected"]);
  expect(allowedTypes("appendCommandEvents", "run_review")).not.toContain("worker.exited");
  expect(allowedTypes("createGoal")).toEqual(["goal.received", "goal.stopped"]);

  const forged = () => prepareEvent(outputDraft(1), {
    entry: "withGoalTx",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 2,
    id: "e_01JD00000000000000000000E1",
    ts: TS,
    prev_hash: SHA,
  });
  expect(forged).toThrow(EntryNotAllowed);

  const prepared = prepareEvent(outputDraft(1), {
    entry: "appendCommandEvents",
    commandKind: "start_worker",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 2,
    id: "e_01JD00000000000000000000E1",
    ts: TS,
    prev_hash: SHA,
    knownSecrets: [],
  });
  const payload = prepared.envelope["payload"] as Record<string, unknown>;
  expect(payload).not.toHaveProperty("outbox_id");
  expect(prepared.envelope["hash"]).toBe(independent(prepared.envelope).hash);
});

it("C2-PORT-03a pipeline redacts free text and rejects structural secrets", async () => {
  const { prepareEvent, InvalidEvent } = await api();
  const prepared = prepareEvent(outputDraft(1, `see ${SECRET} now`), {
    entry: "appendCommandEvents",
    commandKind: "start_worker",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 2,
    id: "e_01JD00000000000000000000E2",
    ts: TS,
    prev_hash: SHA,
    knownSecrets: [SECRET],
  });
  const text = JSON.stringify(prepared.envelope);
  expect(text).not.toContain(SECRET);
  expect(text).toContain("[REDACTED:known_secret]");
  expect(independent(prepared.envelope).payload_sha256).toBe(prepared.envelope["payload_sha256"]);

  const structural = () => prepareEvent({
    type: "task.created",
    v: 1,
    actor: "host",
    task_id: TASK,
    causation_id: CAUSE,
    idem_key: "task.created:1",
    payload: {
      task_id: TASK,
      role: "worker",
      step_id: "s1",
      plan_version: 1,
      executor: "mock",
      objective: "fix",
      scope_globs: [SECRET],
      attempt: 1,
      retry_of: null,
      workspace_ref: "ws/demo",
      base: { kind: "fixture", commit: "ab".repeat(20) },
    },
  }, {
    entry: "withGoalTx",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 2,
    id: "e_01JD00000000000000000000E3",
    ts: TS,
    prev_hash: SHA,
    knownSecrets: [SECRET],
  });
  expect(structural).toThrow(InvalidEvent);
  try {
    structural();
  } catch (error) {
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(JSON.stringify(error)).toContain("secret_in_structural_field");
  }
});

it("C2-PORT-03a long free text is truncated and a long idem key is rejected", async () => {
  const { prepareEvent, InvalidEvent } = await api();
  const prepared = prepareEvent(outputDraft(4, "a".repeat(10 * 1024)), {
    entry: "appendCommandEvents",
    commandKind: "start_worker",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 3,
    id: "e_01JD00000000000000000000E4",
    ts: TS,
    prev_hash: SHA,
  });
  const payload = prepared.envelope["payload"] as { text: string; truncated: boolean };
  expect(Buffer.byteLength(payload.text)).toBeLessThanOrEqual(4096);
  expect(payload.truncated).toBe(true);

  const longKey = () => prepareEvent({
    ...outputDraft(5),
    idem_key: "k".repeat(400),
  }, {
    entry: "appendCommandEvents",
    commandKind: "start_worker",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 4,
    id: "e_01JD00000000000000000000E5",
    ts: TS,
    prev_hash: SHA,
  });
  expect(longKey).toThrow(InvalidEvent);
  try {
    longKey();
  } catch (error) {
    expect(JSON.stringify(error)).not.toContain("k".repeat(400));
  }
});

it("C2-PORT-03a allows a schema float, rejects an integer field float, and rejects an unsafe integer", async () => {
  const { prepareEvent, InvalidEvent } = await api();
  const evidence = prepareEvent({
    type: "task.evidence",
    v: 1,
    actor: "host",
    task_id: TASK,
    causation_id: CAUSE,
    idem_key: "task.evidence:1",
    payload: {
      task_id: TASK,
      outbox_id: OUTBOX,
      diff_artifact: null,
      files: [],
      scope_ok: true,
      out_of_scope: [],
      result_commit: null,
      argv_artifact: null,
      worker_report: { subtype: "ok", num_turns: 1, cost_usd: 0.41 },
    },
  }, {
    entry: "completeCommand",
    commandKind: "start_worker",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 5,
    id: "e_01JD00000000000000000000E6",
    ts: TS,
    prev_hash: SHA,
  });
  const report = (evidence.envelope["payload"] as { worker_report: { cost_usd: number } }).worker_report;
  expect(report.cost_usd).toBe(0.41);
  expect(independent(evidence.envelope)).toEqual({
    payload_sha256: evidence.envelope["payload_sha256"],
    hash: evidence.envelope["hash"],
  });

  const exited = (duration: number) => () => prepareEvent({
    type: "worker.exited",
    v: 1,
    actor: "host",
    task_id: TASK,
    causation_id: CAUSE,
    idem_key: "worker.exited:1",
    payload: {
      task_id: TASK,
      outbox_id: OUTBOX,
      exit_code: 0,
      signal: null,
      reason: "exited",
      duration_ms: duration,
      detail: "done",
    },
  }, {
    entry: "completeCommand",
    commandKind: "start_worker",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 6,
    id: "e_01JD00000000000000000000E7",
    ts: TS,
    prev_hash: SHA,
  });
  expect(exited(1.5)).toThrow(InvalidEvent);
  try {
    exited(2 ** 53)();
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidEvent);
    expect(JSON.stringify(error)).toContain("number_out_of_range");
  }
});

it("C2-PORT-03a non-json payload values are rejected and not stored", async () => {
  const { prepareEvent, InvalidEvent } = await api();
  const draft = outputDraft(8);
  const run = (payload: Record<string, unknown>) => () => prepareEvent({
    ...draft,
    payload,
  }, {
    entry: "appendCommandEvents",
    commandKind: "start_worker",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 7,
    id: "e_01JD00000000000000000000E8",
    ts: TS,
    prev_hash: SHA,
  });
  expect(run({ ...draft.payload, text: 10n as unknown as string })).toThrow(InvalidEvent);
  expect(run({ ...draft.payload, text: (() => "no") as unknown as string })).toThrow(InvalidEvent);
});

it("C2-CHAIN-01 stored rows match an independent recomputation", async () => {
  const { prepareEvent } = await api();
  const genesis = sha256hex(`genesis:${GOAL}`);
  let prev = genesis;
  const stored = [];
  for (let line = 1; line <= 20; line += 1) {
    const prepared = prepareEvent(outputDraft(line, `row ${line}`), {
      entry: "appendCommandEvents",
      commandKind: "start_worker",
      tenant_id: "default",
      goal_id: GOAL,
      goal_seq: line,
      id: `e_${String(line).padStart(26, "0")}`,
      ts: TS,
      prev_hash: prev,
    });
    stored.push(prepared.envelope);
    prev = String(prepared.envelope["hash"]);
  }
  expect(stored[0]?.["prev_hash"]).toBe(genesis);
  for (const envelope of stored) {
    expect(independent(envelope)).toEqual({
      payload_sha256: envelope["payload_sha256"],
      hash: envelope["hash"],
    });
    expect(envelope["fingerprint"]).toBeUndefined();
  }
  expect(stored[1]?.["prev_hash"]).toBe(stored[0]?.["hash"]);
});

it("C2-PORT-03a audit metadata, last_error, and artifact text stay inside the pipeline", async () => {
  const { prepareAudit, prepareArtifactText, prepareLastError, InvalidEvent } = await api();
  const audit = prepareAudit({
    role: "operator",
    action: "goal_submit",
    target: GOAL,
    request_id: "r_01JD00000000000000000000R1",
    kill_id: null,
    knownSecrets: [SECRET],
  });
  expect(audit.action).toBe("goal_submit");
  expect(audit.kill_id).toBeNull();

  for (const row of [
    { role: "root", action: "goal_submit", target: GOAL, request_id: "r_01JD00000000000000000000R1" },
    { role: "operator", action: "goal_submit", target: "../x", request_id: "r_01JD00000000000000000000R1" },
    { role: "operator", action: "goal_submit", target: GOAL, request_id: SECRET },
  ]) {
    expect(() => prepareAudit({ ...row, kill_id: null, knownSecrets: [SECRET] })).toThrow(InvalidEvent);
  }

  const errorText = prepareLastError("e".repeat(3000), []);
  expect(Buffer.byteLength(errorText)).toBeLessThanOrEqual(2048);

  expect(() => prepareArtifactText(Uint8Array.of(0xff), [])).toThrow(InvalidEvent);
  try {
    prepareArtifactText(Uint8Array.of(0xff), []);
  } catch (error) {
    expect(JSON.stringify(error)).toContain("artifact_not_utf8");
  }
  const redacted = prepareArtifactText(new TextEncoder().encode(`log ${SECRET}`), [SECRET]);
  expect(redacted).not.toContain(SECRET);
  expect(redacted).toContain("[REDACTED:known_secret]");
});
