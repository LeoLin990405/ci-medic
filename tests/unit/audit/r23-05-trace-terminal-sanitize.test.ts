// R23-05: sanitize trace CLI fields against malicious control/escape/bidi bytes.
import { describe, expect, it } from "vitest";
import { renderTrace } from "../../../src/audit/domain/render.js";
import { sanitizeTerminalDisplayField } from "../../../src/audit/domain/terminal-sanitize.js";

const EVIL_HASH = "ab12\u001b[31m\r\nforged\u202e";
const EVIL_GOAL = "g_01JD\u001b]8;;evil\u0007";

function findForbiddenControlBytes(text: string): number[] {
  const bad: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) continue;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) bad.push(code);
    if (
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      bad.push(code);
    }
    if (text[i] === "\u001b") bad.push(0x1b);
  }
  return bad;
}

describe("R23-05 trace render terminal sanitization", () => {
  it("A2 #5: renderTrace cliLines strip control bytes from endHash and dbHead", () => {
    const rendered = renderTrace({
      goalId: EVIL_GOAL,
      generatedAt: "2026-11-29T00:00:00.000Z",
      events: [{ goal_seq: 1, type: "goal.received", payload: { objective: "x" } }],
      dbHead: { last_hash: EVIL_HASH, last_seq: 9 },
      verify: {
        ok: false,
        end_hash: EVIL_HASH,
        end_seq: 1,
        db_head: { last_hash: EVIL_HASH, last_seq: 9 },
        anchor: null,
        first_bad_seq: 1,
        missing_seq: null,
        reason: "hash_mismatch",
        head_mismatch_source: "database",
        verdict_mismatch: false,
        server_verdict: { ok: false, reason: "hash_mismatch" },
      },
    });
    for (const line of rendered.cliLines) {
      expect(findForbiddenControlBytes(line), line).toEqual([]);
    }
    expect(rendered.cliLines.some((l) => l.startsWith("chain head:"))).toBe(true);
    expect(rendered.cliLines.some((l) => l.startsWith("database head:"))).toBe(true);
  });

  it("A2 #5: sanitizeTerminalDisplayField preserves visible hash prefix", () => {
    const sanitized = sanitizeTerminalDisplayField(EVIL_HASH);
    expect(sanitized.startsWith("ab12")).toBe(true);
    expect(findForbiddenControlBytes(sanitized)).toEqual([]);
  });
});