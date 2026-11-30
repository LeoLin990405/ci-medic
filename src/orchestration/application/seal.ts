// Seal a C1 event envelope and run validateEvent. Callers persist the payload only after this accepts it.
import { eventHash, genesisHash, payloadSha256, redact, redactThenTruncate, validateEvent, writePipeline } from "../../shared-kernel/index.js";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TS = "2026-11-28T12:00:00.000Z";
const CAUSATION = "e_00000000000000000000000000";

const ACTOR: Record<string, string> = {
  "agent.turn.started": "host",
  "agent.tool.called": "super-agent",
  "agent.tool.returned": "host",
  "agent.decision": "super-agent",
  "agent.turn.failed": "host",
  "policy.allowed": "policy",
  "policy.rejected": "policy",
  "budget.exhausted": "host",
  "guard.escalated": "host",
  "goal.stopped": "host",
  "worker.exited": "host",
  "review.rejected": "reviewer",
};

let eventSerial = 0;

function eventId(): string {
  eventSerial += 1;
  let n = eventSerial;
  const chars: string[] = [];
  for (let i = 0; i < 26; i += 1) {
    chars.push(ALPHABET[n % 32] ?? "0");
    n = Math.floor(n / 32);
  }
  return `e_${chars.reverse().join("")}`;
}

export interface SealInput {
  type: string;
  goalId: string;
  goalSeq: number;
  payload: Record<string, unknown>;
  causationId?: string;
  prevHash?: string;
  actor?: string;
  idemKey?: string;
  taskId?: string | null;
}

export function sealEvent(input: SealInput): { ok: true; envelope: Record<string, unknown> } | { ok: false; detail: string } {
  const payloadTask = Object.prototype.hasOwnProperty.call(input.payload, "task_id") ? input.payload["task_id"] : undefined;
  const taskId = input.taskId !== undefined ? input.taskId : payloadTask === undefined ? null : payloadTask;
  const envelope: Record<string, unknown> = {
    tenant_id: "default",
    goal_id: input.goalId,
    goal_seq: input.goalSeq,
    id: eventId(),
    ts: TS,
    task_id: taskId === undefined ? null : taskId,
    causation_id: input.causationId ?? CAUSATION,
    type: input.type,
    v: 1,
    actor: input.actor ?? ACTOR[input.type] ?? "host",
    payload: input.payload,
    payload_sha256: payloadSha256(input.payload),
    idem_key: input.idemKey ?? `${input.type}:${input.goalSeq}`,
    prev_hash: input.prevHash ?? genesisHash(input.goalId),
  };
  envelope["hash"] = eventHash(envelope);
  const checked = validateEvent(envelope);
  if (!checked.ok) {
    const detail = checked.errors.map((error) => `${error.path}:${error.code}`).join(",");
    return { ok: false, detail };
  }
  return { ok: true, envelope };
}

/** Validate, redact, and truncate a C1 payload. Pattern and format failures reject the draft. */
export function assertPayload(type: string, payload: unknown, known?: readonly string[]): unknown {
  const checked = writePipeline(`events/${type}.v1.schema.json`, payload, {
    known: [...(known ?? [])],
    deps: {
      redact: (text, known) => redact(text, known),
      redactThenTruncate: (text, known, maxBytes) => redactThenTruncate(text, known, maxBytes),
    },
  });
  if (checked.ok) return checked.value;
  const detail = checked.errors.map((error) => `${error.path}:${error.code}`).join(",");
  throw Object.assign(new Error(`event schema ${detail}`), { code: "EventSchema" });
}
