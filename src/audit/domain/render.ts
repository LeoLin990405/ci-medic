// Pure deterministic trace renderer (INV-AUD-2, C7-TRC-02, D-6, D-10).
// Zero I/O, zero npm or Node core imports.
import type { DatabaseHead } from "../ports/event-reader.js";
import { sanitizeTerminalDisplayField } from "./terminal-sanitize.js";
import { formatVerifyVerdict, type VerifyChainResult } from "./verify.js";

export interface RenderTraceInput {
  readonly goalId: string;
  readonly generatedAt: string;
  readonly events: ReadonlyArray<Record<string, unknown>>;
  readonly dbHead: DatabaseHead | null;
  readonly verify: VerifyChainResult;
}

export interface RenderedTrace {
  readonly traceJsonl: string;
  readonly traceHeadJson: string;
  readonly traceMd: string;
  readonly cliLines: string[];
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(obj).sort()) {
      const v = obj[key];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function escapeMarkdownCell(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    const ch = input[i]!;
    if (ch === "\r" || ch === "\n") {
      out += " ";
    } else if (code < 0x20 || code === 0x7f) {
      // Strip remaining C0 control characters.
      continue;
    } else if (ch === "|") {
      out += "\\|";
    } else if (ch === "`") {
      out += "\\`";
    } else if (ch === "<") {
      out += "&lt;";
    } else if (ch === ">") {
      out += "&gt;";
    } else {
      out += ch;
    }
  }
  return out;
}

