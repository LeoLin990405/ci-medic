// CLOSED D-11 schema-whitelist projection, pre-serialization per-string redaction,
// sanitized error paths (<extra#n>), and C1 writePipeline decision validation.
//
// HELD (Q-C5-D-HOLD-02 / R4b2-C-01): Unkeyed raw-args SHA-256 fingerprint suffix (` #<16hex>`)
// is intentionally omitted until spec auditors resolve offline guessing risk.

import {
  createStreamRedactor,
  redact,
  redactThenTruncate,
  validator,
  wrapUntrusted,
  writePipeline,
} from "../../shared-kernel/index.js";
import type { Decision, DecisionToolName } from "../ports/contracts.js";
import { ReasoningAbortError } from "../ports/ports.js";
import { compareUtf16, jcs } from "./jcs.js";
import {
  DECISION_TOOL_SCHEMAS,
  getToolSchema,
  type SimpleJsonSchema,
} from "./tool-schemas.js";
import {
  MAX_INVALID_ARGS_PREVIEW_BYTES,
  MAX_TOOL_CALLED_PREVIEW_BYTES,
} from "./turn-result.js";
import { sliceUtf8Prefix, utf8ByteLength, utf8CodePointLength } from "./utf8.js";

const MAX_REPLAY_STRING_BYTES = 1024;
const MAX_REPLAY_ARGS_BYTES = 4096;
export const MAX_REPLAY_TOOL_RESULT_BYTES = 16384;
const MAX_DECISION_VALIDATION_ERROR_ITEMS = 32;
const MAX_DECISION_VALIDATION_ERROR_BYTES = 2048;
const MIN_SECRET_FRAGMENT_BYTES = 8;
const MAX_C1_KNOWN_SECRET_BYTES = 1024;
const PEM_BEGIN_LEADER = "-----BEGIN ";
const PEM_END_LEADER = "-----END ";
const PEM_PRIV_SUFFIX = "PRIVATE KEY-----";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPemLabelChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || c === 32;
}

function matchPemHeader(
  s: string,
  start: number,
  leader: string,
): { end: number; label: string } | null {
  if (!s.startsWith(leader, start)) return null;
  const base = start + leader.length;
  const max = Math.min(40, s.length - base);
  for (let k = max; k >= 0; k -= 1) {
    let valid = true;
    for (let j = 0; j < k; j += 1) {
      if (!isPemLabelChar(s[base + j] ?? "")) {
        valid = false;
        break;
      }
    }
    if (valid && s.startsWith(PEM_PRIV_SUFFIX, base + k)) {
      return {
        end: base + k + PEM_PRIV_SUFFIX.length,
        label: `${s.slice(base, base + k)}PRIVATE KEY`,
      };
    }
  }
  return null;
}

function isExactPemEndLine(line: string, expectedLabel: string): boolean {
  return line === `${PEM_END_LEADER}${expectedLabel}-----`;
}

export interface SensitiveInterval {
  start: number;
  end: number;
  priority: number;
  marker: string;
}

function isAsciiUpper(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 65 && c <= 90;
}

