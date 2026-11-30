// Turn a flat C4-authored row into a C1 envelope + payload for C2 appendEvents (C1-CON-03).
import { redact, redactThenTruncate, writePipeline } from "../../shared-kernel/index.js";

/** C1 envelope-only keys; `task_id` may also appear in event `payload` and is not listed here. */
const ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "tenant_id",
  "goal_id",
  "goal_seq",
  "id",
  "ts",
  "causation_id",
  "type",
  "v",
  "actor",
  "payload",
  "payload_sha256",
  "idem_key",
  "prev_hash",
  "hash",
  "duplicate",
]);

/** First allowed actor per event type (C1 `validateEvent`). */
const ACTOR_FOR_TYPE: Readonly<Record<string, string>> = {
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
  "goal.finished": "host",
  "timer.fired": "host",
  "task.created": "host",
  "task.cancelled": "host",
  "outbox.enqueued": "host",
};

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function actorFor(type: string, explicit: unknown): string {
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  return ACTOR_FOR_TYPE[type] ?? "host";
}

/** Stable idempotency keys for C4-authored drafts (C2-IDEM-01). */
export function idemKeyForDraft(type: string, flat: Record<string, unknown>): string {
  const explicit = flat["idem_key"];
  if (typeof explicit === "string" && explicit.length > 0 && !explicit.endsWith(":0")) return explicit;
  const turnId = textOf(flat["turn_id"]);
  switch (type) {
    case "agent.turn.started":
      return turnId !== undefined ? `turn:${turnId}:started` : `${type}:missing-turn`;
    case "agent.tool.called":
      return turnId !== undefined ? `tool:${turnId}:${Math.max(1, Number(flat["step"]) || 1)}:called` : `${type}:missing-turn`;
    case "agent.tool.returned":
      return turnId !== undefined ? `tool:${turnId}:${Math.max(1, Number(flat["step"]) || 1)}:returned` : `${type}:missing-turn`;
    case "agent.decision":
      return turnId !== undefined ? `turn:${turnId}:decision` : `${type}:missing-turn`;
    case "agent.turn.failed":
      return turnId !== undefined ? `turn:${turnId}:failed` : `${type}:missing-turn`;
    case "policy.allowed":
    case "policy.rejected":
      return `policy:${textOf(flat["decision_event_id"]) ?? "missing"}`;
    case "timer.fired": {
      const key = textOf(flat["timer_key"]) ?? textOf(flat["key"]);
      const gen = flat["generation"];
      return key !== undefined && typeof gen === "number"
        ? `timer:${key}:${gen}:timer.fired`
        : `${type}:missing-timer`;
    }
    case "guard.escalated": {
      const goalId = textOf(flat["goal_id"]);
      const level = textOf(flat["level"]);
      const seq = flat["goal_seq"];
      if (goalId !== undefined && level !== undefined && typeof seq === "number") {
        return `guard:${goalId}:${level}:${seq}`;
      }
      if (goalId !== undefined && level !== undefined) return `guard:${goalId}:${level}`;
      return `${type}:missing-guard`;
    }
    default:
      return typeof explicit === "string" && explicit.length > 0 ? explicit : `${type}:${String(flat["goal_seq"] ?? 0)}`;
  }
}

function payloadBodyFromFlat(flat: Record<string, unknown>): Record<string, unknown> {
  const nested = recordOf(flat["payload"]);
  if (nested !== undefined && Object.keys(nested).length > 0) return { ...nested };
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(flat)) {
    if (key === "type" || ENVELOPE_KEYS.has(key)) continue;
    payload[key] = value;
  }
  return payload;
}

/**
 * Build the C2 `appendEvents` draft: envelope fields plus a pipeline-scrubbed payload only.
 * Throws `EventSchema` when the payload fails C1 validation.
 */
export function c1DraftFromFlat(
  flat: Record<string, unknown>,
  known?: readonly string[],
): Record<string, unknown> {
  const type = textOf(flat["type"]);
  if (type === undefined) throw Object.assign(new Error("event schema /type"), { code: "EventSchema" });
  const piped = writePipeline(`events/${type}.v1.schema.json`, payloadBodyFromFlat(flat), {
    known: [...(known ?? [])],
    deps: {
      redact: (text, secrets) => redact(text, secrets),
      redactThenTruncate: (text, secrets, maxBytes) => redactThenTruncate(text, secrets, maxBytes),
    },
  });
  if (!piped.ok) {
    const detail = piped.errors.map((error) => `${error.path}:${error.code}`).join(",");
    throw Object.assign(new Error(`event schema ${detail}`), { code: "EventSchema" });
  }
  const drafted: Record<string, unknown> = {
    type,
    v: flat["v"] ?? 1,
    actor: actorFor(type, flat["actor"]),
    idem_key: idemKeyForDraft(type, flat),
    task_id: Object.prototype.hasOwnProperty.call(flat, "task_id") ? flat["task_id"] : null,
    causation_id: Object.prototype.hasOwnProperty.call(flat, "causation_id") ? flat["causation_id"] : null,
    payload: piped.value,
  };
  if (Object.hasOwn(piped.value as object, "task_id")) {
    drafted["task_id"] = (piped.value as Record<string, unknown>)["task_id"];
  }
  if (typeof flat["goal_seq"] === "number") drafted["goal_seq"] = flat["goal_seq"];
  if (typeof flat["goal_id"] === "string") drafted["goal_id"] = flat["goal_id"];
  return drafted;
}