function strOf(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return canonicalJson(v);
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function summarizeEvent(ev: Record<string, unknown>): string {
  const type = strOf(ev["type"]);
  const payload = asRecord(ev["payload"]);
  switch (type) {
    case "goal.received":
      return strOf(payload["objective"]);
    case "goal.finished":
      return `outcome=${strOf(payload["outcome"])} ${strOf(payload["summary"])}`.trim();
    case "goal.stopped":
      return `reason=${strOf(payload["reason"])} ${strOf(payload["summary"])}`.trim();
    case "worker.output":
      return strOf(payload["text"]);
    case "guard.escalated":
      return `level=${strOf(payload["level"])} detector=${strOf(payload["detector"])} ${strOf(payload["observed"])}/${strOf(payload["threshold"])}`;
    case "review.passed":
    case "review.rejected": {
      const checks = Array.isArray(payload["checks"]) ? payload["checks"] : [];
      const formatted = checks
        .map((c) => {
          const item = asRecord(c);
          return `${strOf(item["id"])}=${item["ok"] === true ? "ok" : "fail"}`;
        })
        .join(", ");
      return formatted || strOf(payload["outcome"] ?? payload["mode"]);
    }
    default:
      return canonicalJson(payload);
  }
}

export function renderTrace(input: RenderTraceInput): RenderedTrace {
  const { goalId, generatedAt, events, dbHead, verify } = input;

  const traceJsonl = events.map((ev) => canonicalJson(ev)).join("\n") + (events.length > 0 ? "\n" : "");
  const traceHeadJson = dbHead
    ? `${JSON.stringify({ db_head: dbHead.last_hash, db_head_seq: dbHead.last_seq })}\n`
    : `${JSON.stringify({ db_head: verify.end_hash, db_head_seq: verify.end_seq })}\n`;

  const verdictLine = formatVerifyVerdict(verify);
  const endHash = sanitizeTerminalDisplayField(verify.end_hash ?? "none");
  const endSeq = sanitizeTerminalDisplayField(String(verify.end_seq ?? 0));

  let objective = "";
  let terminalLine = "in_progress";
  let stoppedReason: string | null = null;
  for (const ev of events) {
    const payload = asRecord(ev["payload"]);
    if (ev["type"] === "goal.received" && objective === "") {
      objective = strOf(payload["objective"]);
    } else if (ev["type"] === "goal.finished") {
      terminalLine = `finished (${strOf(payload["outcome"])})`;
    } else if (ev["type"] === "goal.stopped") {
      stoppedReason = strOf(payload["reason"]);
      terminalLine = `stopped (${stoppedReason})`;
    }
  }

  const mdLines: string[] = [
    `# Trace ${escapeMarkdownCell(goalId)}`,
    `generated_at: ${escapeMarkdownCell(generatedAt)}`,
    "",
    "## Summary",
    "",
    `- goal_id: ${escapeMarkdownCell(goalId)}`,
    `- objective: ${escapeMarkdownCell(objective)}`,
    `- status: ${escapeMarkdownCell(terminalLine)}`,
    `- events: ${events.length}`,
    `- verdict: ${escapeMarkdownCell(verdictLine)}`,
    `- chain_head: ${escapeMarkdownCell(endHash)} (seq ${endSeq}, length ${events.length})`,
  ];
  if (dbHead) {
    mdLines.push(`- database_head: ${escapeMarkdownCell(dbHead.last_hash)} (seq ${dbHead.last_seq})`);
  }

  // Section 2: Guard interventions (closed section heading per design D-10 / 5.7)
  mdLines.push("", "## Guard interventions", "");
  const guardEvents = events.filter((ev) => ev["type"] === "guard.escalated");
  if (guardEvents.length === 0) {
    mdLines.push("none");
  } else {
    mdLines.push(
      "| seq | level | detector | observed/threshold | task | turn | detail |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const ev of guardEvents) {
      const p = asRecord(ev["payload"]);
      const seq = escapeMarkdownCell(strOf(ev["goal_seq"]));
      const level = escapeMarkdownCell(strOf(p["level"]));
      const detector = escapeMarkdownCell(strOf(p["detector"]));
      const ratio = escapeMarkdownCell(`${strOf(p["observed"])}/${strOf(p["threshold"])}`);
      const task = escapeMarkdownCell(strOf(p["task_id"] ?? ev["task_id"]));
      const turn = escapeMarkdownCell(strOf(p["turn_id"]));
      const detail = escapeMarkdownCell(strOf(p["detail"]));
      mdLines.push(`| ${seq} | ${level} | ${detector} | ${ratio} | ${task} | ${turn} | ${detail} |`);
    }
  }
  if (stoppedReason === "runaway_detected") {
    mdLines.push("", "stopped: runaway_detected");
  }

  // Section 3: Reviews
  mdLines.push("", "## Reviews", "");
  const reviewEvents = events.filter((ev) => ev["type"] === "review.passed" || ev["type"] === "review.rejected");
  if (reviewEvents.length === 0) {
    mdLines.push("none");
  } else {
    mdLines.push(
      "| seq | result | task | detail | checks |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const ev of reviewEvents) {
      const p = asRecord(ev["payload"]);
      const checks = Array.isArray(p["checks"])
        ? p["checks"]
            .map((c) => {
              const item = asRecord(c);
              return `${strOf(item["id"])}=${item["ok"] === true ? "ok" : "fail"}`;
            })
            .join(", ")
        : "";
      const detail = strOf(p["outcome"] ?? p["mode"]);
      mdLines.push(
        `| ${escapeMarkdownCell(strOf(ev["goal_seq"]))} | ${escapeMarkdownCell(strOf(ev["type"]))} | ${escapeMarkdownCell(strOf(p["task_id"] ?? ev["task_id"]))} | ${escapeMarkdownCell(detail)} | ${escapeMarkdownCell(checks)} |`,
      );
    }
  }

  // Section 4: Events
  mdLines.push("", "## Events", "");
  mdLines.push(
    "| seq | ts | type | actor | task | summary |",
    "| --- | --- | --- | --- | --- | --- |",
  );
  for (const ev of events) {
    const seq = escapeMarkdownCell(strOf(ev["goal_seq"]));
    const ts = escapeMarkdownCell(strOf(ev["ts"]));
    const type = escapeMarkdownCell(strOf(ev["type"]));
    const actor = escapeMarkdownCell(strOf(ev["actor"]));
    const task = escapeMarkdownCell(strOf(ev["task_id"]));
    const summary = escapeMarkdownCell(summarizeEvent(ev));
    mdLines.push(`| ${seq} | ${ts} | ${type} | ${actor} | ${task} | ${summary} |`);
  }

  const cliLines: string[] = [
    verdictLine,
    `chain head: ${endHash} (seq ${endSeq}, length ${events.length})`,
  ];
  if (dbHead && (dbHead.last_hash !== (verify.end_hash ?? "none") || dbHead.last_seq !== (verify.end_seq ?? 0))) {
    cliLines.push(
      `database head: ${sanitizeTerminalDisplayField(dbHead.last_hash)} (seq ${sanitizeTerminalDisplayField(String(dbHead.last_seq))})`,
    );
  }

  return {
    traceJsonl,
    traceHeadJson,
    traceMd: `${mdLines.join("\n")}\n`,
    cliLines,
  };
}