function isAsciiLetter(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isAsciiDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isAsciiAlnum(ch: string): boolean {
  return isAsciiLetter(ch) || isAsciiDigit(ch);
}

function isTokenChar(ch: string): boolean {
  return isAsciiAlnum(ch) || ch === "_" || ch === "-";
}

function isGhPatChar(ch: string): boolean {
  return isAsciiAlnum(ch) || ch === "_";
}

function isUpperNumChar(ch: string): boolean {
  return isAsciiUpper(ch) || isAsciiDigit(ch);
}

function isBearerChar(ch: string): boolean {
  return (
    isAsciiAlnum(ch) ||
    ch === "." ||
    ch === "_" ||
    ch === "~" ||
    ch === "+" ||
    ch === "/" ||
    ch === "=" ||
    ch === "-"
  );
}

function isUrlSchemeChar(ch: string, first: boolean): boolean {
  if (isAsciiLetter(ch)) return true;
  if (first) return false;
  return isAsciiDigit(ch) || ch === "+" || ch === "." || ch === "-";
}

function isUrlPwCodePoint(cp: number): boolean {
  if (cp <= 32 || cp === 0x7f) return false;
  return cp !== 0x2f && cp !== 0x40; // '/' and '@'
}

function collectPemIntervals(normalizedText: string): SensitiveInterval[] {
  if (!normalizedText.includes(PEM_BEGIN_LEADER)) return [];
  const out: SensitiveInterval[] = [];
  let searchFrom = 0;
  while (searchFrom < normalizedText.length) {
    const at = normalizedText.indexOf(PEM_BEGIN_LEADER, searchFrom);
    if (at === -1) break;
    const header = matchPemHeader(normalizedText, at, PEM_BEGIN_LEADER);
    if (header === null || (header.end < normalizedText.length && normalizedText[header.end] !== "\n")) {
      searchFrom = at + PEM_BEGIN_LEADER.length;
      continue;
    }
    if (header.end === normalizedText.length) {
      out.push({
        start: at,
        end: normalizedText.length,
        priority: 3,
        marker: "[REDACTED:private_key_unterminated]",
      });
      break;
    }
    let lineStart = header.end + 1;
    let foundEndPos = -1;
    while (lineStart <= normalizedText.length) {
      const nl = normalizedText.indexOf("\n", lineStart);
      if (nl === -1) {
        if (isExactPemEndLine(normalizedText.slice(lineStart), header.label)) {
          foundEndPos = normalizedText.length;
        }
        break;
      }
      if (isExactPemEndLine(normalizedText.slice(lineStart, nl), header.label)) {
        foundEndPos = nl;
        break;
      }
      lineStart = nl + 1;
    }
    if (foundEndPos >= 0) {
      out.push({
        start: at,
        end: foundEndPos,
        priority: 3,
        marker: "[REDACTED:private_key]",
      });
      searchFrom = foundEndPos;
    } else {
      out.push({
        start: at,
        end: normalizedText.length,
        priority: 3,
        marker: "[REDACTED:private_key_unterminated]",
      });
      break;
    }
  }
  return out;
}

function collectPrefixedBuiltInIntervals(
  text: string,
  prefix: string,
  minLen: number,
  cls: (ch: string) => boolean,
  priority: number,
  marker: string,
  out: SensitiveInterval[],
): void {
  let pos = text.indexOf(prefix, 0);
  while (pos !== -1) {
    let end = pos + prefix.length;
    while (end < text.length && cls(text[end] ?? "")) {
      end += 1;
    }
    if (end - (pos + prefix.length) >= minLen) {
      out.push({ start: pos, end, priority, marker });
    }
    // Strict O(N) advance (R10-02 / C1-RED-02): any `pos2` with `pos2 + prefix.length <= end`
    // terminates at the same `end` and is either a sub-interval of `[pos, end)` or shorter than
    // `minLen`. Starting at `max(pos + 1, end - (prefix.length - 1))` guarantees every character
    // is visited at most once by the inner loop while catching adjacent tokens whose prefix
    // straddles the terminating delimiter (e.g. `Bearer <16>Bearer <16>`).
    const nextFrom = Math.max(pos + 1, end - (prefix.length - 1));
    pos = text.indexOf(prefix, nextFrom);
  }
}

function collectAwsIntervals(text: string, prefix: "AKIA" | "ASIA", out: SensitiveInterval[]): void {
  let pos = text.indexOf(prefix, 0);
  while (pos !== -1) {
    const start = pos + prefix.length;
    if (start + 16 <= text.length) {
      let ok = true;
      for (let k = 0; k < 16; k += 1) {
        if (!isUpperNumChar(text[start + k] ?? "")) {
          ok = false;
          break;
        }
      }
      if (ok) {
        out.push({
          start: pos,
          end: start + 16,
          priority: 1,
          marker: "[REDACTED:aws_access_key]",
        });
      }
    }
    pos = text.indexOf(prefix, pos + 1);
  }
}

function collectUrlCredentialIntervals(text: string, out: SensitiveInterval[]): void {
  let colonPos = text.indexOf("://", 0);
  while (colonPos !== -1) {
    let nextSearch = colonPos + 3;
    // Check whether a valid scheme (`[A-Za-z][A-Za-z0-9+.-]{0,31}`) immediately precedes `://`.
    let hasValidScheme = false;
    const minStart = Math.max(0, colonPos - 32);
    for (let s = colonPos - 1; s >= minStart; s -= 1) {
      const ch = text[s] ?? "";
      if (!isUrlSchemeChar(ch, false)) break;
      if (isAsciiLetter(ch)) {
        hasValidScheme = true;
      }
    }
    if (hasValidScheme) {
      const userStart = colonPos + 3;
      let p = userStart;
      let bytes = 0;
      let colonByte = -1;
      let colonIndex = -1;
      while (p < text.length) {
        const cp = text.codePointAt(p) ?? 0;
        if (!isUrlPwCodePoint(cp)) break;
        if (colonByte < 0 && cp === 0x3a) {
          colonByte = bytes;
          colonIndex = p;
        }
        bytes += utf8CodePointLength(cp);
        p += cp > 0xffff ? 2 : 1;
      }
      if (bytes >= 1) {
        const wholeUser = colonByte < 0 || colonByte >= 257;
        if (wholeUser) {
          if (bytes > 256) {
            out.push({
              start: userStart,
              end: p,
              priority: 1,
              marker: "[REDACTED:url_credential]",
            });
          }
        } else {
          const pwStart = colonIndex + 1;
          const pwBytes = bytes - (colonByte + 1);
          const next = p < text.length ? (text[p] ?? "") : "";
          if (pwBytes > 256 || (pwBytes >= 1 && next === "@")) {
            out.push({
              start: pwStart,
              end: p,
              priority: 1,
              marker: "[REDACTED:url_credential]",
            });
          }
        }
      }
      // `/` terminates `isUrlPwCodePoint`, so no `://` can start before `p - 1` (strict O(N)).
      nextSearch = Math.max(colonPos + 3, p - 1);
    }
    colonPos = text.indexOf("://", nextSearch);
  }
}

export function collectBuiltInIntervals(normalizedText: string): SensitiveInterval[] {
  const out: SensitiveInterval[] = [];
  if (normalizedText.includes("sk-")) {
    collectPrefixedBuiltInIntervals(
      normalizedText,
      "sk-ant-",
      20,
      isTokenChar,
      1.2,
      "[REDACTED:anthropic_key]",
      out,
    );
    collectPrefixedBuiltInIntervals(
      normalizedText,
      "sk-proj-",
      20,
      isTokenChar,
      1.1,
      "[REDACTED:openai_key]",
      out,
    );
    collectPrefixedBuiltInIntervals(
      normalizedText,
      "sk-",
      20,
      isTokenChar,
      1.0,
      "[REDACTED:openai_key]",
      out,
    );
  }
  if (normalizedText.includes("github_pat_")) {
    collectPrefixedBuiltInIntervals(
      normalizedText,
      "github_pat_",
      30,
      isGhPatChar,
      1.0,
      "[REDACTED:github_token]",
      out,
    );
  }
  if (normalizedText.includes("gh")) {
    for (const prefix of ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"]) {
      if (normalizedText.includes(prefix)) {
        collectPrefixedBuiltInIntervals(
          normalizedText,
          prefix,
          30,
          isAsciiAlnum,
          1.0,
          "[REDACTED:github_token]",
          out,
        );
      }
    }
  }
  if (normalizedText.includes("AKIA")) {
    collectAwsIntervals(normalizedText, "AKIA", out);
  }
  if (normalizedText.includes("ASIA")) {
    collectAwsIntervals(normalizedText, "ASIA", out);
  }
  if (normalizedText.includes("Bearer ")) {
    collectPrefixedBuiltInIntervals(
      normalizedText,
      "Bearer ",
      16,
      isBearerChar,
      1.0,
      "[REDACTED:bearer]",
      out,
    );
  }
  if (normalizedText.includes("://")) {
    collectUrlCredentialIntervals(normalizedText, out);
  }
  return out;
}

/**
 * Scrubs PEM private-key blocks on LF-normalized text BEFORE any `known` secret matching runs
 * (R8-03 / A2-C1), so a registered `known` secret overlapping `-----BEGIN ... PRIVATE KEY-----`
 * or `-----END ... PRIVATE KEY-----` can never corrupt PEM delimiter detection and expose key bodies.
 */
export function scrubPemBlocksFirst(normalizedText: string): string {
  const intervals = collectPemIntervals(normalizedText);
  if (intervals.length === 0) return normalizedText;
  const out: string[] = [];
  let cursor = 0;
  for (const iv of intervals) {
    out.push(normalizedText.slice(cursor, iv.start));
    out.push(iv.marker);
    cursor = iv.end;
  }
  out.push(normalizedText.slice(cursor));
  return out.join("");
}

function nextCodePointEnd(s: string, index: number): number {
  const cp = s.codePointAt(index) ?? 0;
  return index + (cp > 0xffff ? 2 : 1);
}

function prevCodePointStart(s: string, endExclusive: number): number {
  if (endExclusive <= 0) return 0;
  const start = endExclusive - 1;
  const low = s.charCodeAt(start);
  if (low >= 0xdc00 && low <= 0xdfff && start > 0) {
    const high = s.charCodeAt(start - 1);
    if (high >= 0xd800 && high <= 0xdbff) {
      return start - 1;
    }
  }
  return start;
}

function addFragmentWithinC1Cap(frag: string, out: Set<string>): void {
  const totalBytes = utf8ByteLength(frag);
  if (totalBytes < MIN_SECRET_FRAGMENT_BYTES) return;
  if (totalBytes <= MAX_C1_KNOWN_SECRET_BYTES) {
    out.add(frag);
    return;
  }
  let pos = 0;
  while (pos < frag.length) {
    let end = pos;
    let bytes = 0;
    while (end < frag.length) {
      const cp = frag.codePointAt(end) ?? 0;
      const cpBytes = utf8CodePointLength(cp);
      if (bytes + cpBytes > MAX_C1_KNOWN_SECRET_BYTES) break;
      bytes += cpBytes;
      end += cp > 0xffff ? 2 : 1;
    }
    if (end === pos) break;
    if (bytes < MIN_SECRET_FRAGMENT_BYTES) {
      let back = pos;
      let combined = bytes;
      while (back > 0 && combined < MIN_SECRET_FRAGMENT_BYTES) {
        const prev = prevCodePointStart(frag, back);
        const cp = frag.codePointAt(prev) ?? 0;
        combined += utf8CodePointLength(cp);
        back = prev;
      }
      out.add(frag.slice(back, end));
    } else {
      out.add(frag.slice(pos, end));
    }
    pos = end;
  }
}

/**
 * Expands `known` with:
 * 1. LF-normalized (`\r\n?` -> `\n`) aliases for any secret containing `\r` (R6-01), and
 * 2. JSON-string-escaped aliases (`JSON.stringify(secret).slice(1, -1)` plus `\u0026`/`\u003c`/`\u003e`
 *    HTML-safe JSON unicode forms) for any secret with `>= 8` UTF-8 bytes (R29-02 / A2 C2),
 * so post-serialization bounded replay windows and post-rotation re-redaction always catch
 * secrets containing `"`, `\`, control chars, or `&`/`<`/`>` even in JSON-escaped form.
 */
export function expandKnownSecretsForLineEndings(known: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const addUnique = (candidate: string): void => {
    if (candidate.length > 0 && !seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  };
  const addJsonEscapedVariants = (base: string): void => {
    if (utf8ByteLength(base) < MIN_SECRET_FRAGMENT_BYTES) return;
    const jsonEscaped = JSON.stringify(base).slice(1, -1);
    if (jsonEscaped !== base) {
      addUnique(jsonEscaped);
    }
    if (base.includes("&") || base.includes("<") || base.includes(">")) {
      const jsonHtmlSafe = jsonEscaped
        .replace(/&/g, "\\u0026")
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e");
      if (jsonHtmlSafe !== jsonEscaped && jsonHtmlSafe !== base) {
        addUnique(jsonHtmlSafe);
      }
    }
  };
  for (const s of known) {
    if (typeof s !== "string" || s.length === 0) continue;
    addUnique(s);
    addJsonEscapedVariants(s);
    if (s.includes("\r")) {
      const normalized = s.replace(/\r\n?/g, "\n");
      if (utf8ByteLength(normalized) >= MIN_SECRET_FRAGMENT_BYTES) {
        addUnique(normalized);
        addJsonEscapedVariants(normalized);
      }
    }
  }
  return out;
}

/**
 * Builds the complete, deduplicated set of forward-minimal and backward-minimal `>= 8`-byte
 * code-point substrings across all active secrets (LF-normalized).
 *
 * Any code point in `text` that lies inside ANY `>= 8`-byte contiguous substring of ANY secret
 * in `known` is guaranteed to lie inside at least one seed in this set.
 */
export function buildMinimalSecretSeeds(known: readonly string[]): string[] {
  const expanded = expandKnownSecretsForLineEndings(known);
  if (expanded.length === 0) return [];
  const normalizedSecrets: string[] = [];
  const seenNorm = new Set<string>();
  for (const s of expanded) {
    const norm = s.includes("\r") ? s.replace(/\r\n?/g, "\n") : s;
    if (!seenNorm.has(norm) && utf8ByteLength(norm) >= MIN_SECRET_FRAGMENT_BYTES) {
      seenNorm.add(norm);
      normalizedSecrets.push(norm);
    }
  }
  if (normalizedSecrets.length === 0) return [];

  const seeds = new Set<string>();
  for (const secret of normalizedSecrets) {
    let isAscii = true;
    for (let k = 0; k < secret.length; k += 1) {
      if (secret.charCodeAt(k) > 0x7f) {
        isAscii = false;
        break;
      }
    }
    if (isAscii) {
      for (let i = 0; i + MIN_SECRET_FRAGMENT_BYTES <= secret.length; i += 1) {
        seeds.add(secret.slice(i, i + MIN_SECRET_FRAGMENT_BYTES));
      }
      continue;
    }
    // Forward-minimal >= 8-byte seeds starting at each code point.
    for (let i = 0; i < secret.length; ) {
      let j = i;
      let bytes = 0;
      while (j < secret.length && bytes < MIN_SECRET_FRAGMENT_BYTES) {
        const cp = secret.codePointAt(j) ?? 0;
        bytes += utf8CodePointLength(cp);
        j += cp > 0xffff ? 2 : 1;
      }
      if (bytes < MIN_SECRET_FRAGMENT_BYTES) break;
      seeds.add(secret.slice(i, j));
      i = nextCodePointEnd(secret, i);
    }
    // Backward-minimal >= 8-byte seeds ending at each code point end (covers multi-byte boundary tails).
    for (let end = secret.length; end > 0; ) {
      let start = end;
      let bytes = 0;
      while (start > 0 && bytes < MIN_SECRET_FRAGMENT_BYTES) {
        const prev = prevCodePointStart(secret, start);
        const cp = secret.codePointAt(prev) ?? 0;
        bytes += utf8CodePointLength(cp);
        start = prev;
      }
      if (bytes < MIN_SECRET_FRAGMENT_BYTES) break;
      seeds.add(secret.slice(start, end));
      end = prevCodePointStart(secret, end);
    }
  }
  return [...seeds];
}

function collectKnownSeedIntervals(
  normalizedText: string,
  seeds: readonly string[],
  out: SensitiveInterval[],
): void {
  if (seeds.length === 0 || normalizedText.length === 0) return;
  for (const seed of seeds) {
    let pos = normalizedText.indexOf(seed, 0);
    while (pos !== -1) {
      const runStart = pos;
      let runEnd = pos + seed.length;
      let next = normalizedText.indexOf(seed, pos + 1);
      while (next !== -1 && next <= runEnd) {
        if (next + seed.length > runEnd) runEnd = next + seed.length;
        next = normalizedText.indexOf(seed, next + 1);
      }
      out.push({
        start: runStart,
        end: runEnd,
        priority: 2,
        marker: "[REDACTED:known_secret]",
      });
      pos = next;
    }
  }
}

export function mergeSensitiveIntervals(intervals: SensitiveInterval[]): SensitiveInterval[] {
  if (intervals.length <= 1) return intervals;
  intervals.sort((a, b) => a.start - b.start || b.end - a.end || b.priority - a.priority);
  const merged: SensitiveInterval[] = [];
  let curr = { ...intervals[0]! };
  for (let i = 1; i < intervals.length; i += 1) {
    const next = intervals[i]!;
    if (next.start < curr.end) {
      if (next.end > curr.end) curr.end = next.end;
      if (next.priority > curr.priority) {
        curr.priority = next.priority;
        curr.marker = next.marker;
      }
    } else {
      merged.push(curr);
      curr = { ...next };
    }
  }
  merged.push(curr);
  return merged;
}

const MAX_BODY_HTML_UNESCAPE_PASSES = 4;
const MAX_GUARD_HTML_UNESCAPE_PASSES = 6;
const HTML_ENTITY_CARRY_CHARS = 512;
const HTML_ENTITY_DEPTH_EXCEEDED_MARKER = "[REDACTED:html_entity_depth_exceeded]";

function decodeHtmlEntityMatch(
  namedOrNum: string,
  decGroup: string | undefined,
  hexGroup: string | undefined,
): string | null {
  if (decGroup !== undefined) {
    const cp = Number.parseInt(decGroup, 10);
    if (cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
      return String.fromCodePoint(cp);
    }
    return null;
  }
  if (hexGroup !== undefined) {
    const cp = Number.parseInt(hexGroup, 16);
    if (cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
      return String.fromCodePoint(cp);
    }
    return null;
  }
  switch (namedOrNum.toLowerCase()) {
    case "amp":
      return "&";
    case "lt":
      return "<";
    case "gt":
      return ">";
    case "quot":
      return '"';
    case "apos":
      return "'";
    default:
      return null;
  }
}

function unescapeHtmlEntitiesOnce(text: string): string {
  if (!text.includes("&")) return text;
  const re = /&(amp|lt|gt|quot|apos|#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6}));/gi;
  return text.replace(
    re,
    (match, entity: string, decGroup: string | undefined, hexGroup: string | undefined) =>
      decodeHtmlEntityMatch(entity, decGroup, hexGroup) ?? match,
  );
}

interface HtmlDecodedPass {
  readonly text: string;
  readonly starts: Int32Array;
  readonly ends: Int32Array;
}

function normalizeCrInMappedPass(pass: HtmlDecodedPass): HtmlDecodedPass {
  if (!pass.text.includes("\r")) return pass;
  const src = pass.text;
  const parts: string[] = [];
  const nextStarts = new Int32Array(src.length);
  const nextEnds = new Int32Array(src.length);
  let outIdx = 0;
  let litStart = 0;
  for (let i = 0; i < src.length; i += 1) {
    if (src.charCodeAt(i) !== 13) continue;
    if (i > litStart) {
      parts.push(src.slice(litStart, i));
      for (let k = litStart; k < i; k += 1) {
        nextStarts[outIdx] = pass.starts[k]!;
        nextEnds[outIdx] = pass.ends[k]!;
        outIdx += 1;
      }
    }
    parts.push("\n");
    if (i + 1 < src.length && src.charCodeAt(i + 1) === 10) {
      nextStarts[outIdx] = pass.starts[i]!;
      nextEnds[outIdx] = pass.ends[i + 1]!;
      outIdx += 1;
      i += 1;
    } else {
      nextStarts[outIdx] = pass.starts[i]!;
      nextEnds[outIdx] = pass.ends[i]!;
      outIdx += 1;
    }
    litStart = i + 1;
  }
  if (litStart < src.length) {
    parts.push(src.slice(litStart));
    for (let k = litStart; k < src.length; k += 1) {
      nextStarts[outIdx] = pass.starts[k]!;
      nextEnds[outIdx] = pass.ends[k]!;
      outIdx += 1;
    }
  }
  return {
    text: parts.length === 1 ? parts[0]! : parts.join(""),
    starts: nextStarts,
    ends: nextEnds,
  };
}

/**
 * Decodes one layer of HTML named/decimal/hex entities while preserving exact `[start, end)`
 * character offsets back into the original raw source string (R28-01 / A1 C1).
 * Returns `null` when no decodable HTML entity occurs in `curText`.
 */
function unescapeHtmlStepWithMap(
  curText: string,
  prevStarts: Int32Array | null,
  prevEnds: Int32Array | null,
): HtmlDecodedPass | null {
  if (!curText.includes("&")) return null;
  const re = /&(amp|lt|gt|quot|apos|#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6}));/gi;
  let match: RegExpExecArray | null = re.exec(curText);
  if (match === null) return null;

  let parts: string[] | null = null;
  let nextStarts: Int32Array | null = null;
  let nextEnds: Int32Array | null = null;
  let outIdx = 0;
  let lastIndex = 0;

  while (match !== null) {
    const decoded = decodeHtmlEntityMatch(match[1]!, match[2], match[3]);
    if (decoded !== null) {
      if (parts === null || nextStarts === null || nextEnds === null) {
        parts = [];
        nextStarts = new Int32Array(curText.length);
        nextEnds = new Int32Array(curText.length);
      }
      const matchStart = match.index;
      const matchEnd = matchStart + match[0].length;
      if (matchStart > lastIndex) {
        parts.push(curText.slice(lastIndex, matchStart));
        for (let i = lastIndex; i < matchStart; i += 1) {
          nextStarts[outIdx] = prevStarts !== null ? prevStarts[i]! : i;
          nextEnds[outIdx] = prevEnds !== null ? prevEnds[i]! : i + 1;
          outIdx += 1;
        }
      }
      parts.push(decoded);
      const rawStart = prevStarts !== null ? prevStarts[matchStart]! : matchStart;
      const rawEnd = prevEnds !== null ? prevEnds[matchEnd - 1]! : matchEnd;
      for (let k = 0; k < decoded.length; k += 1) {
        nextStarts[outIdx] = rawStart;
        nextEnds[outIdx] = rawEnd;
        outIdx += 1;
      }
      lastIndex = matchEnd;
    }
    match = re.exec(curText);
  }

  if (parts === null || nextStarts === null || nextEnds === null) {
    return null;
  }
  if (lastIndex < curText.length) {
    parts.push(curText.slice(lastIndex));
    for (let i = lastIndex; i < curText.length; i += 1) {
      nextStarts[outIdx] = prevStarts !== null ? prevStarts[i]! : i;
      nextEnds[outIdx] = prevEnds !== null ? prevEnds[i]! : i + 1;
      outIdx += 1;
    }
  }
  const pass: HtmlDecodedPass = {
    text: parts.length === 1 ? parts[0]! : parts.join(""),
    starts: nextStarts,
    ends: nextEnds,
  };
  return pass.text.includes("\r") ? normalizeCrInMappedPass(pass) : pass;
}

function projectMappedIntervals(
  decodedIntervals: readonly SensitiveInterval[],
  pass: HtmlDecodedPass,
  winStart: number,
  sliceStart: number,
  out: SensitiveInterval[],
): void {
  const passLen = pass.text.length;
  for (let i = 0; i < decodedIntervals.length; i += 1) {
    const iv = decodedIntervals[i]!;
    if (iv.start < 0 || iv.end <= iv.start || iv.end > passLen) continue;
    const rawStart = pass.starts[iv.start]!;
    const rawEnd = pass.ends[iv.end - 1]!;
    if (rawEnd <= rawStart) continue;
    if (sliceStart === winStart || winStart + rawEnd > sliceStart) {
      out.push({
        start: winStart + rawStart,
        end: winStart + rawEnd,
        priority: iv.priority,
        marker: iv.marker,
      });
    }
  }
}

function isHtmlTokenDelimiter(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c <= 0x20 || c === 0x3c || c === 0x3e; // whitespace, '<', '>'
}

/**
 * R29-02 (A1 C2): When HTML entity decoding hits its bounded pass cap and still contains
 * residual decodable entity syntax (e.g. 5+/7-layer `&amp;amp;...`), fail closed by redacting
 * each residual entity span along with its enclosing non-whitespace, non-tag token so adjacent
 * `< 8`-byte secret fragments cannot leak around the neutralized entity.
 */
function collectResidualHtmlEntityIntervals(
  rawText: string,
  lastPass: HtmlDecodedPass,
  winStart: number,
  sliceStart: number,
  out: SensitiveInterval[],
): void {
  const decodedText = lastPass.text;
  if (!decodedText.includes("&")) return;
  const re = /&(amp|lt|gt|quot|apos|#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6}));/gi;
  let searchFrom = 0;
  while (searchFrom < decodedText.length) {
    re.lastIndex = searchFrom;
    const match: RegExpExecArray | null = re.exec(decodedText);
    if (match === null) break;
    searchFrom = match.index + 1;
    if (decodeHtmlEntityMatch(match[1]!, match[2], match[3]) !== null) {
      const mStart = match.index;
      const mEnd = mStart + match[0].length;
      if (mStart >= 0 && mEnd > mStart && mEnd <= decodedText.length) {
        let rawStart = lastPass.starts[mStart]!;
        let rawEnd = lastPass.ends[mEnd - 1]!;
        if (rawEnd > rawStart) {
          while (rawStart > 0 && !isHtmlTokenDelimiter(rawText[rawStart - 1] ?? "")) {
            rawStart -= 1;
          }
          while (rawEnd < rawText.length && !isHtmlTokenDelimiter(rawText[rawEnd] ?? "")) {
            rawEnd += 1;
          }
          if (sliceStart === winStart || winStart + rawEnd > sliceStart) {
            out.push({
              start: winStart + rawStart,
              end: winStart + rawEnd,
              priority: 2,
              marker: HTML_ENTITY_DEPTH_EXCEEDED_MARKER,
            });
          }
        }
      }
    }
  }
}

function collectHtmlDecodedIntervalsSync(
  rawText: string,
  seeds: readonly string[],
  out: SensitiveInterval[],
  winStart = 0,
  sliceStart = 0,
): void {
  if (!rawText.includes("&")) return;
  let curText = rawText;
  let curStarts: Int32Array | null = null;
  let curEnds: Int32Array | null = null;
  let lastPass: HtmlDecodedPass | null = null;
  let reachedCap = true;
  for (let passNum = 0; passNum < MAX_BODY_HTML_UNESCAPE_PASSES; passNum += 1) {
    const next = unescapeHtmlStepWithMap(curText, curStarts, curEnds);
    if (next === null) {
      reachedCap = false;
      break;
    }
    const decodedIvs: SensitiveInterval[] = collectPemIntervals(next.text);
    const builtIns = collectBuiltInIntervals(next.text);
    for (let i = 0; i < builtIns.length; i += 1) decodedIvs.push(builtIns[i]!);
    if (seeds.length > 0 && next.text.length > 0) {
      collectKnownSeedIntervals(next.text, seeds, decodedIvs);
    }
    if (decodedIvs.length > 0) {
      projectMappedIntervals(decodedIvs, next, winStart, sliceStart, out);
    }
    curText = next.text;
    curStarts = next.starts;
    curEnds = next.ends;
    lastPass = next;
    if (!curText.includes("&")) {
      reachedCap = false;
      break;
    }
  }
  if (reachedCap && lastPass !== null && curText.includes("&")) {
    collectResidualHtmlEntityIntervals(rawText, lastPass, winStart, sliceStart, out);
  }
}

function unescapeJsonQuotesOnce(text: string): string {
  return text.replace(/\\(["\\/])|\\u([0-9a-fA-F]{4})/g, (match, simple: string | undefined, hex: string | undefined) => {
    if (simple !== undefined) return simple;
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      if (!(code >= 0xd800 && code <= 0xdfff)) {
        return String.fromCharCode(code);
      }
    }
    return match;
  });
}

function containsSensitiveMaterialRaw(norm: string, seeds: readonly string[]): boolean {
  if (collectPemIntervals(norm).length > 0) return true;
  if (collectBuiltInIntervals(norm).length > 0) return true;
  if (seeds.length > 0 && utf8ByteLength(norm) >= MIN_SECRET_FRAGMENT_BYTES) {
    for (const seed of seeds) {
      if (norm.includes(seed)) return true;
    }
  }
  return false;
}

function containsSensitiveMaterialAfterHtmlUnescape(
  startText: string,
  seeds: readonly string[],
): boolean {
  if (!startText.includes("&")) return false;
  let cur = startText;
  let reachedCap = true;
  for (let pass = 0; pass < MAX_GUARD_HTML_UNESCAPE_PASSES; pass += 1) {
    const next = unescapeHtmlEntitiesOnce(cur);
    if (next === cur) {
      reachedCap = false;
      break;
    }
    const nextNorm = next.includes("\r") ? next.replace(/\r\n?/g, "\n") : next;
    if (containsSensitiveMaterialRaw(nextNorm, seeds)) return true;
    if (nextNorm.includes("\\")) {
      const jsonNext = unescapeJsonQuotesOnce(nextNorm);
      if (jsonNext !== nextNorm && containsSensitiveMaterialRaw(jsonNext, seeds)) return true;
    }
    cur = nextNorm;
    if (!cur.includes("&")) {
      reachedCap = false;
      break;
    }
  }
  // R29-02 (A1 C2): Fail closed when bounded HTML decode hits MAX_GUARD_HTML_UNESCAPE_PASSES
  // and one probe decode pass still alters the string (residual multi-encoded entities such as
  // 7+ layer `&amp;amp;...`).
  if (reachedCap && cur.includes("&") && unescapeHtmlEntitiesOnce(cur) !== cur) {
    return true;
  }
  return false;
}

/**
 * Returns `true` when `text` (after LF normalization, plus bounded fixed-point HTML entity
 * decoding and JSON escape unescaping for R27-01 / R28-01 / A1 C1) matches any PEM block,
 * built-in secret pattern, or `>= 8`-byte UTF-8 fragment of any active known secret (R13-01).
 */
export function containsSensitiveMaterial(
  text: string,
  known: readonly string[],
  precomputedSeeds?: readonly string[],
): boolean {
  if (text.length === 0) return false;
  const norm = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  const seeds = precomputedSeeds ?? buildMinimalSecretSeeds(known);
  if (containsSensitiveMaterialRaw(norm, seeds)) return true;
  if (containsSensitiveMaterialAfterHtmlUnescape(norm, seeds)) return true;
  if (norm.includes("\\")) {
    const jsonDecoded = unescapeJsonQuotesOnce(norm);
    if (jsonDecoded !== norm) {
      const jsonNorm = jsonDecoded.includes("\r") ? jsonDecoded.replace(/\r\n?/g, "\n") : jsonDecoded;
      if (containsSensitiveMaterialRaw(jsonNorm, seeds)) return true;
      if (containsSensitiveMaterialAfterHtmlUnescape(jsonNorm, seeds)) return true;
    }
  }
  return false;
}

/**
 * Recursively checks whether any string value or object key inside an arbitrary JSON-like
 * structure contains PEM blocks, built-in secrets, or `>= 8`-byte active secret fragments (R14-01).
 */
export function valueContainsSensitiveMaterial(
  value: unknown,
  known: readonly string[],
  precomputedSeeds?: readonly string[],
  seen: Set<unknown> = new Set(),
): boolean {
  const seeds = precomputedSeeds ?? buildMinimalSecretSeeds(known);
  if (typeof value === "string") {
    return containsSensitiveMaterial(value, known, seeds);
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return false;
    seen.add(value);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (valueContainsSensitiveMaterial(item, known, seeds, seen)) return true;
    }
    return false;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (containsSensitiveMaterial(k, known, seeds)) return true;
      if (valueContainsSensitiveMaterial(v, known, seeds, seen)) return true;
    }
  }
  return false;
}

/**
 * Collects ALL sensitive intervals (PEM private keys, built-in patterns, active secrets and
 * all `>= 8`-byte substrings) on the **original unmutated LF-normalized text**, merges any
 * overlapping intervals (`next.start < curr.end`), and replaces each merged union in one pass
 * (R9-01 / A1 #1 / A2 #1).
 */
export function scrubSensitiveIntervals(
  normalizedText: string,
  known: readonly string[],
  opts?: { preserveLineCount?: boolean; precomputedSeeds?: readonly string[] },
): string {
  if (normalizedText.length === 0) return normalizedText;
  const intervals: SensitiveInterval[] = collectPemIntervals(normalizedText);
  const builtIns = collectBuiltInIntervals(normalizedText);
  for (const iv of builtIns) intervals.push(iv);
  const seeds = opts?.precomputedSeeds ?? buildMinimalSecretSeeds(known);
  if (seeds.length > 0 && utf8ByteLength(normalizedText) >= MIN_SECRET_FRAGMENT_BYTES) {
    collectKnownSeedIntervals(normalizedText, seeds, intervals);
  }
  if (normalizedText.includes("&")) {
    collectHtmlDecodedIntervalsSync(normalizedText, seeds, intervals, 0, 0);
  }
  if (intervals.length === 0) return normalizedText;

  const merged = mergeSensitiveIntervals(intervals);
  const preserveLines = opts?.preserveLineCount === true;
  const out: string[] = [];
  let cursor = 0;
  for (const iv of merged) {
    out.push(normalizedText.slice(cursor, iv.start));
    if (preserveLines) {
      let nlCount = 0;
      for (let p = iv.start; p < iv.end; p += 1) {
        if (normalizedText.charCodeAt(p) === 10) nlCount += 1;
      }
      if (nlCount === 0) {
        out.push(iv.marker);
      } else {
        out.push(Array.from({ length: nlCount + 1 }, () => iv.marker).join("\n"));
      }
    } else {
      out.push(iv.marker);
    }
    cursor = iv.end;
  }
  out.push(normalizedText.slice(cursor));
  return out.join("");
}

/**
 * Scans LF-normalized `text` for any contiguous >= 8-byte substring shared with any active secret
 * in `known` (C5-LLM-03 / C5-LLM-03c / R8-03 A1-3 & A2-Imp2) and appends all maximal matched
 * fragments (sorted longest-first, chunked within C1's 8..1024-byte known-secret window).
 */
export function expandSecretsWithFragmentsForString(
  text: string,
  known: readonly string[],
): string[] {
  const expanded = expandKnownSecretsForLineEndings(known);
  if (expanded.length === 0 || text.length === 0 || utf8ByteLength(text) < MIN_SECRET_FRAGMENT_BYTES) {
    return expanded;
  }

  const normalizedSecrets: string[] = [];
  const seenNorm = new Set<string>();
  for (const s of expanded) {
    const norm = s.includes("\r") ? s.replace(/\r\n?/g, "\n") : s;
    if (!seenNorm.has(norm) && utf8ByteLength(norm) >= MIN_SECRET_FRAGMENT_BYTES) {
      seenNorm.add(norm);
      normalizedSecrets.push(norm);
    }
  }
  if (normalizedSecrets.length === 0) return expanded;

  const fragments = new Set<string>();

  for (const secret of normalizedSecrets) {
    const seenSeedsForSecret = new Set<string>();
    for (let i = 0; i < secret.length; ) {
      let j = i;
      let seedBytes = 0;
      while (j < secret.length && seedBytes < MIN_SECRET_FRAGMENT_BYTES) {
        const cp = secret.codePointAt(j) ?? 0;
        seedBytes += utf8CodePointLength(cp);
        j += cp > 0xffff ? 2 : 1;
      }
      if (seedBytes < MIN_SECRET_FRAGMENT_BYTES) break;

      const seed = secret.slice(i, j);
      if (!seenSeedsForSecret.has(seed)) {
        seenSeedsForSecret.add(seed);
        let pos = text.indexOf(seed, 0);
        while (pos !== -1) {
          let sLeft = i;
          let tLeft = pos;
          while (sLeft > 0 && tLeft > 0) {
            const sPrev = prevCodePointStart(secret, sLeft);
            const tPrev = prevCodePointStart(text, tLeft);
            if (secret.codePointAt(sPrev) !== text.codePointAt(tPrev)) break;
            sLeft = sPrev;
            tLeft = tPrev;
          }
          let sRight = j;
          let tRight = pos + seed.length;
          while (sRight < secret.length && tRight < text.length) {
            if (secret.codePointAt(sRight) !== text.codePointAt(tRight)) break;
            sRight = nextCodePointEnd(secret, sRight);
            tRight = nextCodePointEnd(text, tRight);
          }
          addFragmentWithinC1Cap(secret.slice(sLeft, sRight), fragments);
          pos = text.indexOf(seed, pos + 1);
        }
      }
      i = nextCodePointEnd(secret, i);
    }
  }

  if (fragments.size === 0) return expanded;

  const existing = new Set<string>(expanded);
  const extra: string[] = [];
  for (const f of fragments) {
    if (!existing.has(f)) {
      existing.add(f);
      extra.push(f);
    }
  }
  if (extra.length === 0) return expanded;
  extra.sort((a, b) => utf8ByteLength(b) - utf8ByteLength(a));
  return [...expanded, ...extra];
}

const ELLIPSIS = "\u2026";

function c1TruncationMarker(removed: number): string {
  return `${ELLIPSIS}[truncated ${removed} bytes]`;
}

function truncateAlreadyRedacted(source: string, maxBytes: number): { text: string; truncated: boolean } {
  const total = utf8ByteLength(source);
  if (total <= maxBytes) return { text: source, truncated: false };
  if (utf8ByteLength(c1TruncationMarker(total)) > maxBytes) return { text: "", truncated: true };
  let bytes = 0;
  let last = 0;
  for (let i = 0; i < source.length; ) {
    const cp = source.codePointAt(i) ?? 0;
    const width = cp > 0xffff ? 2 : 1;
    const next = bytes + utf8CodePointLength(cp);
    const removed = total - next;
    if (next + utf8ByteLength(c1TruncationMarker(removed)) > maxBytes) break;
    bytes = next;
    i += width;
    last = i;
  }
  const kept = source.slice(0, last);
  const removed = total - utf8ByteLength(kept);
  return { text: kept + c1TruncationMarker(removed), truncated: true };
}

/**
 * Enforces the `<= 16 KiB` (`16,384` UTF-8 bytes) replay tool-result cap (C5-RT-02 / D-11)
 * on an already-redacted string without splitting UTF-8 code points.
 */
export function capReplayToolResultText(
  text: string,
  maxBytes = MAX_REPLAY_TOOL_RESULT_BYTES,
): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const truncated = truncateAlreadyRedacted(text, maxBytes).text;
  return utf8ByteLength(truncated) <= maxBytes ? truncated : sliceUtf8Prefix(truncated, maxBytes);
}

/**
 * Overlap-safe, interval-merging redaction wrapper over C1 `redact` (R9-01 / A1 #1 / A2 #1):
 * 1. Normalizes CRLF/CR -> LF
 * 2. Collects & merges ALL overlapping sensitive intervals (PEM, built-in patterns, active secrets
 *    and >= 8-byte fragments) on the original unmutated text in a single pass
 * 3. Runs C1 `redact` as defense-in-depth whenever any C1 built-in prefix remains
 */
export function redactSafe(
  text: string,
  known: readonly string[],
  precomputedSeeds?: readonly string[],
): { text: string } {
  const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  const scrubbed = scrubSensitiveIntervals(
    normalized,
    known,
    precomputedSeeds !== undefined ? { precomputedSeeds } : undefined,
  );
  return hasC1BuiltInPrefix(scrubbed) ? redact(scrubbed, []) : { text: scrubbed };
}

/** Overlap-safe, interval-merging wrapper over C1 `redactThenTruncate`. */
export function redactThenTruncateSafe(
  text: string,
  known: readonly string[],
  maxBytes: number,
  precomputedSeeds?: readonly string[],
): { text: string } {
  const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  const scrubbed = scrubSensitiveIntervals(
    normalized,
    known,
    precomputedSeeds !== undefined ? { precomputedSeeds } : undefined,
  );
  if (hasC1BuiltInPrefix(scrubbed)) {
    return redactThenTruncate(scrubbed, [], maxBytes);
  }
  return { text: truncateAlreadyRedacted(scrubbed, maxBytes).text };
}

/**
 * Recursively redacts every string value and object key BEFORE JSON serialization (R3-04 / C1-RED-05),
 * preventing known secrets containing quotes (`"`) or backslashes (`\`) from escaping post-stringify redaction.
 */
export function redactJsonValue(
  value: unknown,
  known: readonly string[],
  precomputedSeeds?: readonly string[],
): unknown {
  const expandedKnown = expandKnownSecretsForLineEndings(known);
  const seeds = precomputedSeeds ?? buildMinimalSecretSeeds(expandedKnown);
  const walk = (node: unknown, seen: WeakSet<object>): unknown => {
    if (typeof node === "string") {
      return redactSafe(node, expandedKnown, seeds).text;
    }
    if (Array.isArray(node)) {
      if (seen.has(node)) return "[Circular]";
      seen.add(node);
      const out = node.map((item) => walk(item, seen));
      seen.delete(node);
      return out;
    }
    if (isPlainObject(node)) {
      if (seen.has(node)) return "[Circular]";
      seen.add(node);
      const out: Record<string, unknown> = {};
      for (const [rawKey, rawVal] of Object.entries(node)) {
        const safeKey = redactSafe(rawKey, expandedKnown, seeds).text;
        let finalKey = safeKey;
        if (Object.prototype.hasOwnProperty.call(out, finalKey)) {
          let suffix = 2;
          while (Object.prototype.hasOwnProperty.call(out, `${safeKey}#${suffix}`)) {
            suffix += 1;
          }
          finalKey = `${safeKey}#${suffix}`;
        }
        out[finalKey] = walk(rawVal, seen);
      }
      seen.delete(node);
      return out;
    }
    return node;
  };
  return walk(value, new WeakSet<object>());
}

/**
 * Decodes serialized event JSON (if valid), strips chain hashes (`prev_hash`, `hash`),
 * recursively redacts all strings and object keys with `known`, and re-serializes so
 * secrets containing quotes (`"`) or backslashes (`\`) cannot bypass redaction in JSON form.
 */
export function redactEventTextPreSerialize(
  rawText: string,
  known: readonly string[],
  precomputedSeeds?: readonly string[],
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return rawText;
  }
  return redactParsedEventPreSerialize(parsed, known, precomputedSeeds);
}

/**
 * R53-03 (A1 #2): redact an ALREADY-parsed event body so callers that verified ownership on
 * the same parse do not parse the event JSON a second time.
 */
export function redactParsedEventPreSerialize(
  parsed: unknown,
  known: readonly string[],
  precomputedSeeds?: readonly string[],
): string {
  if (isPlainObject(parsed)) {
    const stripped: Record<string, unknown> = { ...parsed };
    delete stripped["prev_hash"];
    delete stripped["hash"];
    return JSON.stringify(redactJsonValue(stripped, known, precomputedSeeds), null, 2);
  }
  return JSON.stringify(redactJsonValue(parsed, known, precomputedSeeds), null, 2);
}

/**
 * Cooperatively yielding, cancel-checked recursive JSON value redactor (R29-02 / A2 C2).
 * Redacts every decoded string value and object key BEFORE JSON serialization so secrets
 * containing quotes (`"`), backslashes (`\`), or multi-layer HTML entities cannot escape
 * post-serialization scanning, even on large (`> 24 KiB`) C1 event envelopes.
 */
export async function redactJsonValueAsync(
  value: unknown,
  known: readonly string[],
  opts: AsyncSanitizeOptions,
  precomputed?: PrecomputedSecretIndex,
): Promise<unknown> {
  const checkCancel = makeCancelChecker(opts);
  const yieldTick = opts.yieldTick ?? defaultYieldTick;
  checkCancel();
  const index = precomputed ?? precomputeSecretIndex(known);
  const { expandedKnown, precomputedSeeds } = index;
  let visitedNodes = 0;

  const redactStr = async (str: string): Promise<string> => {
    if (str.length === 0) return "";
    if (str.length <= STREAM_SLICE_CHARS && precomputedSeeds.length <= 128) {
      return redactSafe(str, expandedKnown, precomputedSeeds).text;
    }
    return redactFullChunkedAsync(str, expandedKnown, opts, index);
  };

  const walk = async (node: unknown, seen: WeakSet<object>): Promise<unknown> => {
    visitedNodes += 1;
    if (visitedNodes >= ASYNC_NODE_YIELD_INTERVAL) {
      visitedNodes = 0;
      await yieldTick();
      checkCancel();
    }
    if (typeof node === "string") {
      return redactStr(node);
    }
    if (Array.isArray(node)) {
      if (seen.has(node)) return "[Circular]";
      seen.add(node);
      const out: unknown[] = new Array(node.length);
      for (let i = 0; i < node.length; i += 1) {
        out[i] = await walk(node[i], seen);
      }
      seen.delete(node);
      return out;
    }
    if (isPlainObject(node)) {
      if (seen.has(node)) return "[Circular]";
      seen.add(node);
      const out: Record<string, unknown> = {};
      for (const [rawKey, rawVal] of Object.entries(node)) {
        const safeKey = await redactStr(rawKey);
        let finalKey = safeKey;
        if (Object.prototype.hasOwnProperty.call(out, finalKey)) {
          let suffix = 2;
          while (Object.prototype.hasOwnProperty.call(out, `${safeKey}#${suffix}`)) {
            suffix += 1;
          }
          finalKey = `${safeKey}#${suffix}`;
        }
        out[finalKey] = await walk(rawVal, seen);
      }
      seen.delete(node);
      return out;
    }
    return node;
  };

  return walk(value, new WeakSet<object>());
}

/**
 * R29-02 (A2 C2): Strict structural JSON event sanitizer for `read_evidence` on `event:` pointers.
 * Parses JSON, strips `prev_hash` and `hash`, recursively redacts all decoded string fields and
 * object keys cooperatively, and re-serializes. Returns `{ ok: false }` if the input is not valid
 * JSON so callers fail closed with a fixed safe error code instead of falling back to raw text.
 */
export async function redactEventTextPreSerializeStrictAsync(
  rawText: string,
  known: readonly string[],
  opts: AsyncSanitizeOptions,
  precomputed?: PrecomputedSecretIndex,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const checkCancel = makeCancelChecker(opts);
  checkCancel();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false };
  }
  return redactParsedEventPreSerializeStrictAsync(parsed, known, opts, precomputed);
}

