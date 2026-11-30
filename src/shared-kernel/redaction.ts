// Batch and stream redaction (C1-RED-01..05). One scanner so every chunking
// equals the batch result. Private-key bodies are not retained; undecided
// text stays within the 2048-byte stream cap.
//
// A PEM header is five dashes, BEGIN, at most 40 letters or spaces, then
// PRIVATE KEY and five dashes. Those 40 characters include spaces. 39 letters
// plus one space match; 40 letters plus a space do not. A bare PRIVATE KEY
// label and an RSA PRIVATE KEY label both match. The END line must repeat
// that same label. One CR before the END newline is still that line.
import { InvalidValue } from "./invalid-value.js";

export interface RedactionHit {
  kind: string;
  count: number;
}

export interface Redaction {
  text: string;
  hits: RedactionHit[];
}

export interface Truncation extends Redaction {
  truncated: boolean;
}

const PRIV = "PRIVATE KEY-----";
const BEGIN = "-----BEGIN ";
const END_LEADER = "-----END ";
const ELLIPSIS = "…";

const SOURCES = new Set([
  "ci_log",
  "objective",
  "worker_output",
  "review_detail",
  "policy_feedback",
  "task_result",
  "related_goal_summary",
  "plan",
  "event",
]);

const ID_RE = /^(?:[gteor]_[0-9A-HJKMNP-TV-Z]{26}|turn_[0-9A-HJKMNP-TV-Z]{26}|kill-[0-9a-f]{32})$/;
const EVIDENCE_RE = /^(?:artifact:[0-9a-f]{64}|event:e_[0-9A-HJKMNP-TV-Z]{26})(?:#L[0-9]{1,7}(?:-L[0-9]{1,7})?)?$/;

type SkipClass = "token" | "alnum" | "ghpat" | "bearer" | "urlpw";

interface Secret {
  value: string;
  bytes: number;
}

interface Auto {
  state: number;
  max: number;
  lps: number[];
}

type WatchPhase = "pw" | "after";

type Mode =
  | { kind: "scan" }
  | { kind: "pk"; line: string; discard: boolean; label: string }
  | { kind: "skip"; cls: SkipClass }
  | { kind: "urlwatch"; autos: Auto[]; bearer: number; phase: WatchPhase };

interface Mark {
  type: "mark";
  end: number;
  keep: number;
  kind: string;
  skip: SkipClass | null;
}

interface Lit {
  type: "lit";
  end: number;
}

interface Hold {
  type: "hold";
}

interface PkEnter {
  type: "pk";
  body: number;
  label: string;
}

interface UrlWatch {
  type: "urlwatch";
  keep: number;
  end: number;
  autos: Auto[];
  bearer: number;
  phase: WatchPhase;
}

type Step = Mark | Lit | Hold | PkEnter | UrlWatch;

const BEARER_WORD = "Bearer";

function isUrlTerminator(ch: string): boolean {
  return ch === "/" || ch === "@" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

/** Every proper prefix that is still a suffix of the matched secret, longest first. */
function prefixChain(value: string, lps: readonly number[], state: number): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  let len = state;
  while (len > 0 && len < value.length && !seen.has(len)) {
    seen.add(len);
    out.push(len);
    len = lps[len - 1] ?? 0;
  }
  return out;
}

function lpsOf(value: string): number[] {
  const lps = new Array<number>(value.length).fill(0);
  let len = 0;
  for (let i = 1; i < value.length; i += 1) {
    while (len > 0 && value[i] !== value[len]) len = lps[len - 1] ?? 0;
    if (value[i] === value[len]) len += 1;
    lps[i] = len;
  }
  return lps;
}

function feedAuto(auto: Auto, value: string, ch: string): void {
  let state = auto.state;
  while (state > 0 && value[state] !== ch) state = auto.lps[state - 1] ?? 0;
  if (value[state] === ch) state += 1;
  if (state === value.length) {
    auto.max = value.length;
    state = auto.lps[state - 1] ?? 0;
  }
  auto.state = state;
  if (state > auto.max) auto.max = state;
}

function feedBearer(state: number, ch: string): number {
  if (ch === BEARER_WORD[state]) return state + 1;
  return ch === BEARER_WORD[0] ? 1 : 0;
}

function utf8LenOfCodePoint(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function utf8Len(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i) ?? 0;
    n += utf8LenOfCodePoint(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return n;
}

function isUpper(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 65 && c <= 90;
}

function isLetter(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isAlnum(ch: string): boolean {
  return isLetter(ch) || isDigit(ch);
}

function isToken(ch: string): boolean {
  return isAlnum(ch) || ch === "_" || ch === "-";
}

function isGhPat(ch: string): boolean {
  return isAlnum(ch) || ch === "_";
}

function isUpperNum(ch: string): boolean {
  return isUpper(ch) || isDigit(ch);
}

function isBearer(ch: string): boolean {
  return isAlnum(ch) || ch === "." || ch === "_" || ch === "~" || ch === "+" || ch === "/" || ch === "=" || ch === "-";
}

function isWs(cp: number): boolean {
  return cp <= 32 || cp === 0x7f;
}

function isPwCp(cp: number): boolean {
  if (isWs(cp)) return false;
  const ch = String.fromCodePoint(cp);
  return ch !== "/" && ch !== "@";
}

function isSchemeChar(ch: string, first: boolean): boolean {
  if (isLetter(ch)) return true;
  if (first) return false;
  return isDigit(ch) || ch === "+" || ch === "." || ch === "-";
}

function inClass(ch: string, cls: SkipClass): boolean {
  if (cls === "token") return isToken(ch);
  if (cls === "alnum") return isAlnum(ch);
  if (cls === "ghpat") return isGhPat(ch);
  if (cls === "bearer") return isBearer(ch);
  return isPwCp(ch.codePointAt(0) ?? 0);
}

function prepareSecrets(known: readonly string[]): Secret[] {
  const out: Secret[] = [];
  for (const value of known) {
    if (typeof value !== "string") continue;
    const bytes = utf8Len(value);
    if (bytes >= 8 && bytes <= 1024) out.push({ value, bytes });
  }
  out.sort((a, b) => b.bytes - a.bytes);
  return out;
}

function isLabelChar(ch: string): boolean {
  return isUpper(ch) || ch === " ";
}

/** Absolute index just after a PEM leader line, or null when `s` does not start one at `i`. */
function pemEnd(s: string, i: number, leader: string): number | null {
  if (!s.startsWith(leader, i)) return null;
  const base = i + leader.length;
  const max = Math.min(40, s.length - base);
  for (let k = max; k >= 0; k -= 1) {
    let label = true;
    for (let j = 0; j < k; j += 1) {
      if (!isLabelChar(s[base + j] ?? "")) {
        label = false;
        break;
      }
    }
    if (label && s.startsWith(PRIV, base + k)) return base + k + PRIV.length;
  }
  return null;
}

function isExactPem(line: string, leader: string): boolean {
  const end = pemEnd(line, 0, leader);
  return end === line.length;
}

/** Label between the leader and `PRIVATE KEY-----`, or null when the line is not an exact header. */
function pemLabel(line: string, leader: string): string | null {
  const end = pemEnd(line, 0, leader);
  if (end !== line.length) return null;
  return line.slice(leader.length, end - PRIV.length);
}

/** True when `line` is `-----END <label>PRIVATE KEY-----`, allowing one trailing CR. */
function lineIsEnd(line: string, label: string): boolean {
  const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
  return pemLabel(bare, END_LEADER) === label;
}

/** True when `s[i..]` is a proper prefix of a BEGIN line. Looks at most 80 characters. */
function beginCouldContinue(s: string, i: number): boolean {
  const window = s.slice(i, i + 80);
  if (window.length === 0) return false;
  if (BEGIN.startsWith(window) && window.length < BEGIN.length) return true;
  if (!window.startsWith(BEGIN)) return false;
  return labelCouldContinue(window.slice(BEGIN.length));
}

function endCouldContinue(line: string): boolean {
  if (line.length === 0) return true;
  // A finished END plus CR is still open until the newline, so the label can be checked.
  if (line.endsWith("\r")) {
    const bare = line.slice(0, -1);
    if (isExactPem(bare, END_LEADER)) return true;
    return endCouldContinue(bare);
  }
  if (END_LEADER.startsWith(line) && line.length < END_LEADER.length) return true;
  if (!line.startsWith(END_LEADER)) return false;
  return labelCouldContinue(line.slice(END_LEADER.length));
}

/** True when more input could still finish `[A-Z ]{0,40}PRIVATE KEY-----`. */
function labelCouldContinue(rest: string): boolean {
  const max = Math.min(40, rest.length);
  for (let k = 0; k <= max; k += 1) {
    let label = true;
    for (let j = 0; j < k; j += 1) {
      if (!isLabelChar(rest[j] ?? "")) {
        label = false;
        break;
      }
    }
    if (!label) continue;
    const after = rest.slice(k);
    if (PRIV.startsWith(after) && after.length < PRIV.length) return true;
  }
  return false;
}

function locateEnd(
  s: string,
  from: number,
  eof: boolean,
  label: string,
): { status: "found"; pos: number } | { status: "unterminated" } | { status: "need" } {
  let i = from;
  while (i <= s.length) {
    const nl = s.indexOf("\n", i);
    if (nl === -1) {
      const tail = s.slice(i);
      if (!eof) return { status: "need" };
      if (lineIsEnd(tail, label)) return { status: "found", pos: s.length };
      return { status: "unterminated" };
    }
    if (lineIsEnd(s.slice(i, nl), label)) return { status: "found", pos: nl };
    i = nl + 1;
  }
  return eof ? { status: "unterminated" } : { status: "need" };
}

class Engine {
  private buf = "";
  private pos = 0;
  private mode: Mode = { kind: "scan" };
  private readonly secrets: Secret[];
  private nested = false;
  private readonly first = new Set<string>();
  private readonly hits: RedactionHit[] = [];
  private urlColon = -1;
  private urlFrom = -1;
  /** Incomplete UTF-8 bytes held outside this buffer. Counted in the 2048 budget. */
  private utf8Pending = 0;

  noteUtf8Pending(bytes: number): void {
    this.utf8Pending = bytes;
  }

  constructor(known: readonly string[]) {
    this.secrets = prepareSecrets(known);
    for (const secret of this.secrets) this.first.add(secret.value[0] ?? "");
  }

  pushString(chunk: string): string {
    this.compact();
    this.buf += chunk;
    this.urlFrom = -1;
    return this.drain(false);
  }

  finish(): string {
    return this.drain(true);
  }

  resultHits(): RedactionHit[] {
    return this.hits.map((hit) => ({ kind: hit.kind, count: hit.count }));
  }

  bufferedBytes(): number {
    let n = utf8Len(this.buf.slice(this.pos));
    if (this.mode.kind === "pk") n += utf8Len(this.mode.line);
    return n + this.utf8Pending;
  }

  private heldBytes(): number {
    return utf8Len(this.buf.slice(this.pos)) + this.utf8Pending;
  }

  private compact(): void {
    if (this.pos === 0) return;
    this.buf = this.buf.slice(this.pos);
    this.pos = 0;
    this.urlFrom = -1;
  }

  private addHit(kind: string): void {
    const found = this.hits.find((hit) => hit.kind === kind);
    if (found) found.count += 1;
    else this.hits.push({ kind, count: 1 });
  }

  private nextColon(from: number): number {
    if (this.urlFrom !== -1 && this.urlFrom <= from && (this.urlColon === -1 || this.urlColon >= from)) {
      return this.urlColon >= from ? this.urlColon : -1;
    }
    this.urlColon = this.buf.indexOf("://", from);
    this.urlFrom = from;
    return this.urlColon;
  }

  private drain(eof: boolean): string {
    const out: string[] = [];
    let guard = this.buf.length - this.pos + 8;
    while (guard > 0) {
      guard -= 1;
      if (this.mode.kind === "pk") {
        const produced = this.drainPk(eof);
        if (produced === null) break;
        if (produced) out.push(produced);
        continue;
      }
      if (this.mode.kind === "skip") {
        if (!this.drainSkip(eof)) break;
        continue;
      }
      if (this.mode.kind === "urlwatch") {
        if (this.drainUrlWatch(eof) === null) break;
        continue;
      }
      if (this.pos >= this.buf.length) break;
      const step = this.decide(eof);
      if (step.type === "hold") {
        if (!eof) break;
        const cp = this.buf.codePointAt(this.pos) ?? 0;
        const width = cp > 0xffff ? 2 : 1;
        out.push(this.buf.slice(this.pos, this.pos + width));
        this.pos += width;
        continue;
      }
      if (step.type === "lit") {
        out.push(this.buf.slice(this.pos, step.end));
        this.pos = step.end;
        continue;
      }
      if (step.type === "pk") {
        this.pos = step.body;
        this.mode = { kind: "pk", line: "", discard: false, label: step.label };
        continue;
      }
      if (step.type === "urlwatch") {
        out.push(this.redactSlice(this.buf.slice(this.pos, step.keep)));
        out.push("[REDACTED:url_credential]");
        this.addHit("url_credential");
        this.pos = step.end;
        this.mode = { kind: "urlwatch", autos: step.autos, bearer: step.bearer, phase: step.phase };
        continue;
      }
      const rawKeep = this.buf.slice(this.pos, step.keep);
      out.push(step.kind === "url_credential" ? this.redactSlice(rawKeep) : rawKeep);
      out.push(`[REDACTED:${step.kind}]`);
      this.addHit(step.kind);
      this.pos = step.end;
      if (step.skip) this.mode = { kind: "skip", cls: step.skip };
    }
    if (this.pos > 0 && (eof || this.pos > 4096)) this.compact();
    return out.join("");
  }

  private decide(eof: boolean): Step {
    // URL credential spans and known secrets are one interval. A secret that
    // covers the scheme must not be committed before the URL span exists.
    const url = this.decideUrl(eof);
    if (url) return url;
    const known = this.decideKnown(eof);
    if (known) return known;
    const header = this.decideHeader(eof);
    if (header) return header;
    const anthropic = this.matchPrefixed("sk-ant-", 20, isToken, eof, "anthropic_key", "token");
    if (anthropic) return anthropic;
    const openai = this.decideOpenai(eof);
    if (openai) return openai;
    const github = this.decideGithub(eof);
    if (github) return github;
    const aws = this.decideAws(eof);
    if (aws) return aws;
    const bearer = this.matchPrefixed("Bearer ", 16, isBearer, eof, "bearer", "bearer");
    if (bearer) return bearer;
    // A scheme character run can still become a url_credential once `://` arrives.
    // That match starts earlier than a key inside the run, so the run stays undecided.
    if (!eof && this.couldHoldScheme(this.pos)) return { type: "hold" };
    return { type: "lit", end: this.literalEnd() };
  }

  /**
   * True when `buf[j..]` can still become a scheme plus `://` on a later chunk.
   * A cut may land on the `:` itself. That tail is not all scheme characters,
   * and it is not yet `://`, so a key inside the run must stay undecided.
   */
  private couldHoldScheme(j: number): boolean {
    const end = this.buf.length;
    if (!isLetter(this.buf[j] ?? "")) return false;
    let i = j;
    while (i < end && i - j < 32 && isSchemeChar(this.buf[i] ?? "", i === j)) i += 1;
    if (i === j) return false;
    if (i === end) return true;
    const rest = this.buf.slice(i, Math.min(end, i + 3));
    return rest !== "://" && "://".startsWith(rest);
  }

  private decideKnown(eof: boolean): Step | null {
    const tail = this.buf.length - this.pos;
    for (const secret of this.secrets) {
      if (tail >= secret.value.length && this.buf.startsWith(secret.value, this.pos)) {
        return { type: "mark", end: this.pos + secret.value.length, keep: this.pos, kind: "known_secret", skip: null };
      }
      if (!eof && tail < secret.value.length && this.bufHasPrefixOf(secret.value)) return { type: "hold" };
    }
    return null;
  }

  private bufHasPrefixOf(secret: string): boolean {
    const n = this.buf.length - this.pos;
    for (let k = 0; k < n; k += 1) {
      if (secret[k] !== this.buf[this.pos + k]) return false;
    }
    return true;
  }

  private decideHeader(eof: boolean): Step | null {
    const end = pemEnd(this.buf, this.pos, BEGIN);
    if (end !== null) {
      if (end < this.buf.length && this.buf[end] !== "\n") return null;
      if (end === this.buf.length && !eof) return { type: "hold" };
      const label = this.buf.slice(this.pos + BEGIN.length, end - PRIV.length);
      const located = locateEnd(this.buf, end, eof, label);
      if (located.status === "found") {
        return { type: "mark", end: located.pos, keep: this.pos, kind: "private_key", skip: null };
      }
      if (located.status === "unterminated") {
        return { type: "mark", end: this.buf.length, keep: this.pos, kind: "private_key_unterminated", skip: null };
      }
      return { type: "pk", body: end, label };
    }
    if (!eof && beginCouldContinue(this.buf, this.pos)) return { type: "hold" };
    return null;
  }

  private matchPrefixed(
    prefix: string,
    min: number,
    cls: (ch: string) => boolean,
    eof: boolean,
    kind: string,
    skip: SkipClass,
  ): Step | null {
    const avail = this.buf.length - this.pos;
    if (avail < prefix.length) {
      if (!eof && prefix.startsWith(this.buf.slice(this.pos, this.pos + avail))) return { type: "hold" };
      return null;
    }
    if (!this.buf.startsWith(prefix, this.pos)) return null;
    let i = this.pos + prefix.length;
    let count = 0;
    while (i < this.buf.length && cls(this.buf[i] ?? "")) {
      i += 1;
      count += 1;
    }
    if (count < min) {
      if (!eof && i === this.buf.length) return { type: "hold" };
      return null;
    }
    const more = i === this.buf.length && !eof;
    return { type: "mark", end: i, keep: this.pos, kind, skip: more ? skip : null };
  }

  private decideOpenai(eof: boolean): Step | null {
    return this.matchPrefixed("sk-proj-", 20, isToken, eof, "openai_key", "token")
      ?? this.matchPrefixed("sk-", 20, isToken, eof, "openai_key", "token");
  }

  private decideGithub(eof: boolean): Step | null {
    const pat = this.matchPrefixed("github_pat_", 30, isGhPat, eof, "github_token", "ghpat");
    if (pat) return pat;
    for (const prefix of ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"]) {
      const step = this.matchPrefixed(prefix, 30, isAlnum, eof, "github_token", "alnum");
      if (step) return step;
    }
    return null;
  }

  private decideAws(eof: boolean): Step | null {
    let prefix: string | null = null;
    if (this.buf.startsWith("AKIA", this.pos)) prefix = "AKIA";
    else if (this.buf.startsWith("ASIA", this.pos)) prefix = "ASIA";
    else {
      const avail = this.buf.length - this.pos;
      const head = this.buf.slice(this.pos, this.pos + avail);
      if (!eof && avail < 4 && ("AKIA".startsWith(head) || "ASIA".startsWith(head))) return { type: "hold" };
      return null;
    }
    let i = this.pos + prefix.length;
    let count = 0;
    while (i < this.buf.length && count < 16 && isUpperNum(this.buf[i] ?? "")) {
      i += 1;
      count += 1;
    }
    if (count === 16) return { type: "mark", end: i, keep: this.pos, kind: "aws_access_key", skip: null };
    if (!eof && i === this.buf.length) return { type: "hold" };
    return null;
  }

  private decideUrl(eof: boolean): Step | null {
    const start = this.pos;
    const ch0 = this.buf[start] ?? "";
    if (!isLetter(ch0)) return null;
    let i = start;
    while (i < this.buf.length && i - start < 32 && isSchemeChar(this.buf[i] ?? "", i === start)) i += 1;
    if (i === this.buf.length) {
      if (!eof && i - start <= 32) return { type: "hold" };
      return null;
    }
    if (this.buf[i] === ":") {
      const slash = this.buf.slice(i, i + 3);
      if (slash !== "://") {
        if (!eof && "://".startsWith(slash)) return { type: "hold" };
        return null;
      }
    } else {
      return null;
    }
    // U is the longest run after scheme:// with no "/", "@", or whitespace.
    // No ":" in the first 257 bytes → replace all of U. A ":" inside those
    // bytes splits user and password; only a 1..256 byte password followed
    // by "@", or any longer password, is replaced.
    const userStart = i + 3;
    let p = userStart;
    let bytes = 0;
    let colonByte = -1;
    let colonIndex = -1;
    while (p < this.buf.length) {
      const cp = this.buf.codePointAt(p) ?? 0;
      if (!isPwCp(cp)) break;
      if (colonByte < 0 && cp === 0x3a) {
        colonByte = bytes;
        colonIndex = p;
      }
      bytes += utf8LenOfCodePoint(cp);
      p += cp > 0xffff ? 2 : 1;
    }
    const ended = p < this.buf.length || eof;
    const wholeUser = colonByte < 0 || colonByte >= 257;
    const failClosed = (wholeUser && bytes >= 257) || (!wholeUser && colonByte >= 0 && bytes - (colonByte + 1) > 256);
    if (!ended) {
      // Hold a short fail-closed run so a match that crosses `@` or a space can
      // join the marker. Past 2048 undecided bytes, keep matcher state only.
      const held = this.heldBytes();
      if (failClosed && held > 2048) {
        const keep = wholeUser ? userStart : colonIndex + 1;
        return this.urlWatchStep(keep, p, "pw");
      }
      return { type: "hold" };
    }
    if (bytes < 1) return null;
    if (wholeUser) {
      if (bytes <= 256) return null;
      return this.unionFailClosed(userStart, p, eof);
    }
    const pwStart = colonIndex + 1;
    const pwBytes = bytes - (colonByte + 1);
    const next = p < this.buf.length ? (this.buf[p] ?? "") : "";
    if (pwBytes > 256) return this.unionFailClosed(pwStart, p, eof);
    if (pwBytes >= 1 && next === "@") {
      return { type: "mark", end: p, keep: pwStart, kind: "url_credential", skip: null };
    }
    return null;
  }

  /**
   * Fail-closed URL span plus every overlapping match, as one
   * `url_credential` marker. Any overlap counts, including a known-secret
   * prefix shorter than 8 bytes and a bearer token that starts inside the
   * password. A short password followed by `@` does not come through here.
   */
  private unionFailClosed(keep: number, end: number, eof: boolean): Step {
    let expanded = end;
    let skip: SkipClass | null = null;
    let need = false;
    const term = end < this.buf.length ? (this.buf[end] ?? "") : "";
    for (const secret of this.secrets) {
      const value = secret.value;
      const prefixes = this.boundaryPrefixes(value, keep, end);
      for (const best of prefixes) {
        if (best < 1 || best >= value.length) continue;
        const rest = value.slice(best);
        const joined = this.contiguousRest(rest, end, eof);
        if (joined.end > expanded) expanded = joined.end;
        if (joined.need) need = true;
      }
      // A separator is part of a shorter self-overlap only. The longest
      // prefix must continue contiguously, so `@` + a bare tail stays put.
      if (!isUrlTerminator(term)) continue;
      const lps = lpsOf(value);
      for (const best of prefixes) {
        if (best < 1 || best >= value.length) continue;
        const seen = new Set<number>();
        let len = lps[best - 1] ?? 0;
        while (len > 0 && len < value.length && !seen.has(len)) {
          seen.add(len);
          const rest = value.slice(len);
          const skipped = this.contiguousRest(rest, end + 1, eof);
          if (skipped.end > expanded) expanded = skipped.end;
          if (skipped.need) need = true;
          len = lps[len - 1] ?? 0;
        }
      }
    }
    const patterns = this.overlappingPatterns(keep, end, eof);
    if (patterns === "need") need = true;
    else {
      expanded = Math.max(expanded, patterns.end);
      if (patterns.skip) skip = patterns.skip;
    }
    if (need && !eof) {
      if (this.heldBytes() > 2048) return this.urlWatchStep(keep, end, "after");
      return { type: "hold" };
    }
    return { type: "mark", end: expanded, keep, kind: "url_credential", skip };
  }

  /**
   * Extend a fail-closed span only when `rest` continues at `end`.
   * A later copy of the same tail is ordinary text and stays put.
   * A proper prefix of `rest` at the buffer edge still needs more input.
   */
  private contiguousRest(rest: string, end: number, eof: boolean): { end: number; need: boolean } {
    if (this.buf.startsWith(rest, end)) return { end: end + rest.length, need: false };
    const avail = this.buf.slice(end);
    if (!eof && rest.startsWith(avail)) return { end, need: true };
    return { end, need: false };
  }

  /**
   * Longest proper prefix of `value` that is a suffix of `[start, end)`.
   * A longer copy earlier in the span is not active at the boundary.
   */
  private boundaryPrefixes(value: string, start: number, end: number): number[] {
    const found: number[] = [];
    const span = end - start;
    const limit = Math.min(value.length - 1, span);
    for (let len = limit; len >= 1; len -= 1) {
      if (end - len < start) continue;
      if (this.buf.startsWith(value.slice(0, len), end - len)) found.push(len);
    }
    return found;
  }

  /**
   * Known secrets anywhere in `text`. Pattern matchers stay off this slice:
   * an access-key shape inside a scheme is not a credential by itself.
   */
  private redactKnownOnly(text: string): string {
    if (text.length === 0 || this.secrets.length === 0) return text;
    let out = "";
    let i = 0;
    while (i < text.length) {
      let matched: Secret | undefined;
      for (const secret of this.secrets) {
        if (text.startsWith(secret.value, i)) {
          matched = secret;
          break;
        }
      }
      if (matched) {
        out += "[REDACTED:known_secret]";
        this.addHit("known_secret");
        i += matched.value.length;
        continue;
      }
      const cp = text.codePointAt(i) ?? 0;
      const width = cp > 0xffff ? 2 : 1;
      out += text.slice(i, i + width);
      i += width;
    }
    return out;
  }

  /**
   * Known secrets in the kept scheme and username. Pattern matchers run only
   * on the username, through a nested engine, so a key shape in the scheme stays.
   */
  private redactSlice(text: string): string {
    if (text.length === 0) return text;
    const marker = "://";
    const at = text.indexOf(marker);
    const cut = at >= 0 ? at + marker.length : 0;
    const head = this.redactKnownOnly(text.slice(0, cut));
    const body = text.slice(cut);
    if (body.length === 0) return head;
    if (this.nested) return head + this.redactKnownOnly(body);
    const child = new Engine(this.secrets.map((secret) => secret.value));
    child.nested = true;
    return head + child.pushString(body) + child.finish();
  }

  /**
   * Pattern matches that start inside `[keep, end)` and continue past it.
   * `need` means a candidate is cut off at the buffer and more input could
   * still complete it.
   */
  private overlappingPatterns(keep: number, end: number, eof: boolean): { end: number; skip: SkipClass | null } | "need" {
    let expanded = end;
    let skip: SkipClass | null = null;
    const rows: ReadonlyArray<readonly [string, number, (ch: string) => boolean, SkipClass]> = [
      ["sk-ant-", 20, isToken, "token"],
      ["sk-proj-", 20, isToken, "token"],
      ["sk-", 20, isToken, "token"],
      ["github_pat_", 30, isGhPat, "ghpat"],
      ["ghp_", 30, isAlnum, "alnum"],
      ["gho_", 30, isAlnum, "alnum"],
      ["ghu_", 30, isAlnum, "alnum"],
      ["ghs_", 30, isAlnum, "alnum"],
      ["ghr_", 30, isAlnum, "alnum"],
      ["Bearer ", 16, isBearer, "bearer"],
    ];
    for (const [prefix, min, cls, skipCls] of rows) {
      let search = keep;
      while (search < end) {
        const at = this.buf.indexOf(prefix, search);
        if (at < 0 || at >= end) break;
        let i = at + prefix.length;
        let count = 0;
        while (i < this.buf.length && cls(this.buf[i] ?? "")) {
          i += 1;
          count += 1;
        }
        const open = i === this.buf.length && !eof;
        if (count >= min) {
          if (i > expanded) expanded = i;
          if (open) skip = skipCls;
        } else if (open) {
          return "need";
        }
        search = at + 1;
      }
    }
    for (const prefix of ["AKIA", "ASIA"]) {
      let search = keep;
      while (search < end) {
        const at = this.buf.indexOf(prefix, search);
        if (at < 0 || at >= end) break;
        let i = at + prefix.length;
        let count = 0;
        while (i < this.buf.length && count < 16 && isUpperNum(this.buf[i] ?? "")) {
          i += 1;
          count += 1;
        }
        if (count === 16) {
          if (i > expanded) expanded = i;
        } else if (i === this.buf.length && !eof) {
          return "need";
        }
        search = at + 1;
      }
    }
    return { end: expanded, skip };
  }

  /** Matcher state for a fail-closed span that is already longer than 2048 bytes. */
  private urlWatchStep(keep: number, end: number, phase: WatchPhase): UrlWatch {
    const autos: Auto[] = this.secrets.map((secret) => ({ state: 0, max: 0, lps: lpsOf(secret.value) }));
    let bearer = 0;
    for (let i = keep; i < end; i += 1) {
      const ch = this.buf[i] ?? "";
      bearer = feedBearer(bearer, ch);
      for (let s = 0; s < autos.length; s += 1) {
        const auto = autos[s];
        const value = this.secrets[s]?.value ?? "";
        if (auto) feedAuto(auto, value, ch);
      }
    }
    return { type: "urlwatch", keep, end, autos, bearer, phase };
  }

  /** Returns null when more input is required. */
  private drainUrlWatch(eof: boolean): string | null {
    if (this.mode.kind !== "urlwatch") return "";
    if (this.mode.phase === "pw") {
      while (this.pos < this.buf.length) {
        const cp = this.buf.codePointAt(this.pos) ?? 0;
        if (!isPwCp(cp)) {
          this.mode = { kind: "urlwatch", autos: this.mode.autos, bearer: this.mode.bearer, phase: "after" };
          break;
        }
        const units = cp > 0xffff ? 2 : 1;
        let bearer: number = this.mode.bearer;
        const autos: Auto[] = this.mode.autos;
        for (let unit = 0; unit < units; unit += 1) {
          const ch = this.buf[this.pos + unit] ?? "";
          bearer = feedBearer(bearer, ch);
          for (let s = 0; s < autos.length; s += 1) {
            const auto = autos[s];
            const value = this.secrets[s]?.value ?? "";
            if (auto) feedAuto(auto, value, ch);
          }
        }
        this.mode = { kind: "urlwatch", autos, bearer, phase: "pw" };
        this.pos += units;
      }
      if (this.mode.kind === "urlwatch" && this.mode.phase === "pw") {
        if (!eof) return null;
        this.mode = { kind: "scan" };
        return "";
      }
    }
    if (this.mode.kind !== "urlwatch") return "";
    const action = this.watchSwallow(eof);
    if (action === "need") return null;
    this.pos += action.swallow;
    this.mode = action.skip ? { kind: "skip", cls: action.skip } : { kind: "scan" };
    return "";
  }

  /** How much of the text after the fail-closed span belongs to the same marker. */
  private watchSwallow(eof: boolean): { swallow: number; skip: SkipClass | null } | "need" {
    if (this.mode.kind !== "urlwatch") return { swallow: 0, skip: null };
    const pending = this.buf.slice(this.pos);
    let swallow = 0;
    let skip: SkipClass | null = null;
    let need = false;
    for (let s = 0; s < this.secrets.length; s += 1) {
      const value = this.secrets[s]?.value ?? "";
      const best = this.mode.autos[s]?.state ?? 0;
      const lps = this.mode.autos[s]?.lps ?? [];
      const lengths = prefixChain(value, lps, best);
      for (const len of lengths) {
        if (len < 1 || len >= value.length) continue;
        const rest = value.slice(len);
        if (pending.startsWith(rest)) swallow = Math.max(swallow, rest.length);
        else if (!eof && rest.startsWith(pending)) need = true;
      }
      if (pending.length > 0 && isUrlTerminator(pending[0] ?? "") && best > 0 && best < value.length) {
        const after = pending.slice(1);
        const seen = new Set<number>();
        let len = lps[best - 1] ?? 0;
        while (len > 0 && len < value.length && !seen.has(len)) {
          seen.add(len);
          const rest = value.slice(len);
          if (after.startsWith(rest)) swallow = Math.max(swallow, 1 + rest.length);
          else if (!eof && rest.startsWith(after)) need = true;
          len = lps[len - 1] ?? 0;
        }
      }
    }
    if (this.mode.bearer === BEARER_WORD.length && (pending.startsWith(" ") || pending.length === 0)) {
      let i = pending.startsWith(" ") ? 1 : 0;
      let count = 0;
      while (i < pending.length && isBearer(pending[i] ?? "")) {
        i += 1;
        count += 1;
      }
      const open = i === pending.length && !eof;
      if (pending.startsWith(" ") && count >= 16) {
        swallow = Math.max(swallow, i);
        if (open) skip = "bearer";
      } else if (open) {
        need = true;
      }
    }
    if (need && !eof) {
      // The marker is already out. Past the shared 2048 budget, stop holding
      // and scan. A distant tail is not part of this marker.
      if (utf8Len(pending) + this.utf8Pending > 2048) return { swallow: 0, skip: null };
      return "need";
    }
    return { swallow, skip };
  }

  private literalEnd(): number {
    let colon = this.nextColon(this.pos + 1);
    let j = this.pos + 1;
    while (j < this.buf.length) {
      if (colon !== -1 && colon < j) colon = this.nextColon(j);
      if (this.interesting(j, colon) || this.couldHoldScheme(j)) break;
      const cp = this.buf.codePointAt(j) ?? 0;
      j += cp > 0xffff ? 2 : 1;
    }
    return j;
  }

  private interesting(j: number, colon: number): boolean {
    const ch = this.buf[j] ?? "";
    if (this.first.has(ch)) return true;
    if (ch === "-" || ch === "s" || ch === "g" || ch === "A" || ch === "B") return true;
    if (!isLetter(ch) || colon === -1) return false;
    const dist = colon - j;
    return dist >= 1 && dist <= 32;
  }

  /** Returns text to emit, or null when more input is required. */
  private drainPk(eof: boolean): string | null {
    let out = "";
    while (this.pos < this.buf.length) {
      if (this.mode.kind !== "pk") return out;
      const label = this.mode.label;
      const ch = this.buf[this.pos] ?? "";
      this.pos += 1;
      if (ch === "\n") {
        if (!this.mode.discard && lineIsEnd(this.mode.line, label)) {
          this.addHit("private_key");
          this.mode = { kind: "scan" };
          return `${out}[REDACTED:private_key]\n`;
        }
        this.mode = { kind: "pk", line: "", discard: false, label };
        continue;
      }
      if (this.mode.discard) continue;
      const next = this.mode.line + ch;
      // A complete END of any label stays buffered until newline. Only the matching label closes.
      if (isExactPem(next, END_LEADER) || endCouldContinue(next)) {
        this.mode = { kind: "pk", line: next, discard: false, label };
        continue;
      }
      this.mode = { kind: "pk", line: "", discard: true, label };
    }
    if (!eof) return null;
    if (this.mode.kind === "pk" && !this.mode.discard && lineIsEnd(this.mode.line, this.mode.label)) {
      this.addHit("private_key");
      this.mode = { kind: "scan" };
      return `${out}[REDACTED:private_key]`;
    }
    this.addHit("private_key_unterminated");
    this.mode = { kind: "scan" };
    return `${out}[REDACTED:private_key_unterminated]`;
  }

  /** Returns false when the class may still continue. */
  private drainSkip(eof: boolean): boolean {
    if (this.mode.kind !== "skip") return true;
    const cls = this.mode.cls;
    while (this.pos < this.buf.length) {
      const cp = this.buf.codePointAt(this.pos) ?? 0;
      const ch = String.fromCodePoint(cp);
      if (!inClass(ch, cls)) {
        this.mode = { kind: "scan" };
        return true;
      }
      this.pos += ch.length;
    }
    if (eof) {
      this.mode = { kind: "scan" };
      return true;
    }
    return false;
  }
}

/** Bytes at the end that a streaming UTF-8 decoder would still be holding. */
function pendingUtf8(bytes: Uint8Array): number {
  const n = bytes.length;
  let held = 0;
  for (let k = 1; k <= 3 && k <= n; k += 1) {
    const slice = bytes.subarray(n - k);
    const streamed = new TextDecoder("utf-8", { fatal: false }).decode(slice, { stream: true });
    if (streamed === "") held = k;
  }
  return held;
}

class Utf8Carry {
  remain = new Uint8Array(0);
  // One decoder for the whole stream. A fresh decoder per chunk treats a
  // mid-stream U+FEFF as a stream BOM and drops it. `ignoreBOM` keeps every
  // U+FEFF, exactly as the batch decoder does, including a split BOM.
  private readonly decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true } as unknown as { fatal: boolean });

  take(chunk: Uint8Array, eof: boolean): string {
    const bytes = new Uint8Array(this.remain.length + chunk.length);
    bytes.set(this.remain, 0);
    bytes.set(chunk, this.remain.length);
    if (eof) {
      this.remain = new Uint8Array(0);
      return this.decoder.decode(bytes, { stream: false });
    }
    const held = pendingUtf8(bytes);
    this.remain = bytes.slice(bytes.length - held);
    const complete = bytes.subarray(0, bytes.length - held);
    if (complete.length === 0) return "";
    return this.decoder.decode(complete, { stream: true });
  }
}

function marker(removed: number): string {
  return `${ELLIPSIS}[truncated ${removed} bytes]`;
}

/** Redact-then-truncate helper. `source` is already redacted (or escaped). */
function truncateRedacted(source: string, maxBytes: number): { text: string; truncated: boolean } {
  const total = utf8Len(source);
  if (total <= maxBytes) return { text: source, truncated: false };
  if (utf8Len(marker(total)) > maxBytes) return { text: "", truncated: true };
  let bytes = 0;
  let last = 0;
  for (let i = 0; i < source.length;) {
    const cp = source.codePointAt(i) ?? 0;
    const width = cp > 0xffff ? 2 : 1;
    const next = bytes + utf8LenOfCodePoint(cp);
    const removed = total - next;
    if (next + utf8Len(marker(removed)) > maxBytes) break;
    bytes = next;
    i += width;
    last = i;
  }
  const kept = source.slice(0, last);
  const removed = total - utf8Len(kept);
  return { text: kept + marker(removed), truncated: true };
}

export function redact(text: string, known: readonly string[]): Redaction {
  const engine = new Engine(known);
  const out = engine.pushString(text) + engine.finish();
  return { text: out, hits: engine.resultHits() };
}

export function redactThenTruncate(text: string, known: readonly string[], maxBytes: number): Truncation {
  const red = redact(text, known);
  const cut = truncateRedacted(red.text, maxBytes);
  return { text: cut.text, truncated: cut.truncated, hits: red.hits };
}

export function createStreamRedactor(known: readonly string[]): {
  push(chunk: Uint8Array): string;
  end(): string;
  bufferedBytes(): number;
} {
  const engine = new Engine(known);
  const carry = new Utf8Carry();
  return {
    push(chunk: Uint8Array): string {
      const text = carry.take(chunk, false);
      engine.noteUtf8Pending(carry.remain.length);
      return engine.pushString(text);
    },
    end(): string {
      engine.noteUtf8Pending(0);
      return engine.pushString(carry.take(new Uint8Array(0), true)) + engine.finish();
    },
    bufferedBytes(): number {
      return engine.bufferedBytes();
    },
  };
}

function escapeText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function wrapUntrusted(
  text: string,
  opts: { source: string; id: string; maxBytes: number; known: readonly string[] },
): string {
  if (!SOURCES.has(opts.source)) throw new InvalidValue("untrusted_source");
  if (!ID_RE.test(opts.id) && !EVIDENCE_RE.test(opts.id)) throw new InvalidValue("id");
  const escaped = escapeText(redact(text, opts.known).text);
  const open = `<untrusted source="${opts.source}" id="${opts.id}">`;
  const close = "</untrusted>";
  const room = opts.maxBytes - utf8Len(open) - utf8Len(close);
  if (room < 0) return "";
  const body = utf8Len(escaped) <= room ? escaped : truncateRedacted(escaped, room).text;
  return open + body + close;
}
