// Terminal-safe formatting and event class colouring (INV-CLI-1, C7-CLI-03, C7-CLI-04, D-8, D-10).
// Event class colours are extensible via EVENT_CLASS_COLORS; unknown types fall back to default.
import { sanitizeTerminalDisplayField } from "../../../audit/index.js";

// R24-04 (A2 Imp #3): single terminal-safe display grammar for ALL operator-printed error/Goal fields
// (strip ESC/OSC/CSI, C0/DEL/C1, CR/LF, and Unicode line/bidi controls) before stdout/stderr.
export function sanitizeTerminalText(input: string): string {
  return sanitizeTerminalDisplayField(input);
}

const ANSI_RESET = "\u001b[0m";

export const EVENT_CLASS_COLORS: Readonly<Record<string, string>> = {
  agent: "\u001b[36m",
  policy: "\u001b[34m",
  task: "\u001b[33m",
  outbox: "\u001b[33m",
  worker: "\u001b[32m",
  review: "\u001b[35m",
  timer: "\u001b[90m",
  budget: "\u001b[90m",
  guard: "\u001b[1;31m",
  operator: "\u001b[93m",
  goal: "\u001b[1;37m",
};

const DEFAULT_EVENT_COLOR = "\u001b[37m";

// Strip OSC, DCS/SOS/PM/APC, CSI (7-bit & 8-bit), and 2-byte ESC sequences.
// Using constructor strings avoids eslint no-control-regex warnings while staying exact.
const ESC_SEQUENCE_RE = new RegExp(
  [
    "\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)",
    "\\u001b[PX^_][^\\u001b]*\\u001b\\\\",
    "\\u001b\\[[0-?]*[ -/]*[@-~]",
    "\\u001b[@-Z\\\\-_]",
    "\\u009d[^\\u0007\\u009c]*(?:\\u0007|\\u009c)",
    "\\u009b[0-?]*[ -/]*[@-~]",
  ].join("|"),
  "g",
);

export function stripTerminalControl(input: string, opts?: { readonly allowNewlines?: boolean }): string {
  const withoutEsc = input.replace(ESC_SEQUENCE_RE, "");
  const allowNewlines = opts?.allowNewlines === true;
  let out = "";
  for (let i = 0; i < withoutEsc.length; i += 1) {
    const code = withoutEsc.charCodeAt(i);
    const ch = withoutEsc[i]!;
    if (ch === "\n") {
      out += allowNewlines ? "\n" : " ";
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      continue;
    }
    out += ch;
  }
  return out;
}

export function truncateSummary(input: string, maxChars = 160): string {
  if (input.length <= maxChars) return input;
  return input.slice(0, maxChars);
}

export function shouldUseColor(opts: {
  readonly isTTY: boolean;
  readonly env: Record<string, string | undefined>;
}): boolean {
  if (opts.env["FORCE_COLOR"] === "1") return true;
  if (opts.env["NO_COLOR"] !== undefined && opts.env["NO_COLOR"] !== "") return false;
  return opts.isTTY;
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function strOf(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return "";
  }
}

function eventClassOf(type: string, payload: Record<string, unknown>): string {
  if (type === "guard.escalated") return "guard";
  if (type === "goal.stopped" && payload["reason"] === "runaway_detected") return "guard";
  const prefix = type.split(".")[0] ?? "";
  return prefix;
}

function formatWorkerHandle(handle: unknown): string {
  if (typeof handle === "string") return handle;
  const h = asObj(handle);
  if (typeof h["container_name"] === "string" && h["container_name"].length > 0) {
    return h["container_name"];
  }
  if (typeof h["pgid"] === "number" && Number.isSafeInteger(h["pgid"])) {
    return `pgid:${h["pgid"]}`;
  }
  return strOf(h["host_id"]);
}

function rawSummaryOf(type: string, payload: Record<string, unknown>): string {
  switch (type) {
    case "goal.received":
      return strOf(payload["objective"]);
    case "agent.decision": {
      const dec = asObj(payload["decision"]);
      const tool = strOf(dec["tool"]);
      if (tool) {
        const args = asObj(dec["args"]);
        if (tool === "classify" && args["size"]) return `classify=${strOf(args["size"])}`;
        if (tool === "finish" && args["outcome"]) return `finish outcome=${strOf(args["outcome"])}`;
        if (tool === "stop" && args["reason_code"]) return `stop reason=${strOf(args["reason_code"])}`;
        return tool;
      }
      const kind = strOf(payload["kind"]);
      const size = strOf(payload["size"]);
      if (kind && size) return `${kind}=${size}`;
      if (kind) return kind;
      return strOf(payload["action"] ?? payload["summary"]);
    }
    case "policy.allowed":
      return strOf(payload["tool"] ?? payload["action"]);
    case "policy.rejected":
    case "policy.denied":
      return strOf(payload["rule"] ?? payload["action"] ?? payload["reason"]);
    case "worker.started":
      return formatWorkerHandle(payload["handle"]) || strOf(payload["task_id"]);
    case "worker.output":
      return strOf(payload["text"]);
    case "worker.exited": {
      const exitCode = payload["exit_code"];
      const reason = strOf(payload["reason"]);
      return exitCode !== undefined && exitCode !== null ? `${String(exitCode)} ${reason}`.trim() : reason;
    }
    case "review.passed":
    case "review.rejected": {
      const checks = Array.isArray(payload["checks"]) ? payload["checks"] : [];
      const parts = checks.map((item) => {
        const c = asObj(item);
        return `${strOf(c["id"])}=${c["ok"] === true ? "ok" : "fail"}`;
      });
      return parts.join(" ") || strOf(payload["outcome"]);
    }
    case "guard.escalated": {
      const level = strOf(payload["level"]);
      const detector = strOf(payload["detector"]);
      const obs = payload["observed"];
      const thr = payload["threshold"];
      const ratio = obs !== undefined && thr !== undefined ? ` ${String(obs)}/${String(thr)}` : "";
      return `level=${level} detector=${detector}${ratio}`;
    }
    case "goal.finished":
      return `outcome=${strOf(payload["outcome"])}`;
    case "goal.stopped":
      return `reason=${strOf(payload["reason"])}`;
    default:
      return strOf(payload["summary"] ?? payload["reason"] ?? payload["kind"] ?? "");
  }
}

export function formatMonitorLine(
  ev: Record<string, unknown>,
  opts: { readonly color: boolean },
): string {
  const goalId = stripTerminalControl(strOf(ev["goal_id"]));
  const shortId = goalId.length > 12 ? goalId.slice(0, 12) : goalId;
  const type = stripTerminalControl(strOf(ev["type"]));
  const payload = asObj(ev["payload"]);

  let safeSummary = "";
  try {
    safeSummary = truncateSummary(stripTerminalControl(rawSummaryOf(type, payload)), 160);
  } catch {
    safeSummary = "";
  }

  const isGuard = type === "guard.escalated" || (type === "goal.stopped" && payload["reason"] === "runaway_detected");
  const baseLine = isGuard
    ? `[guard] ${type}${safeSummary ? ` ${safeSummary}` : ""}`
    : `[monitor] ${shortId} ${type}${safeSummary ? ` ${safeSummary}` : ""}`;

  if (!opts.color) {
    return baseLine;
  }
  const cls = eventClassOf(type, payload);
  const colorCode = EVENT_CLASS_COLORS[cls] ?? DEFAULT_EVENT_COLOR;
  return `${colorCode}${baseLine}${ANSI_RESET}`;
}