/**
 * R53-03 (A1 #2): strict structural sanitizer for an ALREADY-parsed event body. The caller
 * owns the single JSON.parse (bounded by the 2 MiB pre-scan) and the ownership decision;
 * this pass only strips chain hashes, redacts cooperatively, and re-serializes.
 */
export async function redactParsedEventPreSerializeStrictAsync(
  parsed: unknown,
  known: readonly string[],
  opts: AsyncSanitizeOptions,
  precomputed?: PrecomputedSecretIndex,
): Promise<{ ok: true; text: string }> {
  const checkCancel = makeCancelChecker(opts);
  checkCancel();
  const target: unknown = isPlainObject(parsed)
    ? (() => {
        const stripped: Record<string, unknown> = { ...parsed };
        delete stripped["prev_hash"];
        delete stripped["hash"];
        return stripped;
      })()
    : parsed;
  const redacted = await redactJsonValueAsync(target, known, opts, precomputed);
  checkCancel();
  return { ok: true, text: JSON.stringify(redacted, null, 2) };
}

export const STREAM_SLICE_CHARS = 16_384;
const MAX_PEM_HEADER_CHARS = PEM_BEGIN_LEADER.length + 40 + PEM_PRIV_SUFFIX.length + 1;
const MAX_PEM_END_LINE_CHARS = PEM_END_LEADER.length + 40 + PEM_PRIV_SUFFIX.length;
const STREAM_CARRY_CHARS = Math.max(80, MAX_PEM_END_LINE_CHARS + 2);
const C1_PREFIX_LOOKBACK_CHARS = 48;
const ASYNC_SEED_YIELD_OPS = 4096;
const ASYNC_NODE_YIELD_INTERVAL = 1024;

export interface AsyncSanitizeOptions {
  signal: AbortSignal;
  clock?: { now(): number } | undefined;
  deadlineAt?: number | undefined;
  yieldTick?: (() => Promise<void>) | undefined;
}

export class SanitizationClockError extends Error {
  constructor(message = "clock_error") {
    super(message);
    this.name = "SanitizationClockError";
  }
}

function hasC1BuiltInPrefix(text: string): boolean {
  return (
    text.includes("-----BEGIN ") ||
    text.includes("sk-") ||
    text.includes("github_pat_") ||
    text.includes("ghp_") ||
    text.includes("gho_") ||
    text.includes("ghu_") ||
    text.includes("ghs_") ||
    text.includes("ghr_") ||
    text.includes("AKIA") ||
    text.includes("ASIA") ||
    text.includes("Bearer ") ||
    text.includes("://")
  );
}

function defaultYieldTick(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function makeCancelChecker(opts: AsyncSanitizeOptions): () => void {
  return (): void => {
    if (opts.signal.aborted) {
      throw new ReasoningAbortError();
    }
    if (opts.clock !== undefined && opts.deadlineAt !== undefined) {
      let now: number;
      try {
        now = opts.clock.now();
      } catch {
        throw new SanitizationClockError();
      }
      if (typeof now !== "number" || !Number.isFinite(now)) {
        throw new SanitizationClockError();
      }
      if (now >= opts.deadlineAt) {
        throw new ReasoningAbortError();
      }
    }
  };
}

interface PrefixedRule {
  prefix: string;
  minLen: number;
  cls: (ch: string) => boolean;
  clsTable: Uint8Array;
  priority: number;
  marker: string;
  group?: "sk" | "gh";
}

function buildAsciiClassTable(pred: (ch: string) => boolean): Uint8Array {
  const table = new Uint8Array(128);
  for (let code = 0; code < 128; code += 1) {
    if (pred(String.fromCharCode(code))) table[code] = 1;
  }
  return table;
}

const TOKEN_CHAR_TABLE = buildAsciiClassTable(isTokenChar);
const GHPAT_CHAR_TABLE = buildAsciiClassTable(isGhPatChar);
const ALNUM_CHAR_TABLE = buildAsciiClassTable(isAsciiAlnum);
const BEARER_CHAR_TABLE = buildAsciiClassTable(isBearerChar);

const STREAM_PREFIXED_RULES: readonly PrefixedRule[] = [
  { prefix: "sk-ant-", minLen: 20, cls: isTokenChar, clsTable: TOKEN_CHAR_TABLE, priority: 1.2, marker: "[REDACTED:anthropic_key]", group: "sk" },
  { prefix: "sk-proj-", minLen: 20, cls: isTokenChar, clsTable: TOKEN_CHAR_TABLE, priority: 1.1, marker: "[REDACTED:openai_key]", group: "sk" },
  { prefix: "sk-", minLen: 20, cls: isTokenChar, clsTable: TOKEN_CHAR_TABLE, priority: 1.0, marker: "[REDACTED:openai_key]", group: "sk" },
  { prefix: "github_pat_", minLen: 30, cls: isGhPatChar, clsTable: GHPAT_CHAR_TABLE, priority: 1.0, marker: "[REDACTED:github_token]" },
  { prefix: "ghp_", minLen: 30, cls: isAsciiAlnum, clsTable: ALNUM_CHAR_TABLE, priority: 1.0, marker: "[REDACTED:github_token]", group: "gh" },
  { prefix: "gho_", minLen: 30, cls: isAsciiAlnum, clsTable: ALNUM_CHAR_TABLE, priority: 1.0, marker: "[REDACTED:github_token]", group: "gh" },
  { prefix: "ghu_", minLen: 30, cls: isAsciiAlnum, clsTable: ALNUM_CHAR_TABLE, priority: 1.0, marker: "[REDACTED:github_token]", group: "gh" },
  { prefix: "ghs_", minLen: 30, cls: isAsciiAlnum, clsTable: ALNUM_CHAR_TABLE, priority: 1.0, marker: "[REDACTED:github_token]", group: "gh" },
  { prefix: "ghr_", minLen: 30, cls: isAsciiAlnum, clsTable: ALNUM_CHAR_TABLE, priority: 1.0, marker: "[REDACTED:github_token]", group: "gh" },
  { prefix: "Bearer ", minLen: 16, cls: isBearerChar, clsTable: BEARER_CHAR_TABLE, priority: 1.0, marker: "[REDACTED:bearer]" },
];

interface ActiveUrlState {
  userStart: number;
  bytes: number;
  colonByte: number;
  colonIndex: number;
}

function emitUrlIntervalIfSensitive(
  state: ActiveUrlState,
  endGlobal: number,
  nextChar: string,
  out: SensitiveInterval[],
): void {
  if (state.bytes < 1) return;
  const wholeUser = state.colonByte < 0 || state.colonByte >= 257;
  if (wholeUser) {
    if (state.bytes > 256) {
      out.push({
        start: state.userStart,
        end: endGlobal,
        priority: 1,
        marker: "[REDACTED:url_credential]",
      });
    }
    return;
  }
  const pwStart = state.colonIndex + 1;
  const pwBytes = state.bytes - (state.colonByte + 1);
  if (pwBytes > 256 || (pwBytes >= 1 && nextChar === "@")) {
    out.push({
      start: pwStart,
      end: endGlobal,
      priority: 1,
      marker: "[REDACTED:url_credential]",
    });
  }
}

function compareIntervals(a: SensitiveInterval, b: SensitiveInterval): number {
  return a.start - b.start || b.end - a.end || b.priority - a.priority;
}

async function mergeBatchIntoSortedAsync(
  merged: SensitiveInterval[],
  batch: SensitiveInterval[],
  yieldTick: () => Promise<void>,
  checkCancel: () => void,
  maxAllowedStart?: number,
): Promise<void> {
  if (batch.length === 0) return;
  const sliceMerged = mergeSensitiveIntervals(batch);
  if (sliceMerged.length === 0) return;

  // Optional tail filter for range-only scanning: any interval starting at or past
  // `max(maxAllowedStart, lastMergedEnd)` cannot overlap the target range or any interval overlapping it.
  let usableCount = sliceMerged.length;
  if (maxAllowedStart !== undefined) {
    const lastEnd = merged.length > 0 ? merged[merged.length - 1]!.end : maxAllowedStart;
    const hardLimit = Math.max(maxAllowedStart, lastEnd);
    while (usableCount > 0 && sliceMerged[usableCount - 1]!.start > hardLimit) {
      usableCount -= 1;
    }
    if (usableCount === 0) return;
  }

  if (merged.length === 0) {
    for (let i = 0; i < usableCount; i += 1) {
      merged.push(sliceMerged[i]!);
    }
    return;
  }

  const firstNewStart = sliceMerged[0]!.start;
  if (firstNewStart >= merged[merged.length - 1]!.end) {
    for (let i = 0; i < usableCount; i += 1) {
      merged.push(sliceMerged[i]!);
    }
    return;
  }

  let lo = 0;
  let hi = merged.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (merged[mid]!.end <= firstNewStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const tailLen = merged.length - lo;
  const combined: SensitiveInterval[] = [];
  let ia = lo;
  let ib = 0;
  let curr: SensitiveInterval | null = null;
  let steps = 0;
  while (ia < merged.length || ib < usableCount) {
    let next: SensitiveInterval;
    if (ib >= usableCount) {
      next = merged[ia]!;
      ia += 1;
    } else if (ia >= merged.length) {
      next = sliceMerged[ib]!;
      ib += 1;
    } else if (compareIntervals(merged[ia]!, sliceMerged[ib]!) <= 0) {
      next = merged[ia]!;
      ia += 1;
    } else {
      next = sliceMerged[ib]!;
      ib += 1;
    }
    if (curr === null) {
      curr = { ...next };
    } else if (next.start < curr.end) {
      if (next.end > curr.end) curr.end = next.end;
      if (next.priority > curr.priority) {
        curr.priority = next.priority;
        curr.marker = next.marker;
      }
    } else {
      combined.push(curr);
      curr = { ...next };
    }
    steps += 1;
    if (tailLen > 2048 && steps % 2048 === 0) {
      await yieldTick();
      checkCancel();
    }
  }
  if (curr !== null) {
    combined.push(curr);
  }
  merged.length = lo;
  for (let i = 0; i < combined.length; i += 1) {
    merged.push(combined[i]!);
    if (combined.length > 4096 && (i + 1) % 4096 === 0) {
      await yieldTick();
      checkCancel();
    }
  }
}

function pruneMergedBefore(merged: SensitiveInterval[], cutoff: number): void {
  if (merged.length === 0) return;
  if (merged[merged.length - 1]!.end <= cutoff) {
    merged.length = 0;
    return;
  }
  let lo = 0;
  let hi = merged.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (merged[mid]!.end <= cutoff) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo >= 256) {
    merged.splice(0, lo);
  }
}

interface StatefulSliceScanner {
  scanSlice(
    winText: string,
    winStart: number,
    sliceStart: number,
    sliceEnd: number,
    isEof: boolean,
    outBatch: SensitiveInterval[],
  ): void;
  minActiveStart(sliceEnd: number): number;
}

function createStatefulSliceScanner(
  seeds: readonly string[],
  carryChars: number,
): StatefulSliceScanner {
  // Track A: Stateful label-paired PEM block scanner
  let inPem = false;
  let pemStart = -1;
  let pemExpectedEnd = "";
  let pemBodyStartGlobal = 0;
  let pemSearchMinGlobal = 0;
  let pemEndResumeGlobal = 0;

  // Track B: Stateful unbounded prefixed built-ins
  const prefixStates = STREAM_PREFIXED_RULES.map(() => ({
    activeStart: null as number | null,
    nextSearchGlobal: 0,
  }));

  // Track C: AWS keys (`AKIA` / `ASIA` + 16 chars)
  const awsPrefixes = ["AKIA", "ASIA"] as const;
  const awsNextGlobals = [0, 0];

  // Track D: Stateful URL credentials
  let activeUrl: ActiveUrlState | null = null;
  let urlNextGlobal = 0;

  return {
    minActiveStart(sliceEnd: number): number {
      let minStart = sliceEnd - carryChars;
      if (inPem && pemStart < minStart) minStart = pemStart;
      if (activeUrl !== null && activeUrl.userStart < minStart) minStart = activeUrl.userStart;
      for (let r = 0; r < prefixStates.length; r += 1) {
        const s = prefixStates[r]!.activeStart;
        if (s !== null && s < minStart) minStart = s;
      }
      return minStart;
    },
    scanSlice(
      winText: string,
      winStart: number,
      sliceStart: number,
      sliceEnd: number,
      isEof: boolean,
      outBatch: SensitiveInterval[],
    ): void {
      const sliceOffsetInWin = sliceStart - winStart;

      // --- Track A: Stateful label-paired PEM (fast exact-end indexOf) ---
      while (true) {
        if (!inPem) {
          const localFrom = Math.max(0, pemSearchMinGlobal - winStart);
          if (localFrom >= winText.length) {
            pemSearchMinGlobal = Math.max(pemSearchMinGlobal, sliceEnd - (PEM_BEGIN_LEADER.length - 1));
            break;
          }
          const atLocal = winText.indexOf(PEM_BEGIN_LEADER, localFrom);
          if (atLocal === -1) {
            pemSearchMinGlobal = Math.max(pemSearchMinGlobal, sliceEnd - (PEM_BEGIN_LEADER.length - 1));
            break;
          }
          const atGlobal = winStart + atLocal;
          if (atLocal + MAX_PEM_HEADER_CHARS > winText.length && !isEof) {
            pemSearchMinGlobal = atGlobal;
            break;
          }
          const header = matchPemHeader(winText, atLocal, PEM_BEGIN_LEADER);
          const validHeader =
            header !== null &&
            (header.end === winText.length ? isEof : winText[header.end] === "\n");
          if (!validHeader) {
            pemSearchMinGlobal = atGlobal + PEM_BEGIN_LEADER.length;
            continue;
          }
          if (header.end === winText.length && isEof) {
            outBatch.push({
              start: atGlobal,
              end: sliceEnd,
              priority: 3,
              marker: "[REDACTED:private_key_unterminated]",
            });
            pemSearchMinGlobal = sliceEnd;
            break;
          }
          inPem = true;
          pemStart = atGlobal;
          pemExpectedEnd = `${PEM_END_LEADER}${header.label}-----`;
          pemBodyStartGlobal = winStart + header.end + 1;
          pemEndResumeGlobal = pemBodyStartGlobal;
        } else {
          let searchLocal = Math.max(0, pemEndResumeGlobal - winStart);
          let closed = false;
          while (searchLocal < winText.length) {
            const endLocal = winText.indexOf(pemExpectedEnd, searchLocal);
            if (endLocal === -1) {
              break;
            }
            const endGlobalStart = winStart + endLocal;
            const atLineStart =
              endGlobalStart === pemBodyStartGlobal ||
              (endLocal > 0 && winText.charCodeAt(endLocal - 1) === 10);
            if (!atLineStart) {
              searchLocal = endLocal + 1;
              continue;
            }
            const afterEndLocal = endLocal + pemExpectedEnd.length;
            if (afterEndLocal === winText.length) {
              if (isEof) {
                outBatch.push({
                  start: pemStart,
                  end: sliceEnd,
                  priority: 3,
                  marker: "[REDACTED:private_key]",
                });
                inPem = false;
                pemStart = -1;
                pemExpectedEnd = "";
                pemSearchMinGlobal = sliceEnd;
                closed = true;
              } else {
                pemEndResumeGlobal = endGlobalStart;
              }
              break;
            }
            if (winText.charCodeAt(afterEndLocal) === 10) {
              const endGlobal = winStart + afterEndLocal;
              outBatch.push({
                start: pemStart,
                end: endGlobal,
                priority: 3,
                marker: "[REDACTED:private_key]",
              });
              inPem = false;
              pemStart = -1;
              pemExpectedEnd = "";
              pemSearchMinGlobal = endGlobal;
              closed = true;
              break;
            }
            searchLocal = endLocal + 1;
          }
          if (closed) {
            continue;
          }
          if (isEof) {
            outBatch.push({
              start: pemStart,
              end: sliceEnd,
              priority: 3,
              marker: "[REDACTED:private_key_unterminated]",
            });
            inPem = false;
            pemStart = -1;
            pemExpectedEnd = "";
            pemSearchMinGlobal = sliceEnd;
            break;
          }
          if (pemEndResumeGlobal < sliceEnd - pemExpectedEnd.length) {
            pemEndResumeGlobal = Math.max(pemBodyStartGlobal, sliceEnd - pemExpectedEnd.length);
          }
          break;
        }
      }

      // --- Track B: Stateful Unbounded Prefixed Built-ins (strict O(N)) ---
      const winHasSk = winText.includes("sk-");
      const winHasGh = winText.includes("gh");
      for (let r = 0; r < STREAM_PREFIXED_RULES.length; r += 1) {
        const rule = STREAM_PREFIXED_RULES[r]!;
        const state = prefixStates[r]!;

        if (state.activeStart !== null) {
          let subsumedByHigherPriority = false;
          for (let prev = 0; prev < r; prev += 1) {
            const prevRule = STREAM_PREFIXED_RULES[prev]!;
            const prevState = prefixStates[prev]!;
            if (
              prevRule.clsTable === rule.clsTable &&
              prevRule.priority > rule.priority &&
              prevState.activeStart !== null &&
              prevState.activeStart <= state.activeStart
            ) {
              subsumedByHigherPriority = true;
              break;
            }
          }
          if (subsumedByHigherPriority) {
            continue;
          }
          let localP = sliceOffsetInWin;
          const tbl = rule.clsTable;
          while (localP < winText.length) {
            const c = winText.charCodeAt(localP);
            if (c >= 128 || tbl[c] !== 1) break;
            localP += 1;
          }
          if (localP === winText.length && !isEof) {
            continue;
          }
          const endGlobal = winStart + localP;
          if (endGlobal - (state.activeStart + rule.prefix.length) >= rule.minLen) {
            outBatch.push({
              start: state.activeStart,
              end: endGlobal,
              priority: rule.priority,
              marker: rule.marker,
            });
          }
          state.nextSearchGlobal = Math.max(state.activeStart + 1, endGlobal - (rule.prefix.length - 1));
          state.activeStart = null;
        }

        if ((rule.group === "sk" && !winHasSk) || (rule.group === "gh" && !winHasGh)) {
          state.nextSearchGlobal = Math.max(state.nextSearchGlobal, sliceEnd - (rule.prefix.length - 1));
          continue;
        }

        while (state.activeStart === null) {
          const searchLocal = Math.max(0, state.nextSearchGlobal - winStart);
          if (searchLocal >= winText.length) {
            state.nextSearchGlobal = Math.max(state.nextSearchGlobal, sliceEnd - (rule.prefix.length - 1));
            break;
          }
          const posLocal = winText.indexOf(rule.prefix, searchLocal);
          if (posLocal === -1) {
            state.nextSearchGlobal = Math.max(state.nextSearchGlobal, sliceEnd - (rule.prefix.length - 1));
            break;
          }
          const posGlobal = winStart + posLocal;
          let endLocal = posLocal + rule.prefix.length;
          const tbl = rule.clsTable;
          while (endLocal < winText.length) {
            const c = winText.charCodeAt(endLocal);
            if (c >= 128 || tbl[c] !== 1) break;
            endLocal += 1;
          }
          if (endLocal === winText.length && !isEof) {
            state.activeStart = posGlobal;
            break;
          }
          const endGlobal = winStart + endLocal;
          if (endGlobal - (posGlobal + rule.prefix.length) >= rule.minLen) {
            outBatch.push({
              start: posGlobal,
              end: endGlobal,
              priority: rule.priority,
              marker: rule.marker,
            });
          }
          state.nextSearchGlobal = Math.max(posGlobal + 1, endGlobal - (rule.prefix.length - 1));
        }
      }

      // --- Track C: AWS keys ---
      for (let a = 0; a < awsPrefixes.length; a += 1) {
        const prefix = awsPrefixes[a]!;
        let nextG = awsNextGlobals[a]!;
        if (!winText.includes(prefix)) {
          awsNextGlobals[a] = Math.max(nextG, sliceEnd - 3);
          continue;
        }
        while (true) {
          const searchLocal = Math.max(0, nextG - winStart);
          if (searchLocal >= winText.length) {
            nextG = Math.max(nextG, sliceEnd - 3);
            break;
          }
          const posLocal = winText.indexOf(prefix, searchLocal);
          if (posLocal === -1) {
            nextG = Math.max(nextG, sliceEnd - 3);
            break;
          }
          const posGlobal = winStart + posLocal;
          if (posLocal + 20 > winText.length && !isEof) {
            nextG = posGlobal;
            break;
          }
          if (posLocal + 20 <= winText.length) {
            let ok = true;
            for (let k = 0; k < 16; k += 1) {
              if (!isUpperNumChar(winText[posLocal + 4 + k] ?? "")) {
                ok = false;
                break;
              }
            }
            if (ok) {
              outBatch.push({
                start: posGlobal,
                end: posGlobal + 20,
                priority: 1,
                marker: "[REDACTED:aws_access_key]",
              });
            }
          }
          nextG = posGlobal + 1;
        }
        awsNextGlobals[a] = nextG;
      }

      // --- Track D: Stateful URL credentials ---
      if (activeUrl !== null) {
        let localP = sliceOffsetInWin;
        while (localP < winText.length) {
          const cp = winText.codePointAt(localP) ?? 0;
          if (!isUrlPwCodePoint(cp)) break;
          if (activeUrl.colonByte < 0 && cp === 0x3a) {
            activeUrl.colonByte = activeUrl.bytes;
            activeUrl.colonIndex = winStart + localP;
          }
          activeUrl.bytes += utf8CodePointLength(cp);
          localP += cp > 0xffff ? 2 : 1;
        }
        if (localP < winText.length || isEof) {
          const endGlobal = winStart + localP;
          const nextChar = localP < winText.length ? (winText[localP] ?? "") : "";
          emitUrlIntervalIfSensitive(activeUrl, endGlobal, nextChar, outBatch);
          urlNextGlobal = Math.max(activeUrl.userStart, endGlobal - 1);
          activeUrl = null;
        }
      }

      if (activeUrl === null) {
        if (!winText.includes("://")) {
          urlNextGlobal = Math.max(urlNextGlobal, sliceEnd - 2);
        } else {
          while (activeUrl === null) {
            const searchLocal = Math.max(0, urlNextGlobal - winStart);
            if (searchLocal >= winText.length) {
              urlNextGlobal = Math.max(urlNextGlobal, sliceEnd - 2);
              break;
            }
            const colonLocal = winText.indexOf("://", searchLocal);
            if (colonLocal === -1) {
              urlNextGlobal = Math.max(urlNextGlobal, sliceEnd - 2);
              break;
            }
            const colonGlobal = winStart + colonLocal;
            let hasValidScheme = false;
            const minScheme = Math.max(0, colonLocal - 32);
            for (let s = colonLocal - 1; s >= minScheme; s -= 1) {
              const ch = winText[s] ?? "";
              if (!isUrlSchemeChar(ch, false)) break;
              if (isAsciiLetter(ch)) {
                hasValidScheme = true;
              }
            }
            if (!hasValidScheme) {
              urlNextGlobal = colonGlobal + 3;
              continue;
            }
            const userStart = colonGlobal + 3;
            let localP = colonLocal + 3;
            let bytes = 0;
            let colonByte = -1;
            let colonIndex = -1;
            while (localP < winText.length) {
              const cp = winText.codePointAt(localP) ?? 0;
              if (!isUrlPwCodePoint(cp)) break;
              if (colonByte < 0 && cp === 0x3a) {
                colonByte = bytes;
                colonIndex = winStart + localP;
              }
              bytes += utf8CodePointLength(cp);
              localP += cp > 0xffff ? 2 : 1;
            }
            if (localP === winText.length && !isEof) {
              activeUrl = { userStart, bytes, colonByte, colonIndex };
              break;
            }
            const endGlobal = winStart + localP;
            const nextChar = localP < winText.length ? (winText[localP] ?? "") : "";
            emitUrlIntervalIfSensitive({ userStart, bytes, colonByte, colonIndex }, endGlobal, nextChar, outBatch);
            urlNextGlobal = Math.max(userStart, endGlobal - 1);
          }
        }
      }

      // --- Track E: Known-secret >= 8-byte minimal seeds across unified text ---
      // R12-01 (A1 #1): Never gate on UTF-16 `winText.length >= MIN_SECRET_FRAGMENT_BYTES`, because
      // multi-byte UTF-8 secrets (e.g. 3 CJK code units = 9 UTF-8 bytes) have length < 8.
      if (seeds.length > 0 && winText.length > 0) {
        for (const seed of seeds) {
          const startLocal = Math.max(0, sliceStart - (seed.length - 1) - winStart);
          let pos = winText.indexOf(seed, startLocal);
          while (pos !== -1) {
            const runStart = pos;
            let runEnd = pos + seed.length;
            let next = winText.indexOf(seed, pos + 1);
            while (next !== -1 && next <= runEnd) {
              if (next + seed.length > runEnd) runEnd = next + seed.length;
              next = winText.indexOf(seed, next + 1);
            }
            outBatch.push({
              start: winStart + runStart,
              end: winStart + runEnd,
              priority: 2,
              marker: "[REDACTED:known_secret]",
            });
            pos = next;
          }
        }
      }
    },
  };
}

async function runC1DefenseStreamAsync(
  text: string,
  yieldTick: () => Promise<void>,
  checkCancel: () => void,
): Promise<string> {
  const encoder = new TextEncoder();
  const streamRedactor = createStreamRedactor([]);
  const outParts: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    if (pos > 0) {
      await yieldTick();
    }
    checkCancel();
    let end = Math.min(text.length, pos + STREAM_SLICE_CHARS);
    if (end < text.length) {
      const lastUnit = text.charCodeAt(end - 1);
      if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
        end += 1;
      }
    }
    const piece = text.slice(pos, end);
    const emitted = streamRedactor.push(encoder.encode(piece));
    if (emitted.length > 0) outParts.push(emitted);
    pos = end;
  }
  const tail = streamRedactor.end();
  if (tail.length > 0) outParts.push(tail);
  return outParts.join("");
}

