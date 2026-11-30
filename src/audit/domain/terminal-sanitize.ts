// R23-05 (A2 #5): terminal-safe display fields for trace CLI output (mirrors kill-report grammar).

const TRACE_ESC_SEQUENCE_RE = new RegExp(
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

/** Strip ESC sequences, C0/DEL/C1, CR/LF, and Unicode line/bidi controls for operator terminal output. */
export function sanitizeTerminalDisplayField(input: string): string {
  const withoutEsc = input.replace(TRACE_ESC_SEQUENCE_RE, "");
  let out = "";
  for (let i = 0; i < withoutEsc.length; i += 1) {
    const code = withoutEsc.charCodeAt(i);
    const ch = withoutEsc[i]!;
    if (ch === "\r" || ch === "\n") {
      out += " ";
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      continue;
    }
    if (
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      continue;
    }
    out += ch;
  }
  return out;
}