/**
 * R10-01 + R10-02 + R11-05: Unified stateful cross-window interval collector & redactor over
 * LF-normalized text in cooperatively yielding ~16 KiB slices (`STREAM_SLICE_CHARS`) with
 * incremental per-slice interval merging (zero post-scan global sort) and chunked yielded rendering.
 */
async function scrubTextStatefulAsync(
  fullText: string,
  seeds: readonly string[],
  opts: AsyncSanitizeOptions,
  preserveLineCount: boolean,
): Promise<string> {
  const yieldTick = opts.yieldTick ?? defaultYieldTick;
  const checkCancel = makeCancelChecker(opts);
  checkCancel();

  const totalLen = fullText.length;
  if (totalLen === 0) return fullText;

  let maxSeedLen = 0;
  for (const seed of seeds) {
    if (seed.length > maxSeedLen) maxSeedLen = seed.length;
  }
  const carryChars = Math.max(STREAM_CARRY_CHARS, maxSeedLen + 4, HTML_ENTITY_CARRY_CHARS);
  const scanner = createStatefulSliceScanner([], carryChars);
  const merged: SensitiveInterval[] = [];
  const sliceBatch: SensitiveInterval[] = [];

  let sliceStart = 0;
  while (sliceStart < totalLen) {
    if (sliceStart > 0) {
      await yieldTick();
    }
    checkCancel();

    let sliceEnd = Math.min(totalLen, sliceStart + STREAM_SLICE_CHARS);
    if (sliceEnd < totalLen) {
      const lastUnit = fullText.charCodeAt(sliceEnd - 1);
      if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
        sliceEnd += 1;
      }
    }
    const isEof = sliceEnd === totalLen;

    let winStart = Math.max(0, sliceStart - carryChars);
    if (winStart > 0) {
      const firstUnit = fullText.charCodeAt(winStart);
      if (firstUnit >= 0xdc00 && firstUnit <= 0xdfff) {
        winStart -= 1;
      }
    }
    const winText = fullText.slice(winStart, sliceEnd);
    sliceBatch.length = 0;
    scanner.scanSlice(winText, winStart, sliceStart, sliceEnd, isEof, sliceBatch);
    if (seeds.length > 0) {
      await scanKnownSeedsAsync(
        winText,
        winStart,
        sliceStart,
        seeds,
        sliceBatch,
        yieldTick,
        checkCancel,
      );
    }
    if (winText.includes("&")) {
      await collectHtmlDecodedIntervalsAsync(
        winText,
        winStart,
        sliceStart,
        seeds,
        sliceBatch,
        yieldTick,
        checkCancel,
      );
    }
    if (sliceBatch.length > 0) {
      await mergeBatchIntoSortedAsync(merged, sliceBatch, yieldTick, checkCancel);
    }

    sliceStart = sliceEnd;
  }

  checkCancel();
  if (merged.length === 0) {
    if (!hasC1BuiltInPrefix(fullText)) {
      return fullText;
    }
    return runC1DefenseStreamAsync(fullText, yieldTick, checkCancel);
  }

  // Yielded chunked rendering: flushes every ~16 KiB or 512 intervals so high-hit-density text
  // never stalls the event loop during string assembly or C1 prefix detection.
  const bigChunks: string[] = [];
  const chunkParts: string[] = [];
  let chunkChars = 0;
  let cursor = 0;
  let needsC1Defense = false;
  let prevChunkTail = "";

  const flushChunk = (): void => {
    if (chunkParts.length === 0) return;
    const chunk = chunkParts.length === 1 ? chunkParts[0]! : chunkParts.join("");
    chunkParts.length = 0;
    chunkChars = 0;
    if (!needsC1Defense && hasC1BuiltInPrefix(prevChunkTail + chunk)) {
      needsC1Defense = true;
    }
    prevChunkTail = chunk.length <= 16 ? (prevChunkTail + chunk).slice(-16) : chunk.slice(-16);
    bigChunks.push(chunk);
  };

  for (let i = 0; i < merged.length; i += 1) {
    const iv = merged[i]!;
    if (iv.start > cursor) {
      let plainPos = cursor;
      while (plainPos < iv.start) {
        const plainEnd = Math.min(iv.start, plainPos + STREAM_SLICE_CHARS);
        chunkParts.push(fullText.slice(plainPos, plainEnd));
        chunkChars += plainEnd - plainPos;
        plainPos = plainEnd;
        if (chunkChars >= STREAM_SLICE_CHARS) {
          flushChunk();
          await yieldTick();
          checkCancel();
        }
      }
    }
    if (preserveLineCount) {
      let nlCount = 0;
      let scanPos = iv.start;
      while (scanPos < iv.end) {
        const chunkLimit = Math.min(iv.end, scanPos + STREAM_SLICE_CHARS);
        for (let p = scanPos; p < chunkLimit; p += 1) {
          if (fullText.charCodeAt(p) === 10) nlCount += 1;
        }
        scanPos = chunkLimit;
        if (scanPos < iv.end) {
          await yieldTick();
          checkCancel();
        }
      }
      if (nlCount === 0) {
        chunkParts.push(iv.marker);
        chunkChars += iv.marker.length;
      } else {
        let emittedLines = 0;
        const totalMarkerLines = nlCount + 1;
        while (emittedLines < totalMarkerLines) {
          const batchLines = Math.min(512, totalMarkerLines - emittedLines);
          const prefixNl = emittedLines > 0 ? "\n" : "";
          const seg = prefixNl + Array.from({ length: batchLines }, () => iv.marker).join("\n");
          chunkParts.push(seg);
          chunkChars += seg.length;
          emittedLines += batchLines;
          if (emittedLines < totalMarkerLines || chunkChars >= STREAM_SLICE_CHARS) {
            flushChunk();
            await yieldTick();
            checkCancel();
          }
        }
      }
    } else {
      chunkParts.push(iv.marker);
      chunkChars += iv.marker.length;
    }
    cursor = iv.end;
    if (chunkChars >= STREAM_SLICE_CHARS || (i + 1) % 512 === 0) {
      flushChunk();
      await yieldTick();
      checkCancel();
    }
  }

  if (cursor < fullText.length) {
    let remPos = cursor;
    while (remPos < fullText.length) {
      const remEnd = Math.min(fullText.length, remPos + STREAM_SLICE_CHARS);
      chunkParts.push(fullText.slice(remPos, remEnd));
      chunkChars += remEnd - remPos;
      remPos = remEnd;
      flushChunk();
      if (remPos < fullText.length) {
        await yieldTick();
        checkCancel();
      }
    }
  } else {
    flushChunk();
  }

  checkCancel();
  const scrubbed = bigChunks.length === 1 ? bigChunks[0]! : bigChunks.join("");
  if (!needsC1Defense) {
    return scrubbed;
  }
  return runC1DefenseStreamAsync(scrubbed, yieldTick, checkCancel);
}

async function normalizeLineEndingsAsync(
  rawText: string,
  opts: AsyncSanitizeOptions,
): Promise<string> {
  if (!rawText.includes("\r")) return rawText;
  const yieldTick = opts.yieldTick ?? defaultYieldTick;
  const checkCancel = makeCancelChecker(opts);
  checkCancel();
  if (rawText.length <= STREAM_SLICE_CHARS) {
    return rawText.replace(/\r\n?/g, "\n");
  }
  const parts: string[] = [];
  let pos = 0;
  while (pos < rawText.length) {
    if (pos > 0) {
      await yieldTick();
    }
    checkCancel();
    let end = Math.min(rawText.length, pos + STREAM_SLICE_CHARS);
    if (end < rawText.length && rawText.charCodeAt(end - 1) === 13 && rawText.charCodeAt(end) === 10) {
      end += 1;
    }
    const piece = rawText.slice(pos, end);
    parts.push(piece.includes("\r") ? piece.replace(/\r\n?/g, "\n") : piece);
    pos = end;
  }
  return parts.join("");
}

/**
 * Cooperatively yielding, cancellable stateful redaction for arbitrary-length text (R10-01 + R10-02).
 */
export async function redactTextStatefulAsync(
  rawText: string,
  known: readonly string[],
  opts: AsyncSanitizeOptions,
): Promise<string> {
  const checkCancel = makeCancelChecker(opts);
  checkCancel();
  if (rawText.length === 0) return rawText;
  const normalized = await normalizeLineEndingsAsync(rawText, opts);
  const expandedKnown = expandKnownSecretsForLineEndings(known);
  const seeds = buildMinimalSecretSeeds(expandedKnown);
  return scrubTextStatefulAsync(normalized, seeds, opts, false);
}

interface BufferedNormalizedSlice {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function slicePlainFromQueue(
  slices: readonly BufferedNormalizedSlice[],
  headIndex: number,
  fromGlobal: number,
  toGlobal: number,
): string {
  if (toGlobal <= fromGlobal) return "";
  const parts: string[] = [];
  for (let i = headIndex; i < slices.length; i += 1) {
    const s = slices[i]!;
    if (s.end <= fromGlobal) continue;
    if (s.start >= toGlobal) break;
    const localStart = Math.max(0, fromGlobal - s.start);
    const localEnd = Math.min(s.text.length, toGlobal - s.start);
    if (localEnd > localStart) {
      parts.push(
        localStart === 0 && localEnd === s.text.length ? s.text : s.text.slice(localStart, localEnd),
      );
    }
  }
  return parts.length === 0 ? "" : parts.length === 1 ? parts[0]! : parts.join("");
}

function charCodeInQueue(
  slices: readonly BufferedNormalizedSlice[],
  headIndex: number,
  globalPos: number,
): number {
  for (let i = headIndex; i < slices.length; i += 1) {
    const s = slices[i]!;
    if (s.end <= globalPos) continue;
    if (globalPos >= s.start && globalPos < s.end) {
      return s.text.charCodeAt(globalPos - s.start);
    }
    break;
  }
  return -1;
}

function mergeBatchIntoSortedSync(
  merged: SensitiveInterval[],
  batch: SensitiveInterval[],
): void {
  if (batch.length === 0) return;
  const sliceMerged = mergeSensitiveIntervals(batch);
  if (sliceMerged.length === 0) return;
  if (merged.length === 0) {
    for (let i = 0; i < sliceMerged.length; i += 1) {
      merged.push(sliceMerged[i]!);
    }
    return;
  }
  const firstNewStart = sliceMerged[0]!.start;
  if (firstNewStart >= merged[merged.length - 1]!.end) {
    for (let i = 0; i < sliceMerged.length; i += 1) {
      merged.push(sliceMerged[i]!);
    }
    return;
  }
  let lo = 0;
  let hi = merged.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (merged[mid]!.end <= firstNewStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const combined: SensitiveInterval[] = [];
  let ia = lo;
  let ib = 0;
  let curr: SensitiveInterval | null = null;
  while (ia < merged.length || ib < sliceMerged.length) {
    let next: SensitiveInterval;
    if (ib >= sliceMerged.length) {
      next = merged[ia]!;
      ia += 1;
    } else if (ia >= merged.length) {
      next = sliceMerged[ib]!;
      ib += 1;
    } else if (compareIntervals(merged[ia]!, sliceMerged[ib]!) <= 0) {
      next = merged[ia]!;
      ia += 1;
    } else {
      next = sliceMerged[ib]!;
      ib += 1;
    }
    if (curr === null) {
      curr = { ...next };
    } else if (next.start < curr.end) {
      if (next.end > curr.end) curr.end = next.end;
      if (next.priority > curr.priority) {
        curr.priority = next.priority;
        curr.marker = next.marker;
      }
    } else {
      combined.push(curr);
      curr = { ...next };
    }
  }
  if (curr !== null) {
    combined.push(curr);
  }
  merged.length = lo;
  for (let i = 0; i < combined.length; i += 1) {
    merged.push(combined[i]!);
  }
}

function normalizeUniqueSecrets(known: readonly string[]): string[] {
  const expanded = expandKnownSecretsForLineEndings(known);
  if (expanded.length === 0) return [];
  const normalizedSecrets: string[] = [];
  const seenNorm = new Set<string>();
  for (const s of expanded) {
    const norm = s.includes("\r") ? s.replace(/\r\n?/g, "\n") : s;
    if (!seenNorm.has(norm) && utf8ByteLength(norm) >= MIN_SECRET_FRAGMENT_BYTES) {
      seenNorm.add(norm);
      normalizedSecrets.push(norm);
    }
  }
  return normalizedSecrets;
}

function bigramHash16(c0: number, c1: number): number {
  return ((c0 * 257) ^ c1) & 0xffff;
}

function populateBigramBitset(text: string, bitset: Uint32Array): void {
  bitset.fill(0);
  const limit = text.length - 1;
  for (let i = 0; i < limit; i += 1) {
    const h = bigramHash16(text.charCodeAt(i), text.charCodeAt(i + 1));
    bitset[h >>> 5] = (bitset[h >>> 5] ?? 0) | (1 << (h & 31));
  }
}

function hasBigram(bitset: Uint32Array, c0: number, c1: number): boolean {
  const h = bigramHash16(c0, c1);
  return (((bitset[h >>> 5] ?? 0) >>> (h & 31)) & 1) !== 0;
}

function pushSeedMatchesInWindow(
  winText: string,
  winStart: number,
  sliceStart: number,
  seed: string,
  outBatch: SensitiveInterval[],
): void {
  const startLocal = Math.max(0, sliceStart - (seed.length - 1) - winStart);
  let pos = winText.indexOf(seed, startLocal);
  while (pos !== -1) {
    const runStart = pos;
    let runEnd = pos + seed.length;
    let next = winText.indexOf(seed, pos + 1);
    while (next !== -1 && next <= runEnd) {
      if (next + seed.length > runEnd) runEnd = next + seed.length;
      next = winText.indexOf(seed, next + 1);
    }
    outBatch.push({
      start: winStart + runStart,
      end: winStart + runEnd,
      priority: 2,
      marker: "[REDACTED:known_secret]",
    });
    pos = next;
  }
}

interface PreparedSecretEntry {
  readonly text: string;
  readonly isAscii: boolean;
  readonly bigramHashes: Uint16Array | null;
}

function prepareSecretEntries(normalizedSecrets: readonly string[]): PreparedSecretEntry[] {
  const out: PreparedSecretEntry[] = new Array(normalizedSecrets.length);
  for (let sIdx = 0; sIdx < normalizedSecrets.length; sIdx += 1) {
    const secret = normalizedSecrets[sIdx]!;
    let isAscii = true;
    for (let k = 0; k < secret.length; k += 1) {
      if (secret.charCodeAt(k) > 0x7f) {
        isAscii = false;
        break;
      }
    }
    if (isAscii && secret.length >= MIN_SECRET_FRAGMENT_BYTES) {
      const hashes = new Uint16Array(secret.length - 1);
      for (let i = 0; i < secret.length - 1; i += 1) {
        hashes[i] = bigramHash16(secret.charCodeAt(i), secret.charCodeAt(i + 1));
      }
      out[sIdx] = { text: secret, isAscii: true, bigramHashes: hashes };
    } else {
      out[sIdx] = { text: secret, isAscii, bigramHashes: null };
    }
  }
  return out;
}

function scanNormalizedSecretsWithBitsetSync(
  winText: string,
  winStart: number,
  sliceStart: number,
  entries: readonly PreparedSecretEntry[],
  bitset: Uint32Array,
  outBatch: SensitiveInterval[],
): void {
  if (entries.length === 0 || winText.length < 3) return;
  populateBigramBitset(winText, bitset);
  let checkedSeeds: Set<string> | null = null;
  for (let sIdx = 0; sIdx < entries.length; sIdx += 1) {
    const entry = entries[sIdx]!;
    const secret = entry.text;
    if (entry.isAscii && entry.bigramHashes !== null) {
      const hashes = entry.bigramHashes;
      const maxI = secret.length - MIN_SECRET_FRAGMENT_BYTES;
      for (let i = 0; i <= maxI; i += 1) {
        const h0 = hashes[i]!;
        if ((((bitset[h0 >>> 5] ?? 0) >>> (h0 & 31)) & 1) === 0) continue;
        const h6 = hashes[i + 6]!;
        if ((((bitset[h6 >>> 5] ?? 0) >>> (h6 & 31)) & 1) === 0) continue;
        const seed = secret.slice(i, i + MIN_SECRET_FRAGMENT_BYTES);
        if (checkedSeeds === null) checkedSeeds = new Set<string>();
        else if (checkedSeeds.has(seed)) continue;
        checkedSeeds.add(seed);
        pushSeedMatchesInWindow(winText, winStart, sliceStart, seed, outBatch);
      }
      continue;
    }
    for (let i = 0; i < secret.length; ) {
      let j = i;
      let bytes = 0;
      while (j < secret.length && bytes < MIN_SECRET_FRAGMENT_BYTES) {
        const cp = secret.codePointAt(j) ?? 0;
        bytes += utf8CodePointLength(cp);
        j += cp > 0xffff ? 2 : 1;
      }
      if (bytes < MIN_SECRET_FRAGMENT_BYTES) break;
      if (j - i >= 2 && hasBigram(bitset, secret.charCodeAt(i), secret.charCodeAt(i + 1))) {
        const seed = secret.slice(i, j);
        if (checkedSeeds === null) checkedSeeds = new Set<string>();
        if (!checkedSeeds.has(seed)) {
          checkedSeeds.add(seed);
          pushSeedMatchesInWindow(winText, winStart, sliceStart, seed, outBatch);
        }
      }
      i = nextCodePointEnd(secret, i);
    }
    for (let end = secret.length; end > 0; ) {
      let start = end;
      let bytes = 0;
      while (start > 0 && bytes < MIN_SECRET_FRAGMENT_BYTES) {
        const prev = prevCodePointStart(secret, start);
        const cp = secret.codePointAt(prev) ?? 0;
        bytes += utf8CodePointLength(cp);
        start = prev;
      }
      if (bytes < MIN_SECRET_FRAGMENT_BYTES) break;
      if (
        end - start >= 2 &&
        hasBigram(bitset, secret.charCodeAt(start), secret.charCodeAt(start + 1))
      ) {
        const seed = secret.slice(start, end);
        if (checkedSeeds === null) checkedSeeds = new Set<string>();
        if (!checkedSeeds.has(seed)) {
          checkedSeeds.add(seed);
          pushSeedMatchesInWindow(winText, winStart, sliceStart, seed, outBatch);
        }
      }
      end = prevCodePointStart(secret, end);
    }
  }
}

async function scanKnownSeedsAsync(
  winText: string,
  winStart: number,
  sliceStart: number,
  seeds: readonly string[],
  outBatch: SensitiveInterval[],
  yieldTick: () => Promise<void>,
  checkCancel: () => void,
): Promise<void> {
  if (seeds.length === 0 || winText.length === 0) return;
  let ops = 0;
  for (let si = 0; si < seeds.length; si += 1) {
    const seed = seeds[si]!;
    const startLocal = Math.max(0, sliceStart - (seed.length - 1) - winStart);
    let pos = winText.indexOf(seed, startLocal);
    while (pos !== -1) {
      const runStart = pos;
      let runEnd = pos + seed.length;
      let next = winText.indexOf(seed, pos + 1);
      while (next !== -1 && next <= runEnd) {
        if (next + seed.length > runEnd) runEnd = next + seed.length;
        next = winText.indexOf(seed, next + 1);
        ops += 1;
        if (ops >= ASYNC_SEED_YIELD_OPS) {
          ops = 0;
          await yieldTick();
          checkCancel();
        }
      }
      outBatch.push({
        start: winStart + runStart,
        end: winStart + runEnd,
        priority: 2,
        marker: "[REDACTED:known_secret]",
      });
      pos = next;
      ops += 1;
      if (ops >= ASYNC_SEED_YIELD_OPS) {
        ops = 0;
        await yieldTick();
        checkCancel();
      }
    }
    ops += 32;
    if (ops >= ASYNC_SEED_YIELD_OPS && si + 1 < seeds.length) {
      ops = 0;
      await yieldTick();
      checkCancel();
    }
  }
}

async function collectHtmlDecodedIntervalsAsync(
  winText: string,
  winStart: number,
  sliceStart: number,
  seeds: readonly string[],
  outBatch: SensitiveInterval[],
  yieldTick: () => Promise<void>,
  checkCancel: () => void,
): Promise<void> {
  if (!winText.includes("&")) return;
  let curText = winText;
  let curStarts: Int32Array | null = null;
  let curEnds: Int32Array | null = null;
  let lastPass: HtmlDecodedPass | null = null;
  let reachedCap = true;
  for (let passNum = 0; passNum < MAX_BODY_HTML_UNESCAPE_PASSES; passNum += 1) {
    const next = unescapeHtmlStepWithMap(curText, curStarts, curEnds);
    if (next === null) {
      reachedCap = false;
      break;
    }
    const decodedIvs: SensitiveInterval[] = collectPemIntervals(next.text);
    const builtIns = collectBuiltInIntervals(next.text);
    for (let i = 0; i < builtIns.length; i += 1) decodedIvs.push(builtIns[i]!);
    if (seeds.length > 0 && next.text.length > 0) {
      await scanKnownSeedsAsync(next.text, 0, 0, seeds, decodedIvs, yieldTick, checkCancel);
    }
    if (decodedIvs.length > 0) {
      projectMappedIntervals(decodedIvs, next, winStart, sliceStart, outBatch);
    }
    curText = next.text;
    curStarts = next.starts;
    curEnds = next.ends;
    lastPass = next;
    if (!curText.includes("&")) {
      reachedCap = false;
      break;
    }
  }
  if (reachedCap && lastPass !== null && curText.includes("&")) {
    collectResidualHtmlEntityIntervals(winText, lastPass, winStart, sliceStart, outBatch);
  }
}

function collectHtmlDecodedIntervalsWithEntriesSync(
  winText: string,
  winStart: number,
  sliceStart: number,
  preparedEntries: readonly PreparedSecretEntry[] | null,
  bitset: Uint32Array | null,
  outBatch: SensitiveInterval[],
): void {
  if (!winText.includes("&")) return;
  let curText = winText;
  let curStarts: Int32Array | null = null;
  let curEnds: Int32Array | null = null;
  let lastPass: HtmlDecodedPass | null = null;
  let reachedCap = true;
  for (let passNum = 0; passNum < MAX_BODY_HTML_UNESCAPE_PASSES; passNum += 1) {
    const next = unescapeHtmlStepWithMap(curText, curStarts, curEnds);
    if (next === null) {
      reachedCap = false;
      break;
    }
    const decodedIvs: SensitiveInterval[] = collectPemIntervals(next.text);
    const builtIns = collectBuiltInIntervals(next.text);
    for (let i = 0; i < builtIns.length; i += 1) decodedIvs.push(builtIns[i]!);
    if (bitset !== null && preparedEntries !== null && next.text.length > 0) {
      scanNormalizedSecretsWithBitsetSync(next.text, 0, 0, preparedEntries, bitset, decodedIvs);
    }
    if (decodedIvs.length > 0) {
      projectMappedIntervals(decodedIvs, next, winStart, sliceStart, outBatch);
    }
    curText = next.text;
    curStarts = next.starts;
    curEnds = next.ends;
    lastPass = next;
    if (!curText.includes("&")) {
      reachedCap = false;
      break;
    }
  }
  if (reachedCap && lastPass !== null && curText.includes("&")) {
    collectResidualHtmlEntityIntervals(winText, lastPass, winStart, sliceStart, outBatch);
  }
}

function finalizeTruncatedStreamOutput(
  prefixParts: readonly string[],
  totalBytes: number,
  maxBytes: number,
): string {
  const prefix = prefixParts.length === 1 ? prefixParts[0]! : prefixParts.join("");
  if (totalBytes <= maxBytes) {
    return prefix;
  }
  if (utf8ByteLength(c1TruncationMarker(totalBytes)) > maxBytes) {
    return "";
  }
  let bytes = 0;
  let last = 0;
  for (let i = 0; i < prefix.length; ) {
    const cp = prefix.codePointAt(i) ?? 0;
    const width = cp > 0xffff ? 2 : 1;
    const next = bytes + utf8CodePointLength(cp);
    const removed = totalBytes - next;
    if (next + utf8ByteLength(c1TruncationMarker(removed)) > maxBytes) break;
    bytes = next;
    i += width;
    last = i;
  }
  const kept = prefix.slice(0, last);
  const removed = totalBytes - utf8ByteLength(kept);
  return kept + c1TruncationMarker(removed);
}

/**
 * R26-01 (A1 #1 / A2 Imp #1): Bounded-prefix synchronous redactor that scans in 16 KiB slices
 * and stops as soon as `maxBytes` of finalized, non-overlapping safe redacted output are ready,
 * avoiding full-megabyte scans for bounded previews while never splitting a secret/PEM span
 * across the cut boundary.
 */
function redactPrefixSafeSync(
  rawText: string,
  expandedKnown: readonly string[],
  maxBytes: number,
  precomputedSeeds?: readonly string[],
  normalizedSecrets?: readonly string[],
): string {
  if (rawText.length === 0 || maxBytes <= 0) return "";
  const normSecrets = normalizedSecrets ?? normalizeUniqueSecrets(expandedKnown);
  if (rawText.length <= STREAM_SLICE_CHARS && precomputedSeeds !== undefined) {
    const full = redactSafe(rawText, expandedKnown, precomputedSeeds).text;
    return utf8ByteLength(full) > maxBytes ? sliceUtf8Prefix(full, maxBytes) : full;
  }

  // Max UTF-16 length of any minimal >= 8-byte UTF-8 seed is at most 8 ASCII chars (or 10 code units
  // with surrogate boundary). STREAM_CARRY_CHARS (80) always exceeds max minimal seed length + 4.
  const carryChars = Math.max(STREAM_CARRY_CHARS, HTML_ENTITY_CARRY_CHARS);
  const scanner = createStatefulSliceScanner([], carryChars);
  const preparedEntries = normSecrets.length > 0 ? prepareSecretEntries(normSecrets) : null;
  const bitset = preparedEntries !== null ? new Uint32Array(2048) : null;
  const merged: SensitiveInterval[] = [];
  const sliceBatch: SensitiveInterval[] = [];
  const slices: BufferedNormalizedSlice[] = [];
  let sliceHead = 0;

  let rawPos = 0;
  let globalEnd = 0;
  let renderedCursor = 0;
  let carryTail = "";

  let c1Stream: ReturnType<typeof createStreamRedactor> | null = null;
  let c1Encoder: TextEncoder | null = null;
  let c1PendingTail = "";
  const prefixParts: string[] = [];
  let prefixBytes = 0;

  const commitEmitted = (emitted: string): void => {
    if (emitted.length === 0) return;
    if (prefixBytes < maxBytes) {
      prefixParts.push(emitted);
      prefixBytes += utf8ByteLength(emitted);
    }
  };

  const commitFinalized = (text: string, isFinal: boolean): void => {
    if (c1Stream !== null) {
      if (text.length > 0) {
        commitEmitted(c1Stream.push(c1Encoder!.encode(text)));
      }
      if (isFinal) {
        commitEmitted(c1Stream.end());
      }
      return;
    }
    const combined = c1PendingTail.length === 0 ? text : c1PendingTail + text;
    if (combined.length > 0 && hasC1BuiltInPrefix(combined)) {
      c1Stream = createStreamRedactor([]);
      c1Encoder = new TextEncoder();
      c1PendingTail = "";
      commitEmitted(c1Stream.push(c1Encoder.encode(combined)));
      if (isFinal) {
        commitEmitted(c1Stream.end());
      }
      return;
    }
    if (isFinal) {
      c1PendingTail = "";
      commitEmitted(combined);
      return;
    }
    if (combined.length <= C1_PREFIX_LOOKBACK_CHARS) {
      c1PendingTail = combined;
      return;
    }
    let splitAt = combined.length - C1_PREFIX_LOOKBACK_CHARS;
    const ch = combined.charCodeAt(splitAt);
    if (ch >= 0xdc00 && ch <= 0xdfff && splitAt > 0) {
      splitAt -= 1;
    }
    commitEmitted(combined.slice(0, splitAt));
    c1PendingTail = combined.slice(splitAt);
  };

  while (rawPos < rawText.length) {
    let rawEnd = Math.min(rawText.length, rawPos + STREAM_SLICE_CHARS);
    if (rawEnd < rawText.length) {
      if (rawText.charCodeAt(rawEnd - 1) === 13 && rawText.charCodeAt(rawEnd) === 10) {
        rawEnd += 1;
      } else {
        const lastUnit = rawText.charCodeAt(rawEnd - 1);
        if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
          rawEnd += 1;
        }
      }
    }
    const rawPiece = rawText.slice(rawPos, rawEnd);
    const normPiece = rawPiece.includes("\r") ? rawPiece.replace(/\r\n?/g, "\n") : rawPiece;
    rawPos = rawEnd;
    const isEof = rawPos >= rawText.length;

    const sliceStart = globalEnd;
    const sliceEnd = sliceStart + normPiece.length;
    globalEnd = sliceEnd;
    if (normPiece.length > 0) {
      slices.push({ start: sliceStart, end: sliceEnd, text: normPiece });
    }

    const winStart = sliceStart - carryTail.length;
    const winText = carryTail.length === 0 ? normPiece : carryTail + normPiece;
    sliceBatch.length = 0;
    scanner.scanSlice(winText, winStart, sliceStart, sliceEnd, isEof, sliceBatch);
    if (bitset !== null && preparedEntries !== null) {
      scanNormalizedSecretsWithBitsetSync(
        winText,
        winStart,
        sliceStart,
        preparedEntries,
        bitset,
        sliceBatch,
      );
    }
    if (winText.includes("&")) {
      collectHtmlDecodedIntervalsWithEntriesSync(
        winText,
        winStart,
        sliceStart,
        preparedEntries,
        bitset,
        sliceBatch,
      );
    }
    if (sliceBatch.length > 0) {
      mergeBatchIntoSortedSync(merged, sliceBatch);
    }

    let finalizedEnd: number;
    if (isEof) {
      finalizedEnd = sliceEnd;
    } else {
      let limit = Math.max(renderedCursor, scanner.minActiveStart(sliceEnd));
      if (limit > renderedCursor && limit < sliceEnd) {
        const ch = charCodeInQueue(slices, sliceHead, limit);
        if (ch >= 0xdc00 && ch <= 0xdfff) {
          limit -= 1;
        }
      }
      for (let i = 0; i < merged.length; i += 1) {
        const iv = merged[i]!;
        if (iv.end > limit) {
          if (iv.start < limit) {
            limit = iv.start;
          }
          break;
        }
      }
      finalizedEnd = Math.max(renderedCursor, limit);
    }

    if (finalizedEnd > renderedCursor || isEof) {
      let consumed = 0;
      const chunkParts: string[] = [];
      let cursor = renderedCursor;
      while (consumed < merged.length && merged[consumed]!.end <= finalizedEnd) {
        const iv = merged[consumed]!;
        if (iv.start > cursor) {
          chunkParts.push(slicePlainFromQueue(slices, sliceHead, cursor, iv.start));
        }
        chunkParts.push(iv.marker);
        cursor = iv.end;
        consumed += 1;
      }
      if (finalizedEnd > cursor) {
        chunkParts.push(slicePlainFromQueue(slices, sliceHead, cursor, finalizedEnd));
        cursor = finalizedEnd;
      }
      renderedCursor = cursor;
      if (consumed > 0) {
        merged.splice(0, consumed);
      }
      while (sliceHead < slices.length && slices[sliceHead]!.end <= renderedCursor) {
        sliceHead += 1;
      }
      if (sliceHead >= 32) {
        slices.splice(0, sliceHead);
        sliceHead = 0;
      }
      const renderedPiece =
        chunkParts.length === 0 ? "" : chunkParts.length === 1 ? chunkParts[0]! : chunkParts.join("");
      commitFinalized(renderedPiece, isEof);
    }

    if (prefixBytes >= maxBytes) {
      const assembled = prefixParts.length === 1 ? prefixParts[0]! : prefixParts.join("");
      return utf8ByteLength(assembled) > maxBytes ? sliceUtf8Prefix(assembled, maxBytes) : assembled;
    }

    if (winText.length <= carryChars) {
      carryTail = winText;
    } else {
      let keepFrom = winText.length - carryChars;
      const firstUnit = winText.charCodeAt(keepFrom);
      if (firstUnit >= 0xdc00 && firstUnit <= 0xdfff && keepFrom > 0) {
        keepFrom -= 1;
      }
      carryTail = winText.slice(keepFrom);
    }
  }

  const assembled = prefixParts.length === 1 ? prefixParts[0]! : prefixParts.join("");
  return utf8ByteLength(assembled) > maxBytes ? sliceUtf8Prefix(assembled, maxBytes) : assembled;
}

/**
 * R26-01 (A1 #1 / A2 Imp #1): Cooperatively yielding, signal + monotonic deadline cancel-checked
 * streaming redactor supporting both bounded-prefix (`earlyStop: true`) and exact-byte-count
 * truncate (`earlyStop: false`, matching C1 `redactThenTruncate`) modes.
 */
async function redactStreamingChunkedAsync(
  rawText: string,
  expandedKnown: readonly string[],
  maxBytes: number,
  precomputedSeeds: readonly string[],
  opts: AsyncSanitizeOptions,
  earlyStop: boolean,
): Promise<string> {
  if (opts.signal.aborted) {
    throw new ReasoningAbortError();
  }
  if (rawText.length === 0) return "";
  if (earlyStop && maxBytes <= 0) return "";

  const isSmallFastPath =
    rawText.length <= STREAM_SLICE_CHARS && precomputedSeeds.length <= 128;
  if (isSmallFastPath) {
    if (earlyStop) {
      const full = redactSafe(rawText, expandedKnown, precomputedSeeds).text;
      return utf8ByteLength(full) > maxBytes ? sliceUtf8Prefix(full, maxBytes) : full;
    }
    return redactThenTruncateSafe(rawText, expandedKnown, maxBytes, precomputedSeeds).text;
  }

  const yieldTick = opts.yieldTick ?? defaultYieldTick;
  const checkCancel = makeCancelChecker(opts);
  checkCancel();

  let maxSeedLen = 0;
  for (const seed of precomputedSeeds) {
    if (seed.length > maxSeedLen) maxSeedLen = seed.length;
  }
  const carryChars = Math.max(STREAM_CARRY_CHARS, maxSeedLen + 4, HTML_ENTITY_CARRY_CHARS);
  // Pass empty seeds to createStatefulSliceScanner so Track E runs via cooperatively yielding scanKnownSeedsAsync.
  const scanner = createStatefulSliceScanner([], carryChars);
  const merged: SensitiveInterval[] = [];
  const sliceBatch: SensitiveInterval[] = [];
  const slices: BufferedNormalizedSlice[] = [];
  let sliceHead = 0;

  let rawPos = 0;
  let globalEnd = 0;
  let renderedCursor = 0;
  let carryTail = "";

  let c1Stream: ReturnType<typeof createStreamRedactor> | null = null;
  let c1Encoder: TextEncoder | null = null;
  let c1PendingTail = "";
  const prefixParts: string[] = [];
  const prefixCap = earlyStop ? maxBytes : maxBytes + 64;
  let prefixBytes = 0;
  let totalBytes = 0;

  const commitEmitted = (emitted: string): void => {
    if (emitted.length === 0) return;
    const b = utf8ByteLength(emitted);
    totalBytes += b;
    if (prefixBytes < prefixCap) {
      prefixParts.push(emitted);
      prefixBytes += b;
    }
  };

  const commitFinalized = (text: string, isFinal: boolean): void => {
    if (c1Stream !== null) {
      if (text.length > 0) {
        commitEmitted(c1Stream.push(c1Encoder!.encode(text)));
      }
      if (isFinal) {
        commitEmitted(c1Stream.end());
      }
      return;
    }
    const combined = c1PendingTail.length === 0 ? text : c1PendingTail + text;
    if (combined.length > 0 && hasC1BuiltInPrefix(combined)) {
      c1Stream = createStreamRedactor([]);
      c1Encoder = new TextEncoder();
      c1PendingTail = "";
      commitEmitted(c1Stream.push(c1Encoder.encode(combined)));
      if (isFinal) {
        commitEmitted(c1Stream.end());
      }
      return;
    }
    if (isFinal) {
      c1PendingTail = "";
      commitEmitted(combined);
      return;
    }
    if (combined.length <= C1_PREFIX_LOOKBACK_CHARS) {
      c1PendingTail = combined;
      return;
    }
    let splitAt = combined.length - C1_PREFIX_LOOKBACK_CHARS;
    const ch = combined.charCodeAt(splitAt);
    if (ch >= 0xdc00 && ch <= 0xdfff && splitAt > 0) {
      splitAt -= 1;
    }
    commitEmitted(combined.slice(0, splitAt));
    c1PendingTail = combined.slice(splitAt);
  };

  while (rawPos < rawText.length) {
    if (rawPos > 0) {
      await yieldTick();
    }
    checkCancel();

    let rawEnd = Math.min(rawText.length, rawPos + STREAM_SLICE_CHARS);
    if (rawEnd < rawText.length) {
      if (rawText.charCodeAt(rawEnd - 1) === 13 && rawText.charCodeAt(rawEnd) === 10) {
        rawEnd += 1;
      } else {
        const lastUnit = rawText.charCodeAt(rawEnd - 1);
        if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
          rawEnd += 1;
        }
      }
    }
    const rawPiece = rawText.slice(rawPos, rawEnd);
    const normPiece = rawPiece.includes("\r") ? rawPiece.replace(/\r\n?/g, "\n") : rawPiece;
    rawPos = rawEnd;
    const isEof = rawPos >= rawText.length;

    const sliceStart = globalEnd;
    const sliceEnd = sliceStart + normPiece.length;
    globalEnd = sliceEnd;
    if (normPiece.length > 0) {
      slices.push({ start: sliceStart, end: sliceEnd, text: normPiece });
    }

    const winStart = sliceStart - carryTail.length;
    const winText = carryTail.length === 0 ? normPiece : carryTail + normPiece;
    sliceBatch.length = 0;
    scanner.scanSlice(winText, winStart, sliceStart, sliceEnd, isEof, sliceBatch);
    if (precomputedSeeds.length > 0) {
      await scanKnownSeedsAsync(
        winText,
        winStart,
        sliceStart,
        precomputedSeeds,
        sliceBatch,
        yieldTick,
        checkCancel,
      );
    }
    if (winText.includes("&")) {
      await collectHtmlDecodedIntervalsAsync(
        winText,
        winStart,
        sliceStart,
        precomputedSeeds,
        sliceBatch,
        yieldTick,
        checkCancel,
      );
    }
    if (sliceBatch.length > 0) {
      await mergeBatchIntoSortedAsync(merged, sliceBatch, yieldTick, checkCancel);
    }

    let finalizedEnd: number;
    if (isEof) {
      finalizedEnd = sliceEnd;
    } else {
      let limit = Math.max(renderedCursor, scanner.minActiveStart(sliceEnd));
      if (limit > renderedCursor && limit < sliceEnd) {
        const ch = charCodeInQueue(slices, sliceHead, limit);
        if (ch >= 0xdc00 && ch <= 0xdfff) {
          limit -= 1;
        }
      }
      for (let i = 0; i < merged.length; i += 1) {
        const iv = merged[i]!;
        if (iv.end > limit) {
          if (iv.start < limit) {
            limit = iv.start;
          }
          break;
        }
      }
      finalizedEnd = Math.max(renderedCursor, limit);
    }

    if (finalizedEnd > renderedCursor || isEof) {
      let consumed = 0;
      const chunkParts: string[] = [];
      let cursor = renderedCursor;
      while (consumed < merged.length && merged[consumed]!.end <= finalizedEnd) {
        const iv = merged[consumed]!;
        if (iv.start > cursor) {
          chunkParts.push(slicePlainFromQueue(slices, sliceHead, cursor, iv.start));
        }
        chunkParts.push(iv.marker);
        cursor = iv.end;
        consumed += 1;
      }
      if (finalizedEnd > cursor) {
        chunkParts.push(slicePlainFromQueue(slices, sliceHead, cursor, finalizedEnd));
        cursor = finalizedEnd;
      }
      renderedCursor = cursor;
      if (consumed > 0) {
        merged.splice(0, consumed);
      }
      while (sliceHead < slices.length && slices[sliceHead]!.end <= renderedCursor) {
        sliceHead += 1;
      }
      if (sliceHead >= 32) {
        slices.splice(0, sliceHead);
        sliceHead = 0;
      }
      const renderedPiece =
        chunkParts.length === 0 ? "" : chunkParts.length === 1 ? chunkParts[0]! : chunkParts.join("");
      commitFinalized(renderedPiece, isEof);
    }

    if (earlyStop && prefixBytes >= maxBytes) {
      checkCancel();
      const assembled = prefixParts.length === 1 ? prefixParts[0]! : prefixParts.join("");
      return utf8ByteLength(assembled) > maxBytes ? sliceUtf8Prefix(assembled, maxBytes) : assembled;
    }

    if (winText.length <= carryChars) {
      carryTail = winText;
    } else {
      let keepFrom = winText.length - carryChars;
      const firstUnit = winText.charCodeAt(keepFrom);
      if (firstUnit >= 0xdc00 && firstUnit <= 0xdfff && keepFrom > 0) {
        keepFrom -= 1;
      }
      carryTail = winText.slice(keepFrom);
    }
  }

  checkCancel();
  if (earlyStop) {
    const assembled = prefixParts.length === 1 ? prefixParts[0]! : prefixParts.join("");
    return utf8ByteLength(assembled) > maxBytes ? sliceUtf8Prefix(assembled, maxBytes) : assembled;
  }
  return finalizeTruncatedStreamOutput(prefixParts, totalBytes, maxBytes);
}

export async function redactPrefixStatefulAsync(
  rawText: string,
  known: readonly string[],
  maxBytes: number,
  opts: AsyncSanitizeOptions,
  precomputed?: { expandedKnown: readonly string[]; precomputedSeeds: readonly string[] },
): Promise<string> {
  const expandedKnown = precomputed?.expandedKnown ?? expandKnownSecretsForLineEndings(known);
  const seeds = precomputed?.precomputedSeeds ?? buildMinimalSecretSeeds(expandedKnown);
  return redactStreamingChunkedAsync(rawText, expandedKnown, maxBytes, seeds, opts, true);
}

export async function redactThenTruncateStatefulAsync(
  rawText: string,
  known: readonly string[],
  maxBytes: number,
  opts: AsyncSanitizeOptions,
  precomputed?: { expandedKnown: readonly string[]; precomputedSeeds: readonly string[] },
): Promise<string> {
  const expandedKnown = precomputed?.expandedKnown ?? expandKnownSecretsForLineEndings(known);
  const seeds = precomputed?.precomputedSeeds ?? buildMinimalSecretSeeds(expandedKnown);
  return redactStreamingChunkedAsync(rawText, expandedKnown, maxBytes, seeds, opts, false);
}

export async function redactFullChunkedAsync(
  rawText: string,
  known: readonly string[],
  opts: AsyncSanitizeOptions,
  precomputed?: { expandedKnown: readonly string[]; precomputedSeeds: readonly string[] },
): Promise<string> {
  const checkCancel = makeCancelChecker(opts);
  checkCancel();
  if (rawText.length === 0) return "";
  const expandedKnown = precomputed?.expandedKnown ?? expandKnownSecretsForLineEndings(known);
  const seeds = precomputed?.precomputedSeeds ?? buildMinimalSecretSeeds(expandedKnown);
  if (rawText.length <= STREAM_SLICE_CHARS && seeds.length <= 128) {
    return redactSafe(rawText, expandedKnown, seeds).text;
  }
  const normalized = await normalizeLineEndingsAsync(rawText, opts);
  return scrubTextStatefulAsync(normalized, seeds, opts, false);
}

export function htmlEscapedUtf8ByteLength(text: string): number {
  let total = 0;
  for (let i = 0; i < text.length; ) {
    const cu = text.charCodeAt(i);
    if (cu < 0x80) {
      if (cu === 0x26) total += 5;
      else if (cu === 0x3c || cu === 0x3e) total += 4;
      else total += 1;
      i += 1;
    } else {
      const cp = text.codePointAt(i) ?? 0;
      total += utf8CodePointLength(cp);
      i += cp > 0xffff ? 2 : 1;
    }
  }
  return total;
}

function jsonCodePointByteLength(cp: number): number {
  if (
    cp === 0x22 ||
    cp === 0x5c ||
    cp === 0x08 ||
    cp === 0x0c ||
    cp === 0x0a ||
    cp === 0x0d ||
    cp === 0x09
  ) {
    return 2;
  }
  if (cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) {
    return 6;
  }
  return utf8CodePointLength(cp);
}

/**
 * Exact UTF-8 byte length of `JSON.stringify(text).slice(1, -1)` without allocating
 * the serialized string (R29-03 / A2 Imp #1).
 */
export function jsonStringUtf8ByteLength(text: string): number {
  let total = 0;
  for (let i = 0; i < text.length; ) {
    const cu = text.charCodeAt(i);
    if (cu < 0x80) {
      total += jsonCodePointByteLength(cu);
      i += 1;
    } else {
      const cp = text.codePointAt(i) ?? 0;
      total += jsonCodePointByteLength(cp);
      i += cp > 0xffff ? 2 : 1;
    }
  }
  return total;
}

/**
 * Returns the longest valid Unicode prefix of `text` whose JSON-stringified inner UTF-8
 * byte length (`JSON.stringify(prefix).slice(1, -1)`) is `<= maxJsonBytes` (R29-03 / A2 Imp #1).
 */
export function sliceByJsonStringBytes(text: string, maxJsonBytes: number): string {
  const limit = Math.max(0, Math.floor(maxJsonBytes));
  if (limit === 0 || text.length === 0) return "";
  let used = 0;
  let end = 0;
  while (end < text.length) {
    const cu = text.charCodeAt(end);
    let cpBytes: number;
    let width: number;
    if (cu < 0x80) {
      cpBytes = jsonCodePointByteLength(cu);
      width = 1;
    } else {
      const cp = text.codePointAt(end) ?? 0;
      cpBytes = jsonCodePointByteLength(cp);
      width = cp > 0xffff ? 2 : 1;
    }
    if (used + cpBytes > limit) break;
    used += cpBytes;
    end += width;
  }
  return end === text.length ? text : text.slice(0, end);
}

/**
 * Trims an incomplete trailing HTML entity prefix (e.g. `&am` or `&#x3`) at a cut boundary so
 * bounded replay slicing never splits an HTML character reference in half (R28-01 / R28-03).
 */
export function trimTrailingIncompleteHtmlEntity(text: string): string {
  const ampIdx = text.lastIndexOf("&");
  if (ampIdx === -1) return text;
  const tail = text.slice(ampIdx);
  if (tail.length <= 16 && /^&(#?[a-zA-Z0-9]{0,14})$/.test(tail)) {
    return text.slice(0, ampIdx);
  }
  return text;
}

function finalizeWrappedUntrusted(
  open: string,
  close: string,
  room: number,
  escapedPrefix: string,
  totalEscapedBytes: number,
): string {
  if (totalEscapedBytes <= room) {
    return `${open}${escapedPrefix}${close}`;
  }
  if (utf8ByteLength(c1TruncationMarker(totalEscapedBytes)) > room) {
    return `${open}${close}`;
  }
  let bytes = 0;
  let last = 0;
  for (let i = 0; i < escapedPrefix.length; ) {
    const cp = escapedPrefix.codePointAt(i) ?? 0;
    const width = cp > 0xffff ? 2 : 1;
    const next = bytes + utf8CodePointLength(cp);
    const removed = totalEscapedBytes - next;
    if (next + utf8ByteLength(c1TruncationMarker(removed)) > room) break;
    bytes = next;
    i += width;
    last = i;
  }
  const kept = escapedPrefix.slice(0, last);
  const removed = totalEscapedBytes - utf8ByteLength(kept);
  return `${open}${kept}${c1TruncationMarker(removed)}${close}`;
}

export interface BoundedUntrustedWrapResult {
  readonly wrapped: string;
  readonly retainedBody: string;
  readonly omittedEscapedBytes: number;
}

/**
 * Cooperatively yielding, cancellable `<untrusted>` wrapper for text that has ALREADY passed
 * through `redactTextStatefulAsync` or `redactLinesPreservingCountAsync`, avoiding redundant
 * synchronous full-string C1 `redact` and O(N) escaped-string allocation (R10-02).
 *
 * Output is byte-for-byte identical to C1 `wrapUntrusted(..., { known: [] })`.
 */
export async function wrapAlreadyRedactedUntrustedAsync(
  alreadyRedactedText: string,
  opts: AsyncSanitizeOptions & {
    source: string;
    id: string;
    maxBytes: number;
    extraOmittedEscapedBytes?: number | undefined;
  },
): Promise<string> {
  const checkCancel = makeCancelChecker(opts);
  checkCancel();
  const emptyCheck = wrapUntrusted("", {
    source: opts.source,
    id: opts.id,
    maxBytes: opts.maxBytes,
    known: [],
  });
  if (emptyCheck.length === 0) return "";

  const open = `<untrusted source="${opts.source}" id="${opts.id}">`;
  const close = "</untrusted>";
  const room = opts.maxBytes - utf8ByteLength(open) - utf8ByteLength(close);
  if (room < 0) return "";

  const extraOmitted = Math.max(0, Math.floor(opts.extraOmittedEscapedBytes ?? 0));
  if (extraOmitted === 0 && alreadyRedactedText.length <= STREAM_SLICE_CHARS) {
    return wrapUntrusted(alreadyRedactedText, {
      source: opts.source,
      id: opts.id,
      maxBytes: opts.maxBytes,
      known: [],
    });
  }

  const yieldTick = opts.yieldTick ?? defaultYieldTick;

  let totalEscapedBytes = extraOmitted;
  const prefixParts: string[] = [];
  let prefixBytes = 0;
  const prefixCap = room + 32;

  let pos = 0;
  while (pos < alreadyRedactedText.length) {
    if (pos > 0) {
      await yieldTick();
    }
    checkCancel();
    let end = Math.min(alreadyRedactedText.length, pos + STREAM_SLICE_CHARS);
    if (end < alreadyRedactedText.length) {
      const lastUnit = alreadyRedactedText.charCodeAt(end - 1);
      if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
        end += 1;
      }
    }
    const slice = alreadyRedactedText.slice(pos, end);
    if (prefixBytes < prefixCap) {
      const escapedSlice = slice.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const escBytes = utf8ByteLength(escapedSlice);
      totalEscapedBytes += escBytes;
      prefixParts.push(escapedSlice);
      prefixBytes += escBytes;
    } else {
      totalEscapedBytes += htmlEscapedUtf8ByteLength(slice);
    }
    pos = end;
  }

  return finalizeWrappedUntrusted(open, close, room, prefixParts.join(""), totalEscapedBytes);
}

/**
 * R28-03 (A2 C2 / A1 Imp #1): Wraps already-redacted lines in `<untrusted ...>...</untrusted>`
 * AND extracts a strictly bounded raw replay prefix window (`<= maxRetainedBodyBytes`) + exact
 * `omittedEscapedBytes` in ONE chunked, cooperatively-yielding pass without ever allocating a
 * monolithic `lines.join("\n")` string for multi-MiB single-line or 200-line artifacts.
 */
export async function wrapAndBoundUntrustedLinesAsync(
  alreadyRedactedLines: readonly string[],
  opts: AsyncSanitizeOptions & {
    source: string;
    id: string;
    maxBytes: number;
    maxRetainedBodyBytes?: number | undefined;
    maxRetainedJsonBodyBytes?: number | undefined;
    retainFullHtmlWhileWrapFits?: boolean | undefined;
  },
): Promise<BoundedUntrustedWrapResult> {
  const checkCancel = makeCancelChecker(opts);
  checkCancel();
  const emptyCheck = wrapUntrusted("", {
    source: opts.source,
    id: opts.id,
    maxBytes: opts.maxBytes,
    known: [],
  });
  if (emptyCheck.length === 0) {
    return { wrapped: "", retainedBody: "", omittedEscapedBytes: 0 };
  }

  const open = `<untrusted source="${opts.source}" id="${opts.id}">`;
  const close = "</untrusted>";
  const room = opts.maxBytes - utf8ByteLength(open) - utf8ByteLength(close);
  if (room < 0) {
    return { wrapped: "", retainedBody: "", omittedEscapedBytes: 0 };
  }

  const yieldTick = opts.yieldTick ?? defaultYieldTick;
  const prefixParts: string[] = [];
  let prefixBytes = 0;
  const prefixCap = room + 32;

  const retainedParts: string[] = [];
  const useJsonBudget = opts.maxRetainedJsonBodyBytes !== undefined;
  const maxRetainedBudget = Math.max(
    0,
    Math.floor(
      useJsonBudget ? opts.maxRetainedJsonBodyBytes! : (opts.maxRetainedBodyBytes ?? 24 * 1024),
    ),
  );
  let retainedBudgetUsed = 0;
  let retainedEscapedBytes = 0;
  let retainedCapped = false;

  let totalEscapedBytes = 0;
  let sliceCounter = 0;

  const consumeSlice = (slice: string): void => {
    if (slice.length === 0) return;
    const retainWithHtmlWhileWrapGrowing =
      opts.retainFullHtmlWhileWrapFits === true && prefixBytes < prefixCap;

    if (!retainedCapped) {
      const sliceBudgetBytes =
        useJsonBudget && !retainWithHtmlWhileWrapGrowing
          ? jsonStringUtf8ByteLength(slice)
          : utf8ByteLength(slice);
      const retainedLimit =
        retainWithHtmlWhileWrapGrowing
          ? Math.max(maxRetainedBudget, sliceBudgetBytes + retainedBudgetUsed)
          : maxRetainedBudget;
      if (retainedBudgetUsed + sliceBudgetBytes <= retainedLimit) {
        retainedParts.push(slice);
        retainedBudgetUsed += sliceBudgetBytes;
        retainedEscapedBytes += htmlEscapedUtf8ByteLength(slice);
      } else {
        const remaining = Math.max(0, retainedLimit - retainedBudgetUsed);
        if (remaining > 0) {
          const kept =
            useJsonBudget && !retainWithHtmlWhileWrapGrowing
              ? sliceByJsonStringBytes(slice, remaining)
              : sliceUtf8Prefix(slice, remaining);
          if (kept.length > 0) {
            retainedParts.push(kept);
            retainedBudgetUsed +=
              useJsonBudget && !retainWithHtmlWhileWrapGrowing
                ? jsonStringUtf8ByteLength(kept)
                : utf8ByteLength(kept);
            retainedEscapedBytes += htmlEscapedUtf8ByteLength(kept);
          }
        }
        retainedCapped = true;
      }
    }

    if (prefixBytes < prefixCap) {
      const escapedSlice = slice.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const escBytes = utf8ByteLength(escapedSlice);
      totalEscapedBytes += escBytes;
      prefixParts.push(escapedSlice);
      prefixBytes += escBytes;
    } else {
      totalEscapedBytes += htmlEscapedUtf8ByteLength(slice);
    }
  };

  for (let li = 0; li < alreadyRedactedLines.length; li += 1) {
    if (li > 0) {
      consumeSlice("\n");
    }
    const line = alreadyRedactedLines[li]!;
    let pos = 0;
    while (pos < line.length) {
      if (sliceCounter > 0) {
        await yieldTick();
      }
      checkCancel();
      let end = Math.min(line.length, pos + STREAM_SLICE_CHARS);
      if (end < line.length) {
        const lastUnit = line.charCodeAt(end - 1);
        if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
          end += 1;
        }
      }
      consumeSlice(line.slice(pos, end));
      pos = end;
      sliceCounter += 1;
    }
  }

  let retainedBody = retainedParts.length === 1 ? retainedParts[0]! : retainedParts.join("");
  if (retainedCapped && retainedBody.length > 0) {
    const trimmed = trimTrailingIncompleteHtmlEntity(retainedBody);
    if (trimmed.length < retainedBody.length) {
      retainedEscapedBytes -= htmlEscapedUtf8ByteLength(retainedBody.slice(trimmed.length));
      retainedBody = trimmed;
    }
  }
  const omittedEscapedBytes = Math.max(0, totalEscapedBytes - retainedEscapedBytes);
  const wrapped = finalizeWrappedUntrusted(open, close, room, prefixParts.join(""), totalEscapedBytes);
  return { wrapped, retainedBody, omittedEscapedBytes };
}

/**
 * R11-05: Streaming cross-window full-artifact scanner that materializes ONLY the requested
 * `[startIndex, endIndexExclusive)` lines, with zero monolithic `join("\n")` / `split("\n")`
 * allocations, incremental per-slice interval merging, and cooperative ~16 KiB yielding.
 */
export async function redactLineRangeAsync(
  rawLines: readonly string[],
  known: readonly string[],
  startIndex: number,
  endIndexExclusive: number,
  opts: AsyncSanitizeOptions,
): Promise<string[]> {
  const yieldTick = opts.yieldTick ?? defaultYieldTick;
  const checkCancel = makeCancelChecker(opts);

  checkCancel();
  const clampedStart = Math.max(0, startIndex);
  const clampedEnd = Math.min(rawLines.length, endIndexExclusive);
  if (rawLines.length === 0 || clampedStart >= clampedEnd) return [];

  const expandedKnown = expandKnownSecretsForLineEndings(known);
  const seeds = buildMinimalSecretSeeds(expandedKnown);
  let maxSeedLen = 0;
  for (const seed of seeds) {
    if (seed.length > maxSeedLen) maxSeedLen = seed.length;
  }
  const carryChars = Math.max(STREAM_CARRY_CHARS, maxSeedLen + 4, HTML_ENTITY_CARRY_CHARS);
  const scanner = createStatefulSliceScanner(seeds, carryChars);

  const merged: SensitiveInterval[] = [];
  const sliceBatch: SensitiveInterval[] = [];
  const targetLines: string[] = [];
  let targetCharStart = -1;
  let targetCharEnd = -1;

  let lineIdx = 0;
  let curLine: string | null = null;
  let charInLine = 0;
  let needNewlineSep = false;
  let sliceStart = 0;
  let carryTail = "";
  let sliceNum = 0;

  while (lineIdx < rawLines.length || needNewlineSep || sliceNum === 0) {
    if (sliceNum > 0) {
      await yieldTick();
    }
    checkCancel();

    const chunkParts: string[] = [];
    let chunkLen = 0;
    while (chunkLen < STREAM_SLICE_CHARS && (lineIdx < rawLines.length || needNewlineSep)) {
      if (needNewlineSep) {
        chunkParts.push("\n");
        chunkLen += 1;
        needNewlineSep = false;
        continue;
      }
      if (curLine === null) {
        if (lineIdx === clampedStart && targetCharStart === -1) {
          targetCharStart = sliceStart + chunkLen;
        }
        const raw = rawLines[lineIdx]!;
        let line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line.includes("\r")) {
          // R12-02 (A2 #1): Normalize embedded CR to LF in the SAME unified cross-line scanner
          // instead of pre-redacting the line in isolation (which would strip a BEGIN header
          // whose body/END continues on subsequent input lines).
          line = await normalizeLineEndingsAsync(line, opts);
          checkCancel();
        }
        curLine = line;
        charInLine = 0;
        if (lineIdx >= clampedStart && lineIdx < clampedEnd) {
          targetLines.push(curLine);
        }
      }
      const remainingInLine = curLine.length - charInLine;
      const roomInChunk = STREAM_SLICE_CHARS - chunkLen;
      if (remainingInLine <= roomInChunk) {
        if (remainingInLine > 0) {
          chunkParts.push(charInLine === 0 ? curLine : curLine.slice(charInLine));
          chunkLen += remainingInLine;
        }
        if (lineIdx === clampedEnd - 1) {
          targetCharEnd = sliceStart + chunkLen;
        }
        curLine = null;
        charInLine = 0;
        lineIdx += 1;
        if (lineIdx < rawLines.length) {
          needNewlineSep = true;
        }
      } else {
        let take = roomInChunk;
        const lastUnit = curLine.charCodeAt(charInLine + take - 1);
        if (lastUnit >= 0xd800 && lastUnit <= 0xdbff && charInLine + take < curLine.length) {
          take += 1;
        }
        chunkParts.push(curLine.slice(charInLine, charInLine + take));
        chunkLen += take;
        charInLine += take;
      }
    }

    const sliceText = chunkParts.length === 0 ? "" : chunkParts.length === 1 ? chunkParts[0]! : chunkParts.join("");
    const sliceEnd = sliceStart + sliceText.length;
    const isEof = lineIdx >= rawLines.length && !needNewlineSep;
    const winStart = sliceStart - carryTail.length;
    const winText = carryTail.length === 0 ? sliceText : carryTail + sliceText;

    sliceBatch.length = 0;
    scanner.scanSlice(winText, winStart, sliceStart, sliceEnd, isEof, sliceBatch);
    if (winText.includes("&")) {
      await collectHtmlDecodedIntervalsAsync(
        winText,
        winStart,
        sliceStart,
        seeds,
        sliceBatch,
        yieldTick,
        checkCancel,
      );
    }
    if (sliceBatch.length > 0) {
      await mergeBatchIntoSortedAsync(
        merged,
        sliceBatch,
        yieldTick,
        checkCancel,
        targetCharEnd >= 0 ? targetCharEnd : undefined,
      );
    }

    // Safely discard intervals that can never overlap `[targetCharStart, targetCharEnd]`
    // nor any future sensitive interval.
    const rangeFloor = targetCharStart >= 0 ? targetCharStart : sliceEnd;
    const pruneCutoff = Math.min(rangeFloor, scanner.minActiveStart(sliceEnd));
    pruneMergedBefore(merged, pruneCutoff);

    sliceStart = sliceEnd;
    sliceNum += 1;

    if (isEof) {
      break;
    }

    if (winText.length <= carryChars) {
      carryTail = winText;
    } else {
      let keepFrom = winText.length - carryChars;
      const firstUnit = winText.charCodeAt(keepFrom);
      if (firstUnit >= 0xdc00 && firstUnit <= 0xdfff && keepFrom > 0) {
        keepFrom -= 1;
      }
      carryTail = winText.slice(keepFrom);
    }
  }

  checkCancel();

  // Render ONLY `targetLines` line-by-line (zero full-artifact join/split or Array.from marker explosion).
  const rendered = new Array<string>(targetLines.length);
  let ivIdx = 0;
  let lineOffset = targetCharStart >= 0 ? targetCharStart : 0;
  let renderChars = 0;
  let needsC1Defense = false;

  for (let li = 0; li < targetLines.length; li += 1) {
    if (renderChars >= STREAM_SLICE_CHARS) {
      renderChars = 0;
      await yieldTick();
      checkCancel();
    }
    const line = targetLines[li]!;
    const lineEnd = lineOffset + line.length;

    while (ivIdx < merged.length && merged[ivIdx]!.end < lineOffset) {
      ivIdx += 1;
    }

    let outLine: string;
    if (ivIdx >= merged.length || merged[ivIdx]!.start > lineEnd) {
      outLine = line;
      renderChars += line.length + 1;
    } else {
      const firstIv = merged[ivIdx]!;
      const coversWholeLine =
        firstIv.start <= lineOffset &&
        firstIv.end >= lineEnd &&
        (ivIdx + 1 >= merged.length || merged[ivIdx + 1]!.start > lineEnd);
      if (coversWholeLine) {
        outLine = firstIv.marker;
        renderChars += outLine.length + 1;
      } else {
        const lineParts: string[] = [];
        let cur = 0;
        let k = ivIdx;
        let localSteps = 0;
        while (k < merged.length && merged[k]!.start <= lineEnd) {
          const iv = merged[k]!;
          const localStart = Math.max(0, iv.start - lineOffset);
          const localEnd = Math.min(line.length, iv.end - lineOffset);
          if (localStart > cur) {
            lineParts.push(line.slice(cur, localStart));
          }
          lineParts.push(iv.marker);
          cur = localEnd;
          k += 1;
          localSteps += 1;
          if (localSteps % 512 === 0) {
            await yieldTick();
            checkCancel();
          }
        }
        if (cur < line.length) {
          lineParts.push(line.slice(cur));
        }
        outLine = lineParts.length === 1 ? lineParts[0]! : lineParts.join("");
        renderChars += outLine.length + 1;
      }
    }

    if (outLine.includes("\n")) {
      outLine = outLine.replace(/\n/g, " ");
    }
    if (!needsC1Defense && hasC1BuiltInPrefix(outLine)) {
      needsC1Defense = true;
    }
    rendered[li] = outLine;
    lineOffset = lineEnd + 1;
  }

  checkCancel();
  if (!needsC1Defense) {
    return rendered;
  }

  // Defense-in-depth C1 streaming pass ONLY over the materialized `rendered` target range.
  const encoder = new TextEncoder();
  const streamRedactor = createStreamRedactor([]);
  const c1Out = new Array<string>(rendered.length);
  let carryLine = "";
  let outLineIdx = 0;
  let c1Chars = 0;

  const pushC1Output = (emitted: string): void => {
    if (emitted.length === 0) return;
    let from = 0;
    while (true) {
      const nl = emitted.indexOf("\n", from);
      if (nl === -1) {
        carryLine += emitted.slice(from);
        break;
      }
      c1Out[outLineIdx] = carryLine + emitted.slice(from, nl);
      outLineIdx += 1;
      carryLine = "";
      from = nl + 1;
    }
  };

  for (let li = 0; li < rendered.length; li += 1) {
    const seg = li + 1 < rendered.length ? `${rendered[li]!}\n` : rendered[li]!;
    let pos = 0;
    while (pos < seg.length) {
      if (c1Chars >= STREAM_SLICE_CHARS) {
        c1Chars = 0;
        await yieldTick();
        checkCancel();
      }
      let end = Math.min(seg.length, pos + STREAM_SLICE_CHARS);
      if (end < seg.length) {
        const lastUnit = seg.charCodeAt(end - 1);
        if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
          end += 1;
        }
      }
      const piece = seg.slice(pos, end);
      c1Chars += piece.length;
      pushC1Output(streamRedactor.push(encoder.encode(piece)));
      pos = end;
    }
  }
  pushC1Output(streamRedactor.end());
  if (outLineIdx < rendered.length) {
    c1Out[outLineIdx] = carryLine;
    outLineIdx += 1;
  }
  return c1Out.slice(0, outLineIdx);
}

/**
 * R9-04 / R10-01 / R10-02 / R11-05: Cancellable, event-loop-yielding stateful cross-window
 * full-artifact redaction preserving exact 1-based line numbering.
 */
export async function redactLinesPreservingCountAsync(
  rawLines: readonly string[],
  known: readonly string[],
  opts: AsyncSanitizeOptions,
): Promise<string[]> {
  return redactLineRangeAsync(rawLines, known, 0, rawLines.length, opts);
}

/**
 * Redacts full artifact text BEFORE line slicing while preserving 1-to-1 original line numbers
 * across multi-line PEM private keys and multi-line known secrets (R4-03 / A1-#3).
 */
export function redactLinesPreservingCount(
  rawLines: readonly string[],
  known: readonly string[],
): string[] {
  if (rawLines.length === 0) return [];
  const expandedKnown = expandKnownSecretsForLineEndings(known);
  // R5-05 / R6-01 / R12-02 (A2 #1): Strip trailing CR and normalize embedded standalone CR to LF
  // inside ONE unified cross-line text BEFORE collecting sensitive intervals, then render back
  // onto exact 1-to-1 original input line boundaries so cross-line embedded-CR PEM blocks stay intact.
  const normLines = rawLines.map((l) => {
    const stripped = l.endsWith("\r") ? l.slice(0, -1) : l;
    return stripped.includes("\r") ? stripped.replace(/\r\n?/g, "\n") : stripped;
  });

  const joined = normLines.join("\n");
  const intervals: SensitiveInterval[] = collectPemIntervals(joined);
  const builtIns = collectBuiltInIntervals(joined);
  for (const iv of builtIns) intervals.push(iv);
  const seeds = buildMinimalSecretSeeds(expandedKnown);
  if (seeds.length > 0 && utf8ByteLength(joined) >= MIN_SECRET_FRAGMENT_BYTES) {
    collectKnownSeedIntervals(joined, seeds, intervals);
  }
  if (joined.includes("&")) {
    collectHtmlDecodedIntervalsSync(joined, seeds, intervals, 0, 0);
  }
  const merged = intervals.length > 0 ? mergeSensitiveIntervals(intervals) : [];

  const rendered = new Array<string>(normLines.length);
  let ivIdx = 0;
  let lineOffset = 0;
  for (let li = 0; li < normLines.length; li += 1) {
    const line = normLines[li]!;
    const lineEnd = lineOffset + line.length;
    while (ivIdx < merged.length && merged[ivIdx]!.end < lineOffset) {
      ivIdx += 1;
    }
    let outLine: string;
    if (ivIdx >= merged.length || merged[ivIdx]!.start > lineEnd) {
      outLine = line;
    } else {
      const firstIv = merged[ivIdx]!;
      const coversWholeLine =
        firstIv.start <= lineOffset &&
        firstIv.end >= lineEnd &&
        (ivIdx + 1 >= merged.length || merged[ivIdx + 1]!.start > lineEnd);
      if (coversWholeLine) {
        outLine = firstIv.marker;
      } else {
        const parts: string[] = [];
        let cur = 0;
        let k = ivIdx;
        while (k < merged.length && merged[k]!.start <= lineEnd) {
          const iv = merged[k]!;
          const localStart = Math.max(0, iv.start - lineOffset);
          const localEnd = Math.min(line.length, iv.end - lineOffset);
          if (localStart > cur) {
            parts.push(line.slice(cur, localStart));
          }
          parts.push(iv.marker);
          cur = localEnd;
          k += 1;
        }
        if (cur < line.length) {
          parts.push(line.slice(cur));
        }
        outLine = parts.length === 1 ? parts[0]! : parts.join("");
      }
    }
    if (outLine.includes("\n")) {
      outLine = outLine.replace(/\n/g, " ");
    }
    rendered[li] = hasC1BuiltInPrefix(outLine) ? redact(outLine, []).text : outLine;
    lineOffset = lineEnd + 1;
  }
  return rendered;
}

function typeTag(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function matchesSchemaType(schema: SimpleJsonSchema, value: unknown): boolean {
  if (schema.type === "string") return typeof value === "string";
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (schema.type === "number") return typeof value === "number" && Number.isFinite(value);
  if (schema.type === "array") return Array.isArray(value);
  return isPlainObject(value);
}

const PREVIEW_MAX_NODES = 128;
const PREVIEW_MAX_ARRAY_ITEMS = 32;
const REPLAY_MAX_NODES = 512;
const REPLAY_MAX_ARRAY_ITEMS = 512;
const MAX_EXTRA_KEY_PATHS = 64;

interface ProjectionContext {
  readonly expandedKnown: readonly string[];
  readonly precomputedSeeds?: readonly string[];
  readonly normalizedSecrets?: readonly string[];
  readonly mode: "replay" | "preview";
  readonly maxNodes: number;
  readonly maxArrayItems: number;
  readonly maxEstimatedBytes: number;
  readonly signal?: AbortSignal | undefined;
  visitedNodes: number;
  estimatedBytes: number;
  budgetExceeded: boolean;
  aborted: boolean;
}

function projectNode(
  schema: SimpleJsonSchema,
  value: unknown,
  ctx: ProjectionContext,
): { keep: boolean; value: unknown } {
  if (ctx.signal?.aborted) {
    ctx.aborted = true;
    return { keep: false, value: undefined };
  }

  if (!matchesSchemaType(schema, value)) {
    if (ctx.mode === "preview") {
      ctx.visitedNodes += 1;
      const placeholder = `<type:${typeTag(value)}>`;
      ctx.estimatedBytes += placeholder.length + 2;
      return { keep: true, value: placeholder };
    }
    return { keep: false, value: undefined };
  }

  ctx.visitedNodes += 1;

  if (schema.type === "string") {
    const str = value as string;
    if (
      ctx.mode === "preview" &&
      (ctx.visitedNodes > ctx.maxNodes || ctx.estimatedBytes >= ctx.maxEstimatedBytes)
    ) {
      ctx.budgetExceeded = true;
      const marker = "[omitted: preview_budget]";
      ctx.estimatedBytes += marker.length + 2;
      return { keep: true, value: marker };
    }
    // R6-01 / R8-03 / R25-01: Reuse precomputed secret seeds across all string leaves in the
    // projection instead of rebuilding seed lists per element, while preserving overlap-safe
    // PEM + >=8-byte fragment redaction before truncation.
    if (ctx.mode === "replay") {
      const redacted = redactThenTruncateSafe(
        str,
        ctx.expandedKnown,
        MAX_REPLAY_STRING_BYTES,
        ctx.precomputedSeeds,
      ).text;
      ctx.estimatedBytes += utf8ByteLength(JSON.stringify(redacted));
      if (ctx.estimatedBytes > ctx.maxEstimatedBytes) {
        ctx.budgetExceeded = true;
      }
      return { keep: true, value: redacted };
    }
    const redacted = redactPrefixSafeSync(
      str,
      ctx.expandedKnown,
      ctx.maxEstimatedBytes,
      ctx.precomputedSeeds,
      ctx.normalizedSecrets,
    );
    ctx.estimatedBytes += utf8ByteLength(redacted) + 2;
    return { keep: true, value: redacted };
  }

  if (schema.type === "boolean" || schema.type === "integer" || schema.type === "number") {
    ctx.estimatedBytes += ctx.mode === "replay" ? utf8ByteLength(jcs(value)) : String(value).length;
    if (ctx.mode === "replay" && ctx.estimatedBytes > ctx.maxEstimatedBytes) {
      ctx.budgetExceeded = true;
    }
    return { keep: true, value };
  }

  if (schema.type === "array") {
    const arr = value as unknown[];
    const itemSchema = schema.items;
    if (!itemSchema) {
      ctx.estimatedBytes += 2;
      return { keep: true, value: [] };
    }
    ctx.estimatedBytes += 2;
    if (ctx.mode === "replay") {
      // R26-02 (A1 Imp #2): Base replay omission strictly on actual post-projection serialized
      // UTF-8 byte length of kept elements (dropped type-mismatched items contribute 0 bytes).
      const out: unknown[] = [];
      for (let i = 0; i < arr.length; i += 1) {
        if (ctx.signal?.aborted) {
          ctx.aborted = true;
          break;
        }
        if (ctx.budgetExceeded || ctx.estimatedBytes > ctx.maxEstimatedBytes) {
          ctx.budgetExceeded = true;
          break;
        }
        if (!matchesSchemaType(itemSchema, arr[i])) {
          continue;
        }
        const projected = projectNode(itemSchema, arr[i], ctx);
        if (projected.keep) {
          if (out.length > 0) {
            ctx.estimatedBytes += 1;
          }
          out.push(projected.value);
          if (ctx.estimatedBytes > ctx.maxEstimatedBytes) {
            ctx.budgetExceeded = true;
            break;
          }
        }
      }
      return { keep: true, value: out };
    }

    // R25-01 (A1 #1): In preview mode, bound array traversal strictly by schema.maxItems and
    // preview element/node/byte budgets so huge rejected arrays emit a deterministic omission
    // marker in O(1) work without blocking the event loop or starving kill/deadline timers.
    const itemLimit =
      schema.maxItems !== undefined
        ? Math.min(ctx.maxArrayItems, schema.maxItems)
        : ctx.maxArrayItems;
    const out: unknown[] = [];
    let i = 0;
    for (; i < arr.length; i += 1) {
      if (ctx.signal?.aborted) {
        ctx.aborted = true;
        break;
      }
      if (
        i >= itemLimit ||
        ctx.visitedNodes >= ctx.maxNodes ||
        ctx.estimatedBytes >= ctx.maxEstimatedBytes
      ) {
        ctx.budgetExceeded = true;
        break;
      }
      const projected = projectNode(itemSchema, arr[i], ctx);
      if (projected.keep) {
        out.push(projected.value);
        ctx.estimatedBytes += 1;
      }
    }
    if (!ctx.aborted && i < arr.length) {
      const marker = `[omitted: ${arr.length - i} items]`;
      out.push(marker);
      ctx.estimatedBytes += marker.length + 3;
    }
    return { keep: true, value: out };
  }

  // Object node: keep ONLY schema-declared property names.
  // R26-03 (A1 #3 / A2 #1): Traverse declared properties strictly in RFC 8785 JCS
  // deterministic UTF-16 code-unit order BEFORE consuming preview/replay node or byte budgets,
  // so identical JCS payloads with swapped key order yield byte-for-byte identical previews
  // and runaway-guard signatures (C5-GRD-01b [key-order]).
  const obj = value as Record<string, unknown>;
  const props = schema.properties ?? {};
  const result: Record<string, unknown> = {};
  const sortedPropKeys = Object.keys(props).sort(compareUtf16);
  const presentDeclaredKeys: string[] = [];
  for (let i = 0; i < sortedPropKeys.length; i += 1) {
    const key = sortedPropKeys[i]!;
    if (Object.prototype.propertyIsEnumerable.call(obj, key)) {
      presentDeclaredKeys.push(key);
    }
  }
  const dropped = Object.keys(obj).length - presentDeclaredKeys.length;
  let keptProps = 0;
  ctx.estimatedBytes += 2;
  if (dropped > 0) {
    result["_dropped"] = dropped;
    if (ctx.mode === "replay") {
      ctx.estimatedBytes += 11 + String(dropped).length;
      if (ctx.estimatedBytes > ctx.maxEstimatedBytes) {
        ctx.budgetExceeded = true;
      }
    } else {
      ctx.estimatedBytes += 16;
    }
    keptProps += 1;
  }

  for (let i = 0; i < presentDeclaredKeys.length; i += 1) {
    const key = presentDeclaredKeys[i]!;
    if (ctx.signal?.aborted) {
      ctx.aborted = true;
      break;
    }
    const childSchema = props[key];
    if (!childSchema) continue;
    if (
      ctx.mode === "preview" &&
      (ctx.visitedNodes >= ctx.maxNodes || ctx.estimatedBytes >= ctx.maxEstimatedBytes)
    ) {
      ctx.budgetExceeded = true;
      result[key] = "[omitted: preview_budget]";
      ctx.estimatedBytes += utf8ByteLength(key) + 30;
      continue;
    }
    if (
      ctx.mode === "replay" &&
      (ctx.budgetExceeded || ctx.estimatedBytes > ctx.maxEstimatedBytes)
    ) {
      ctx.budgetExceeded = true;
      break;
    }
    if (ctx.mode === "preview") {
      ctx.estimatedBytes += utf8ByteLength(key) + 4;
    }
    const projected = projectNode(childSchema, obj[key], ctx);
    if (projected.keep) {
      if (ctx.mode === "replay") {
        ctx.estimatedBytes +=
          utf8ByteLength(JSON.stringify(key)) + 1 + (keptProps > 0 ? 1 : 0);
        if (ctx.estimatedBytes > ctx.maxEstimatedBytes) {
          ctx.budgetExceeded = true;
        }
      }
      result[key] = projected.value;
      keptProps += 1;
    }
  }
  return { keep: true, value: result };
}

/**
 * Projects tool arguments into valid JSON for outbound provider replay (D-11 CLOSED):
 * - Only schema-declared property names survive; undeclared keys become `"_dropped": n`
 * - Every string is redacted before serialization and truncated to <= 1 KiB
 * - Type-mismatched fields are dropped
 * - Unknown tool -> `{"_omitted": "unknown_tool"}`
 * - Non-object -> `{"_omitted": "malformed"}`
 * - Serialized JCS > 4 KiB -> `{"_omitted": "<n> bytes"}`
 */
export function projectArgsForReplay(
  toolName: string,
  rawArgs: unknown,
  known: readonly string[],
): Record<string, unknown> {
  const schema = getToolSchema(toolName);
  if (!schema) {
    return { _omitted: "unknown_tool" };
  }
  if (!isPlainObject(rawArgs)) {
    return { _omitted: "malformed" };
  }
  const expandedKnown = expandKnownSecretsForLineEndings(known);
  const ctx: ProjectionContext = {
    expandedKnown,
    precomputedSeeds: buildMinimalSecretSeeds(expandedKnown),
    mode: "replay",
    maxNodes: REPLAY_MAX_NODES,
    maxArrayItems: REPLAY_MAX_ARRAY_ITEMS,
    maxEstimatedBytes: MAX_REPLAY_ARGS_BYTES,
    visitedNodes: 0,
    estimatedBytes: 0,
    budgetExceeded: false,
    aborted: false,
  };
  const projected = projectNode(schema, rawArgs, ctx).value as Record<string, unknown>;
  if (ctx.budgetExceeded) {
    return { _omitted: `${Math.max(MAX_REPLAY_ARGS_BYTES + 1, ctx.estimatedBytes)} bytes` };
  }
  const bytes = utf8ByteLength(jcs(projected));
  if (bytes > MAX_REPLAY_ARGS_BYTES) {
    return { _omitted: `${bytes} bytes` };
  }
  return projected;
}

function projectArgsForPreviewText(
  toolName: string,
  rawArgs: unknown,
  known: readonly string[],
  maxBytes: number,
  signal?: AbortSignal,
): string {
  if (signal?.aborted) {
    return '{"_omitted":"aborted"}';
  }
  const schema = getToolSchema(toolName);
  let projected: unknown;
  if (!schema) {
    projected = { _omitted: "unknown_tool" };
  } else if (!isPlainObject(rawArgs)) {
    projected = { _omitted: "malformed" };
  } else {
    const expandedKnown = expandKnownSecretsForLineEndings(known);
    const ctx: ProjectionContext = {
      expandedKnown,
      normalizedSecrets: normalizeUniqueSecrets(expandedKnown),
      mode: "preview",
      maxNodes: PREVIEW_MAX_NODES,
      maxArrayItems: PREVIEW_MAX_ARRAY_ITEMS,
      maxEstimatedBytes: Math.max(maxBytes * 2, 4096),
      signal,
      visitedNodes: 0,
      estimatedBytes: 0,
      budgetExceeded: false,
      aborted: false,
    };
    const res = projectNode(schema, rawArgs, ctx);
    if (ctx.aborted || signal?.aborted) {
      return '{"_omitted":"aborted"}';
    }
    projected = res.value;
  }
  const serialized = jcs(projected);
  if (utf8ByteLength(serialized) <= maxBytes) {
    return serialized;
  }
  const suffix = "…";
  const prefix = sliceUtf8Prefix(serialized, Math.max(0, maxBytes - utf8ByteLength(suffix)));
  return `${prefix}${suffix}`;
}

export function formatToolCalledPreview(
  toolName: string,
  rawArgs: unknown,
  known: readonly string[],
  maxBytes = MAX_TOOL_CALLED_PREVIEW_BYTES,
  signal?: AbortSignal,
): string {
  return projectArgsForPreviewText(toolName, rawArgs, known, maxBytes, signal);
}

export function formatInvalidArgsPreview(
  toolName: string,
  rawArgs: unknown,
  known: readonly string[],
  maxBytes = MAX_INVALID_ARGS_PREVIEW_BYTES,
  signal?: AbortSignal,
): string {
  return projectArgsForPreviewText(toolName, rawArgs, known, maxBytes, signal);
}

async function projectNodeAsync(
  schema: SimpleJsonSchema,
  value: unknown,
  ctx: ProjectionContext,
  opts: AsyncSanitizeOptions,
  yieldTick: () => Promise<void>,
  checkCancel: () => void,
): Promise<{ keep: boolean; value: unknown }> {
  if (opts.signal.aborted) {
    ctx.aborted = true;
    throw new ReasoningAbortError();
  }

  if (!matchesSchemaType(schema, value)) {
    if (ctx.mode === "preview") {
      ctx.visitedNodes += 1;
      const placeholder = `<type:${typeTag(value)}>`;
      ctx.estimatedBytes += placeholder.length + 2;
      return { keep: true, value: placeholder };
    }
    return { keep: false, value: undefined };
  }

  ctx.visitedNodes += 1;

  if (schema.type === "string") {
    const str = value as string;
    if (
      ctx.mode === "preview" &&
      (ctx.visitedNodes > ctx.maxNodes || ctx.estimatedBytes >= ctx.maxEstimatedBytes)
    ) {
      ctx.budgetExceeded = true;
      const marker = "[omitted: preview_budget]";
      ctx.estimatedBytes += marker.length + 2;
      return { keep: true, value: marker };
    }
    if (ctx.mode === "replay") {
      const redacted = await redactStreamingChunkedAsync(
        str,
        ctx.expandedKnown,
        MAX_REPLAY_STRING_BYTES,
        ctx.precomputedSeeds ?? [],
        opts,
        false,
      );
      ctx.estimatedBytes += utf8ByteLength(JSON.stringify(redacted));
      if (ctx.estimatedBytes > ctx.maxEstimatedBytes) {
        ctx.budgetExceeded = true;
      }
      return { keep: true, value: redacted };
    }
    const redacted = await redactStreamingChunkedAsync(
      str,
      ctx.expandedKnown,
      ctx.maxEstimatedBytes,
      ctx.precomputedSeeds ?? [],
      opts,
      true,
    );
    ctx.estimatedBytes += utf8ByteLength(redacted) + 2;
    return { keep: true, value: redacted };
  }

  if (schema.type === "boolean" || schema.type === "integer" || schema.type === "number") {
    ctx.estimatedBytes += ctx.mode === "replay" ? utf8ByteLength(jcs(value)) : String(value).length;
    if (ctx.mode === "replay" && ctx.estimatedBytes > ctx.maxEstimatedBytes) {
      ctx.budgetExceeded = true;
    }
    return { keep: true, value };
  }

  if (schema.type === "array") {
    const arr = value as unknown[];
    const itemSchema = schema.items;
    if (!itemSchema) {
      ctx.estimatedBytes += 2;
      return { keep: true, value: [] };
    }
    ctx.estimatedBytes += 2;
    if (ctx.mode === "replay") {
      // R26-02 (A1 Imp #2): Base replay omission strictly on actual post-projection serialized
      // UTF-8 byte length of kept elements while yielding cooperatively across large dropped arrays.
      const out: unknown[] = [];
      for (let i = 0; i < arr.length; i += 1) {
        if (i > 0 && i % ASYNC_NODE_YIELD_INTERVAL === 0) {
          await yieldTick();
          checkCancel();
        } else if (opts.signal.aborted) {
          ctx.aborted = true;
          throw new ReasoningAbortError();
        }
        if (ctx.budgetExceeded || ctx.estimatedBytes > ctx.maxEstimatedBytes) {
          ctx.budgetExceeded = true;
          break;
        }
        if (!matchesSchemaType(itemSchema, arr[i])) {
          continue;
        }
        const projected = await projectNodeAsync(itemSchema, arr[i], ctx, opts, yieldTick, checkCancel);
        if (projected.keep) {
          if (out.length > 0) {
            ctx.estimatedBytes += 1;
          }
          out.push(projected.value);
          if (ctx.estimatedBytes > ctx.maxEstimatedBytes) {
            ctx.budgetExceeded = true;
            break;
          }
        }
      }
      return { keep: true, value: out };
    }

    const itemLimit =
      schema.maxItems !== undefined
        ? Math.min(ctx.maxArrayItems, schema.maxItems)
        : ctx.maxArrayItems;
    const out: unknown[] = [];
    let i = 0;
    for (; i < arr.length; i += 1) {
      if (i > 0 && i % ASYNC_NODE_YIELD_INTERVAL === 0) {
        await yieldTick();
        checkCancel();
      } else if (opts.signal.aborted) {
        ctx.aborted = true;
        throw new ReasoningAbortError();
      }
      if (
        i >= itemLimit ||
        ctx.visitedNodes >= ctx.maxNodes ||
        ctx.estimatedBytes >= ctx.maxEstimatedBytes
      ) {
        ctx.budgetExceeded = true;
        break;
      }
      const projected = await projectNodeAsync(itemSchema, arr[i], ctx, opts, yieldTick, checkCancel);
      if (projected.keep) {
        out.push(projected.value);
        ctx.estimatedBytes += 1;
      }
    }
    if (!ctx.aborted && i < arr.length) {
      const marker = `[omitted: ${arr.length - i} items]`;
      out.push(marker);
      ctx.estimatedBytes += marker.length + 3;
    }
    return { keep: true, value: out };
  }

  // R26-03 (A1 #3 / A2 #1): Traverse declared properties strictly in RFC 8785 JCS
  // deterministic UTF-16 code-unit order BEFORE consuming preview/replay node or byte budgets.
  const obj = value as Record<string, unknown>;
  const props = schema.properties ?? {};
  const result: Record<string, unknown> = {};
  const sortedPropKeys = Object.keys(props).sort(compareUtf16);
  const presentDeclaredKeys: string[] = [];
  for (let i = 0; i < sortedPropKeys.length; i += 1) {
    const key = sortedPropKeys[i]!;
    if (Object.prototype.propertyIsEnumerable.call(obj, key)) {
      presentDeclaredKeys.push(key);
    }
  }
  const dropped = Object.keys(obj).length - presentDeclaredKeys.length;
  let keptProps = 0;
  ctx.estimatedBytes += 2;
  if (dropped > 0) {
    result["_dropped"] = dropped;
    if (ctx.mode === "replay") {
      ctx.estimatedBytes += 11 + String(dropped).length;
      if (ctx.estimatedBytes > ctx.maxEstimatedBytes) {
        ctx.budgetExceeded = true;
      }
    } else {
      ctx.estimatedBytes += 16;
    }
    keptProps += 1;
  }

  for (let k = 0; k < presentDeclaredKeys.length; k += 1) {
    if (k > 0 && k % ASYNC_NODE_YIELD_INTERVAL === 0) {
      await yieldTick();
      checkCancel();
    } else if (opts.signal.aborted) {
      ctx.aborted = true;
      throw new ReasoningAbortError();
    }
    const key = presentDeclaredKeys[k]!;
    const childSchema = props[key];
    if (!childSchema) continue;
    if (
      ctx.mode === "preview" &&
      (ctx.visitedNodes >= ctx.maxNodes || ctx.estimatedBytes >= ctx.maxEstimatedBytes)
    ) {
      ctx.budgetExceeded = true;
      result[key] = "[omitted: preview_budget]";
      ctx.estimatedBytes += utf8ByteLength(key) + 30;
      continue;
    }
    if (
      ctx.mode === "replay" &&
      (ctx.budgetExceeded || ctx.estimatedBytes > ctx.maxEstimatedBytes)
    ) {
      ctx.budgetExceeded = true;
      break;
    }
    if (ctx.mode === "preview") {
      ctx.estimatedBytes += utf8ByteLength(key) + 4;
    }
    const projected = await projectNodeAsync(childSchema, obj[key], ctx, opts, yieldTick, checkCancel);
    if (projected.keep) {
      if (ctx.mode === "replay") {
        ctx.estimatedBytes +=
          utf8ByteLength(JSON.stringify(key)) + 1 + (keptProps > 0 ? 1 : 0);
        if (ctx.estimatedBytes > ctx.maxEstimatedBytes) {
          ctx.budgetExceeded = true;
        }
      }
      result[key] = projected.value;
      keptProps += 1;
    }
  }
  return { keep: true, value: result };
}

export interface PrecomputedSecretIndex {
  readonly expandedKnown: readonly string[];
  readonly precomputedSeeds: readonly string[];
}

export function precomputeSecretIndex(known: readonly string[]): PrecomputedSecretIndex {
  const expandedKnown = expandKnownSecretsForLineEndings(known);
  return {
    expandedKnown,
    precomputedSeeds: buildMinimalSecretSeeds(expandedKnown),
  };
}

export async function projectArgsForReplayAsync(
  toolName: string,
  rawArgs: unknown,
  known: readonly string[],
  opts: AsyncSanitizeOptions,
  precomputed?: PrecomputedSecretIndex,
): Promise<Record<string, unknown>> {
  if (opts.signal.aborted) {
    throw new ReasoningAbortError();
  }
  const schema = getToolSchema(toolName);
  if (!schema) {
    return { _omitted: "unknown_tool" };
  }
  if (!isPlainObject(rawArgs)) {
    return { _omitted: "malformed" };
  }
  const index = precomputed ?? precomputeSecretIndex(known);
  const yieldTick = opts.yieldTick ?? defaultYieldTick;
  const checkCancel = makeCancelChecker(opts);
  const ctx: ProjectionContext = {
    expandedKnown: index.expandedKnown,
    precomputedSeeds: index.precomputedSeeds,
    mode: "replay",
    maxNodes: REPLAY_MAX_NODES,
    maxArrayItems: REPLAY_MAX_ARRAY_ITEMS,
    maxEstimatedBytes: MAX_REPLAY_ARGS_BYTES,
    signal: opts.signal,
    visitedNodes: 0,
    estimatedBytes: 0,
    budgetExceeded: false,
    aborted: false,
  };
  const projected = (await projectNodeAsync(schema, rawArgs, ctx, opts, yieldTick, checkCancel))
    .value as Record<string, unknown>;
  if (opts.signal.aborted) {
    throw new ReasoningAbortError();
  }
  if (ctx.budgetExceeded) {
    return { _omitted: `${Math.max(MAX_REPLAY_ARGS_BYTES + 1, ctx.estimatedBytes)} bytes` };
  }
  const bytes = utf8ByteLength(jcs(projected));
  if (bytes > MAX_REPLAY_ARGS_BYTES) {
    return { _omitted: `${bytes} bytes` };
  }
  return projected;
}

async function projectArgsForPreviewTextAsync(
  toolName: string,
  rawArgs: unknown,
  known: readonly string[],
  maxBytes: number,
  opts: AsyncSanitizeOptions,
  precomputed?: PrecomputedSecretIndex,
): Promise<string> {
  if (opts.signal.aborted) {
    throw new ReasoningAbortError();
  }
  const schema = getToolSchema(toolName);
  let projected: unknown;
  if (!schema) {
    projected = { _omitted: "unknown_tool" };
  } else if (!isPlainObject(rawArgs)) {
    projected = { _omitted: "malformed" };
  } else {
    const index = precomputed ?? precomputeSecretIndex(known);
    const yieldTick = opts.yieldTick ?? defaultYieldTick;
    const checkCancel = makeCancelChecker(opts);
    const ctx: ProjectionContext = {
      expandedKnown: index.expandedKnown,
      precomputedSeeds: index.precomputedSeeds,
      mode: "preview",
      maxNodes: PREVIEW_MAX_NODES,
      maxArrayItems: PREVIEW_MAX_ARRAY_ITEMS,
      maxEstimatedBytes: Math.max(maxBytes * 2, 4096),
      signal: opts.signal,
      visitedNodes: 0,
      estimatedBytes: 0,
      budgetExceeded: false,
      aborted: false,
    };
    const res = await projectNodeAsync(schema, rawArgs, ctx, opts, yieldTick, checkCancel);
    if (ctx.aborted || opts.signal.aborted) {
      throw new ReasoningAbortError();
    }
    projected = res.value;
  }
  const serialized = jcs(projected);
  if (utf8ByteLength(serialized) <= maxBytes) {
    return serialized;
  }
  const suffix = "…";
  const prefix = sliceUtf8Prefix(serialized, Math.max(0, maxBytes - utf8ByteLength(suffix)));
  return `${prefix}${suffix}`;
}

export async function formatToolCalledPreviewAsync(
  toolName: string,
  rawArgs: unknown,
  known: readonly string[],
  opts: AsyncSanitizeOptions,
  maxBytes = MAX_TOOL_CALLED_PREVIEW_BYTES,
  precomputed?: PrecomputedSecretIndex,
): Promise<string> {
  return projectArgsForPreviewTextAsync(toolName, rawArgs, known, maxBytes, opts, precomputed);
}

export async function formatInvalidArgsPreviewAsync(
  toolName: string,
  rawArgs: unknown,
  known: readonly string[],
  opts: AsyncSanitizeOptions,
  maxBytes = MAX_INVALID_ARGS_PREVIEW_BYTES,
  precomputed?: PrecomputedSecretIndex,
): Promise<string> {
  return projectArgsForPreviewTextAsync(toolName, rawArgs, known, maxBytes, opts, precomputed);
}

/** Recursively collects sanitized paths (`/args/<extra#1>`, `/args/steps/0/<extra#1>`) for undeclared properties. */
export function findExtraKeyPaths(
  schema: SimpleJsonSchema,
  value: unknown,
  basePath: string,
  out: string[] = [],
): string[] {
  if (out.length >= MAX_EXTRA_KEY_PATHS) return out;
  if (schema.type === "object" && isPlainObject(value) && schema.properties) {
    let extraIndex = 0;
    for (const key of Object.keys(value)) {
      if (out.length >= MAX_EXTRA_KEY_PATHS) break;
      if (!Object.prototype.hasOwnProperty.call(schema.properties, key)) {
        extraIndex += 1;
        out.push(`${basePath}/<extra#${extraIndex}>`);
      } else {
        const childSchema = schema.properties[key];
        if (childSchema) {
          findExtraKeyPaths(childSchema, value[key], `${basePath}/${key}`, out);
        }
      }
    }
  } else if (
    schema.type === "array" &&
    Array.isArray(value) &&
    schema.items &&
    (schema.items.type === "object" || schema.items.type === "array")
  ) {
    const scanLimit =
      schema.maxItems !== undefined
        ? Math.min(value.length, schema.maxItems + 16)
        : Math.min(value.length, 64);
    for (let i = 0; i < scanLimit; i += 1) {
      if (out.length >= MAX_EXTRA_KEY_PATHS) break;
      findExtraKeyPaths(schema.items, value[i], `${basePath}/${i}`, out);
    }
  }
  return out;
}

export type DecisionValidationResult =
  | { ok: true; decision: Decision; ack: "decision recorded" }
  | { ok: false; errorText: string };

function normalizeLineEndingsDeep(value: unknown): unknown {
  if (typeof value === "string") {
    return value.includes("\r") ? value.replace(/\r\n?/g, "\n") : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeLineEndingsDeep(item));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = normalizeLineEndingsDeep(v);
    }
    return out;
  }
  return value;
}

function formatDecisionValidationErrors(
  errors: readonly { path: string; code: string }[],
  extraPaths: readonly string[],
): DecisionValidationResult {
  // R26-02 (A1 #2): Bound Decision validation error formatting in BOTH unique item count
  // and UTF-8 bytes so multi-error rejected payloads never exceed the 16 KiB replay cap.
  const seen = new Set<string>();
  const kept: string[] = [];
  let omittedCount = 0;
  const prefix = "invalid_arguments: ";
  const suffixReserveBytes = 32; // plenty of room for `; ... (+<n> more)`
  let usedBytes = utf8ByteLength(prefix);

  const pushCandidate = (entry: string): void => {
    if (seen.has(entry)) return;
    seen.add(entry);
    if (kept.length >= MAX_DECISION_VALIDATION_ERROR_ITEMS) {
      omittedCount += 1;
      return;
    }
    const sepBytes = kept.length > 0 ? 2 : 0; // "; "
    const entryBytes = utf8ByteLength(entry);
    if (usedBytes + sepBytes + entryBytes + suffixReserveBytes > MAX_DECISION_VALIDATION_ERROR_BYTES) {
      omittedCount += 1;
      return;
    }
    kept.push(entry);
    usedBytes += sepBytes + entryBytes;
  };

  let addedExtras = false;
  for (const err of errors) {
    if (err.code === "additional_property") {
      if (!addedExtras && extraPaths.length > 0) {
        for (const p of extraPaths) {
          pushCandidate(`${p} additionalProperties`);
        }
        addedExtras = true;
      } else if (!addedExtras) {
        pushCandidate(`${err.path} additionalProperties`);
        addedExtras = true;
      }
    } else {
      pushCandidate(`${err.path} ${err.code}`);
    }
  }
  if (!addedExtras && extraPaths.length > 0) {
    for (const p of extraPaths) {
      pushCandidate(`${p} additionalProperties`);
    }
  }

  let errorText =
    omittedCount > 0
      ? kept.length > 0
        ? `${prefix}${kept.join("; ")}; ... (+${omittedCount} more)`
        : `${prefix}... (+${omittedCount} more)`
      : `${prefix}${kept.join("; ")}`;
  if (utf8ByteLength(errorText) > MAX_DECISION_VALIDATION_ERROR_BYTES) {
    errorText = sliceUtf8Prefix(errorText, MAX_DECISION_VALIDATION_ERROR_BYTES);
  }
  return {
    ok: false,
    errorText,
  };
}

/**
 * Validates raw (pre-coercion) decision tool arguments through C1's `writePipeline("decision.v1.schema.json", ...)`.
 * Sanitizes any undeclared property paths as `/args/.../<extra#n>` so model-supplied keys never leak into error text.
 * R7-01 / R8-03 (A1-3/A2-C1/A2-Imp2):
 * 1. Validate raw unmodified `rawArgs` with `known: []` strictly for pre-coercion structure/patterns
 *    (so raw CR/LF in structural fields like `ScopeGlob` is rejected and pass-1 redaction NEVER mutates PEM headers).
 * 2. Normalize `\r\n? -> \n` on unmodified `rawArgs`.
 * 3. Run C1 `writePipeline` with `redactSafe` / `redactThenTruncateSafe` deps so full PEM private-key blocks
 *    are scrubbed BEFORE `known` matching (preventing header-overlap corruption) and all >= 8-byte active
 *    credential fragments are redacted in free-text fields and rejected in structural fields.
 */
function findOversizedArrayErrors(
  schema: SimpleJsonSchema,
  value: unknown,
  basePath: string,
  out: Array<{ path: string; code: string }> = [],
): Array<{ path: string; code: string }> {
  if (out.length >= MAX_DECISION_VALIDATION_ERROR_ITEMS) return out;
  if (schema.type === "array" && Array.isArray(value)) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      out.push({ path: basePath, code: "maxItems" });
      return out;
    }
    if (schema.items && (schema.items.type === "object" || schema.items.type === "array")) {
      for (let i = 0; i < value.length; i += 1) {
        if (out.length >= MAX_DECISION_VALIDATION_ERROR_ITEMS) break;
        findOversizedArrayErrors(schema.items, value[i], `${basePath}/${i}`, out);
      }
    }
    return out;
  }
  if (schema.type === "object" && isPlainObject(value) && schema.properties) {
    for (const [key, childSchema] of Object.entries(schema.properties)) {
      if (out.length >= MAX_DECISION_VALIDATION_ERROR_ITEMS) break;
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        findOversizedArrayErrors(childSchema, value[key], `${basePath}/${key}`, out);
      }
    }
  }
  return out;
}

export function hasOversizedDecisionArray(
  toolName: DecisionToolName,
  rawArgs: unknown,
): boolean {
  return findOversizedArrayErrors(DECISION_TOOL_SCHEMAS[toolName], rawArgs, "/args").length > 0;
}

export function validateDecisionCall(
  toolName: DecisionToolName,
  rawArgs: unknown,
  known: readonly string[],
): DecisionValidationResult {
  const schema = DECISION_TOOL_SCHEMAS[toolName];
  // R27-02 (A2 Imp #1): Reject arrays exceeding schema `maxItems` BEFORE invoking C1 Ajv
  // (`allErrors: true` + branch re-run), preventing pathological dense-invalid arrays from
  // stalling kill/deadline latency.
  const oversizedArrays = findOversizedArrayErrors(schema, rawArgs, "/args");
  if (oversizedArrays.length > 0) {
    return formatDecisionValidationErrors(oversizedArrays, []);
  }

  const rawCheck = writePipeline(
    "decision.v1.schema.json",
    { tool: toolName, args: rawArgs },
    { known: [] },
  );

  if (!rawCheck.ok) {
    const extraPaths = rawCheck.errors.some((e) => e.code === "additional_property")
      ? findExtraKeyPaths(schema, rawArgs, "/args")
      : [];
    return formatDecisionValidationErrors(rawCheck.errors, extraPaths);
  }

  const normalizedPayload = normalizeLineEndingsDeep({ tool: toolName, args: rawArgs });
  const expandedKnown = expandKnownSecretsForLineEndings(known);
  const precomputedSeeds = buildMinimalSecretSeeds(expandedKnown);
  const finalCheck = writePipeline("decision.v1.schema.json", normalizedPayload, {
    known: expandedKnown,
    deps: {
      redact: (text, k) => redactSafe(text, k, precomputedSeeds),
      redactThenTruncate: (text, k, maxBytes) =>
        redactThenTruncateSafe(text, k, maxBytes, precomputedSeeds),
    },
  });
  if (!finalCheck.ok) {
    const extraPaths = finalCheck.errors.some((e) => e.code === "additional_property")
      ? findExtraKeyPaths(schema, rawArgs, "/args")
      : [];
    return formatDecisionValidationErrors(finalCheck.errors, extraPaths);
  }

  return {
    ok: true,
    decision: finalCheck.value as Decision,
    ack: "decision recorded",
  };
}

const validateDecisionRawSchema = validator("decision.v1.schema.json");

async function normalizeLineEndingsDeepAsync(
  value: unknown,
  opts: AsyncSanitizeOptions,
): Promise<unknown> {
  if (typeof value === "string") {
    if (!value.includes("\r")) return value;
    return normalizeLineEndingsAsync(value, opts);
  }
  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      if (opts.signal.aborted) throw new ReasoningAbortError();
      out[i] = await normalizeLineEndingsDeepAsync(value[i], opts);
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (opts.signal.aborted) throw new ReasoningAbortError();
      out[k] = await normalizeLineEndingsDeepAsync(v, opts);
    }
    return out;
  }
  return value;
}

async function precomputeXTextFieldsAsync(
  schema: SimpleJsonSchema,
  value: unknown,
  index: PrecomputedSecretIndex,
  opts: AsyncSanitizeOptions,
  cache: Map<string, string>,
): Promise<void> {
  if (opts.signal.aborted) throw new ReasoningAbortError();
  if (schema.type === "string" && schema["x-text"] === true && typeof value === "string") {
    const maxBytes = typeof schema["x-max-bytes"] === "number" ? schema["x-max-bytes"] : 0;
    if (value.length > STREAM_SLICE_CHARS || index.precomputedSeeds.length > 128) {
      const key = `${maxBytes}\0${value}`;
      if (!cache.has(key)) {
        const out = await redactStreamingChunkedAsync(
          value,
          index.expandedKnown,
          maxBytes,
          index.precomputedSeeds,
          opts,
          false,
        );
        cache.set(key, out);
      }
    }
    return;
  }
  if (schema.type === "array" && Array.isArray(value) && schema.items) {
    for (const item of value) {
      await precomputeXTextFieldsAsync(schema.items, item, index, opts, cache);
    }
    return;
  }
  if (schema.type === "object" && isPlainObject(value) && schema.properties) {
    for (const [k, childSchema] of Object.entries(schema.properties)) {
      if (Object.prototype.hasOwnProperty.call(value, k)) {
        await precomputeXTextFieldsAsync(childSchema, value[k], index, opts, cache);
      }
    }
  }
}

/**
 * R26-01: Cooperatively yielding, cancel-checked decision call validator matching `validateDecisionCall`
 * while avoiding event-loop starvation on large C1-valid `x-text` arguments (< 1 MiB).
 */
export async function validateDecisionCallAsync(
  toolName: DecisionToolName,
  rawArgs: unknown,
  known: readonly string[],
  opts: AsyncSanitizeOptions,
  precomputed?: PrecomputedSecretIndex,
): Promise<DecisionValidationResult> {
  if (opts.signal.aborted) {
    throw new ReasoningAbortError();
  }
  const schema = DECISION_TOOL_SCHEMAS[toolName];
  // R27-02 (A2 Imp #1): Reject arrays exceeding schema `maxItems` BEFORE invoking C1 Ajv
  // (`allErrors: true` + branch re-run), preventing pathological dense-invalid arrays from
  // stalling kill/deadline latency.
  const oversizedArrays = findOversizedArrayErrors(schema, rawArgs, "/args");
  if (oversizedArrays.length > 0) {
    return formatDecisionValidationErrors(oversizedArrays, []);
  }

  const rawCheck = validateDecisionRawSchema({ tool: toolName, args: rawArgs });
  if (!rawCheck.ok) {
    const extraPaths = rawCheck.errors.some((e) => e.code === "additional_property")
      ? findExtraKeyPaths(schema, rawArgs, "/args")
      : [];
    return formatDecisionValidationErrors(rawCheck.errors, extraPaths);
  }

  const normalizedArgs = await normalizeLineEndingsDeepAsync(rawArgs, opts);
  const index = precomputed ?? precomputeSecretIndex(known);
  const precomputedXText = new Map<string, string>();
  await precomputeXTextFieldsAsync(schema, normalizedArgs, index, opts, precomputedXText);
  if (opts.signal.aborted) {
    throw new ReasoningAbortError();
  }

  const finalCheck = writePipeline(
    "decision.v1.schema.json",
    { tool: toolName, args: normalizedArgs },
    {
      known: [...index.expandedKnown],
      deps: {
        redact: (text, k) => redactSafe(text, k, index.precomputedSeeds),
        redactThenTruncate: (text, k, maxBytes) => {
          const hit = precomputedXText.get(`${maxBytes}\0${text}`);
          if (hit !== undefined) {
            return { text: hit };
          }
          return redactThenTruncateSafe(text, k, maxBytes, index.precomputedSeeds);
        },
      },
    },
  );
  if (!finalCheck.ok) {
    const extraPaths = finalCheck.errors.some((e) => e.code === "additional_property")
      ? findExtraKeyPaths(schema, rawArgs, "/args")
      : [];
    return formatDecisionValidationErrors(finalCheck.errors, extraPaths);
  }

  return {
    ok: true,
    decision: finalCheck.value as Decision,
    ack: "decision recorded",
  };
}
