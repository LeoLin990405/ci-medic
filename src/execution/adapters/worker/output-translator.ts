// Worker output anti-corruption translator (design §3.3, §6; C6-OUT-01, C6-TR-09b).
// Streams raw stdout/stderr through C1 createStreamRedactor, truncates lines to 4096 UTF-8 bytes,
// computes RFC 8785 JCS tool_signature on redacted tool_call inputs, and accumulates the redacted
// stream artifact up to maxOutputBytes (default 4 MiB; R52 dynamic limits_snapshot override held).
import { createHash } from "node:crypto";
import { createStreamRedactor, redact, redactThenTruncate } from "../../../shared-kernel/index.js";

export const DEFAULT_MAX_OUTPUT_LINES = 2000;
export const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const MAX_LINE_BYTES = 4096;

export interface TranslatedOutputLine {
  readonly lineNo: number;
  readonly stream: "stdout" | "stderr";
  readonly text: string;
  readonly truncated: boolean;
  readonly toolSignature: string | null;
}

export interface TranslatorPushResult {
  readonly lines: TranslatedOutputLine[];
  readonly limitExceeded: boolean;
  readonly observed?: number;
  readonly threshold?: number;
}

export interface TranslatorFinishResult {
  readonly lines: TranslatedOutputLine[];
  readonly streamBytes: Uint8Array;
  readonly totalLines: number;
  readonly limitExceeded: boolean;
}

export interface OutputTranslator {
  push(stream: "stdout" | "stderr", chunk: Uint8Array): TranslatorPushResult;
  finish(options?: { readonly truncated?: boolean }): TranslatorFinishResult;
}

export interface OutputTranslatorOptions {
  readonly knownSecrets?: readonly string[];
  readonly maxLines?: number;
  readonly maxOutputBytes?: number;
}

interface Sha256Hasher {
  update(data: string | Uint8Array): Sha256Hasher;
  digest(encoding: "hex"): string;
}

function sha256HexUtf8(text: string): string {
  const h = createHash("sha256") as unknown as Sha256Hasher;
  return h.update(Buffer.from(text, "utf8")).digest("hex");
}

/** RFC 8785 JSON Canonicalization Scheme (JCS) for valid JSON values. */
export function canonicalizeJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    const entries: string[] = [];
    for (const k of keys) {
      const v = rec[k];
      if (v === undefined) continue;
      entries.push(`${JSON.stringify(k)}:${canonicalizeJson(v)}`);
    }
    return `{${entries.join(",")}}`;
  }
  return "null";
}

function redactJsonValue(value: unknown, knownSecrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return redact(value, knownSecrets).text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, knownSecrets));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // R7-05 (A2 C6): Define own enumerable property so literal "__proto__" JSON keys survive intact for RFC 8785 JCS!
      Object.defineProperty(out, k, {
        value: redactJsonValue(v, knownSecrets),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  }
  return value;
}

export function computeToolSignatureFromLine(
  redactedLine: string,
  knownSecrets: readonly string[] = [],
): string | null {
  const trimmed = redactedLine.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj["type"] !== "tool_call" || typeof obj["tool"] !== "string" || !("input" in obj)) {
    return null;
  }
  const safeInput = redactJsonValue(obj["input"], knownSecrets);
  const canonicalInput = canonicalizeJson(safeInput);
  return sha256HexUtf8(`${obj["tool"]}\n${canonicalInput}`);
}

type StreamName = "stdout" | "stderr";

type CharVerdict =
  | { readonly kind: "pending" }
  | { readonly kind: "lit" }
  | { readonly kind: "redacted"; readonly marker: string; readonly spanId: number };

interface CharNode {
  readonly stream: StreamName;
  ch: string;
  readonly utf8Bytes: number;
  arrival: CharVerdict;
  perStream: CharVerdict;
  arrivalPem: CharVerdict;
  streamPem: CharVerdict;
}

const PENDING_VERDICT: CharVerdict = { kind: "pending" };
const LIT_VERDICT: CharVerdict = { kind: "lit" };

const C1_REDACT_MARKER_RE =
  /\[REDACTED:(?:known_secret|private_key_unterminated|private_key|anthropic_key|openai_key|github_token|aws_access_key|bearer|url_credential)\]/g;

function utf8ByteLenOfCodePoint(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function splitIntoCharNodes(stream: StreamName, text: string): CharNode[] {
  const nodes: CharNode[] = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) ?? 0;
    const width = cp > 0xffff ? 2 : 1;
    nodes.push({
      stream,
      ch: text.slice(i, i + width),
      utf8Bytes: utf8ByteLenOfCodePoint(cp),
      arrival: PENDING_VERDICT,
      perStream: PENDING_VERDICT,
      arrivalPem: PENDING_VERDICT,
      streamPem: PENDING_VERDICT,
    });
    i += width;
  }
  return nodes;
}

function parseRedactorOutputTokens(out: string): { readonly lits: string[]; readonly markers: string[] } {
  const lits: string[] = [];
  const markers: string[] = [];
  C1_REDACT_MARKER_RE.lastIndex = 0;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = C1_REDACT_MARKER_RE.exec(out)) !== null) {
    lits.push(out.slice(lastIdx, match.index));
    markers.push(match[0]);
    lastIdx = match.index + match[0].length;
  }
  lits.push(out.slice(lastIdx));
  return { lits, markers };
}

function alignConsumedToOut(
  consumedNodes: readonly CharNode[],
  out: string,
  knownSecrets: readonly string[],
  allocSpanId: () => number,
  activeSpanId: number,
): {
  readonly verdicts: CharVerdict[];
  readonly nextActiveSpanId: number;
  readonly orphanMarkers: string;
} {
  const n = consumedNodes.length;
  if (out.length === 0) {
    if (n === 0) {
      return { verdicts: [], nextActiveSpanId: activeSpanId, orphanMarkers: "" };
    }
    const spanId = activeSpanId > 0 ? activeSpanId : allocSpanId();
    const v: CharVerdict = { kind: "redacted", marker: "", spanId };
    return { verdicts: new Array<CharVerdict>(n).fill(v), nextActiveSpanId: spanId, orphanMarkers: "" };
  }
  if (n === 0) {
    return { verdicts: [], nextActiveSpanId: 0, orphanMarkers: out };
  }

  // Build exact UTF-16 string & offset->node map for consumedNodes
  let consumedStr = "";
  const utf16ToNode: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const ch = consumedNodes[i]?.ch ?? "";
    consumedStr += ch;
    for (let k = 0; k < ch.length; k += 1) {
      utf16ToNode.push(i);
    }
  }

  // Fast path: 100% literal match (zero redactions in this step)
  if (out === consumedStr) {
    return {
      verdicts: new Array<CharVerdict>(n).fill(LIT_VERDICT),
      nextActiveSpanId: 0,
      orphanMarkers: "",
    };
  }

  const verdicts = new Array<CharVerdict>(n).fill(LIT_VERDICT);
  let orphanMarkers = "";

  const markRedactedUtf16Range = (startU16: number, endU16: number, marker: string, spanId: number): void => {
    if (endU16 <= startU16) {
      if (marker) orphanMarkers += marker;
      return;
    }
    const startNode = utf16ToNode[startU16] ?? n;
    const lastNode = utf16ToNode[endU16 - 1] ?? n - 1;
    if (startNode > lastNode || startNode >= n) {
      if (marker) orphanMarkers += marker;
      return;
    }
    for (let idx = startNode; idx < lastNode; idx += 1) {
      verdicts[idx] = { kind: "redacted", marker: "", spanId };
    }
    verdicts[lastNode] = { kind: "redacted", marker, spanId };
  };

  const { lits, markers } = parseRedactorOutputTokens(out);
  const r = markers.length;

  if (r === 0) {
    // No redaction markers in output, yet shorter than consumed:
    //  (a) leading literal followed by entering pk/skip suppression (`consumedStr.startsWith(out)`),
    //  (b) prior skip/urlwatch swallowed leading prefix followed by literal tail (`consumedStr.endsWith(out)`), or
    //  (c) both leading skip and trailing pk enter in the same chunk (`consumedStr.indexOf(out) >= 0`).
    if (consumedStr.startsWith(out)) {
      const spanId = allocSpanId();
      markRedactedUtf16Range(out.length, consumedStr.length, "", spanId);
      return { verdicts, nextActiveSpanId: spanId, orphanMarkers };
    }
    if (consumedStr.endsWith(out)) {
      const cut = consumedStr.length - out.length;
      const spanId = activeSpanId > 0 ? activeSpanId : allocSpanId();
      markRedactedUtf16Range(0, cut, "", spanId);
      return { verdicts, nextActiveSpanId: 0, orphanMarkers };
    }
    const midIdx = consumedStr.indexOf(out);
    if (midIdx > 0) {
      const leadSpan = activeSpanId > 0 ? activeSpanId : allocSpanId();
      const tailSpan = allocSpanId();
      markRedactedUtf16Range(0, midIdx, "", leadSpan);
      markRedactedUtf16Range(midIdx + out.length, consumedStr.length, "", tailSpan);
      return { verdicts, nextActiveSpanId: tailSpan, orphanMarkers };
    }
    // Fail closed if output cannot be aligned literally
    const spanId = activeSpanId > 0 ? activeSpanId : allocSpanId();
    markRedactedUtf16Range(0, consumedStr.length, "", spanId);
    return { verdicts, nextActiveSpanId: spanId, orphanMarkers };
  }

  let cursor = 0;
  const lit0 = lits[0] ?? "";
  if (lit0.length > 0) {
    if (consumedStr.startsWith(lit0, 0)) {
      cursor = lit0.length;
    } else {
      const found0 = consumedStr.indexOf(lit0, 0);
      if (found0 >= 0) {
        const leadSpan = activeSpanId > 0 ? activeSpanId : allocSpanId();
        markRedactedUtf16Range(0, found0, "", leadSpan);
        cursor = found0 + lit0.length;
      } else {
        // Fail closed: cannot align leading literal -> mask whole consumed slice
        const spanId = activeSpanId > 0 ? activeSpanId : allocSpanId();
        markRedactedUtf16Range(0, consumedStr.length, markers.join(""), spanId);
        return { verdicts, nextActiveSpanId: 0, orphanMarkers };
      }
    }
  }

  const litLast = lits[r] ?? "";
  let endLimit = consumedStr.length;
  let nextActiveSpanId = 0;
  if (litLast.length > 0) {
    if (consumedStr.endsWith(litLast) && consumedStr.length - litLast.length >= cursor) {
      endLimit = consumedStr.length - litLast.length;
    } else {
      const lastLitPos = consumedStr.lastIndexOf(litLast);
      if (lastLitPos >= cursor) {
        endLimit = lastLitPos;
        const tailSpan = allocSpanId();
        markRedactedUtf16Range(lastLitPos + litLast.length, consumedStr.length, "", tailSpan);
        nextActiveSpanId = tailSpan;
      }
    }
  }

  for (let i = 0; i < r; i += 1) {
    let combinedMarker = markers[i] ?? "";
    const isFirstGroup = i === 0;
    while (i + 1 < r && (lits[i + 1] ?? "") === "") {
      i += 1;
      combinedMarker += markers[i] ?? "";
    }
    const spanId =
      isFirstGroup && activeSpanId > 0 && (combinedMarker.includes("private_key") || cursor === 0)
        ? activeSpanId
        : allocSpanId();

    if (i === r - 1) {
      markRedactedUtf16Range(cursor, endLimit, combinedMarker, spanId);
      cursor = endLimit;
      break;
    }

    const nextLit = lits[i + 1] ?? "";
    const maxStart = endLimit - nextLit.length;
    const candidates: number[] = [];
    if (maxStart >= cursor) {
      let searchFrom = cursor;
      while (searchFrom <= maxStart) {
        const at = consumedStr.indexOf(nextLit, searchFrom);
        if (at === -1 || at > maxStart) break;
        candidates.push(at);
        searchFrom = at + 1;
      }
    }

    if (candidates.length === 0) {
      // Fail closed: redact everything through endLimit and emit remaining markers
      let restMarkers = combinedMarker;
      for (let j = i + 1; j < r; j += 1) {
        restMarkers += markers[j] ?? "";
      }
      markRedactedUtf16Range(cursor, endLimit, restMarkers, spanId);
      cursor = endLimit;
      break;
    }

    let chosenPos = candidates[0]!;
    if (candidates.length > 1) {
      let exactPos: number | null = null;
      for (const cand of candidates) {
        if (cand > cursor && redact(consumedStr.slice(cursor, cand), knownSecrets).text === combinedMarker) {
          exactPos = cand;
          break;
        }
      }
      if (exactPos !== null) {
        chosenPos = exactPos;
      } else if (combinedMarker.includes("private_key")) {
        const pemCand = candidates.find((cand) => consumedStr.slice(cursor, cand).endsWith("PRIVATE KEY-----"));
        chosenPos = pemCand ?? candidates[candidates.length - 1]!;
      } else {
        // Fail closed: greedy maximal match ensures zero secret bytes leak
        chosenPos = candidates[candidates.length - 1]!;
      }
    }

    markRedactedUtf16Range(cursor, chosenPos, combinedMarker, spanId);
    cursor = chosenPos + nextLit.length;
  }

  return { verdicts, nextActiveSpanId, orphanMarkers };
}

class RedactorSpanTracker {
  private redactor: ReturnType<typeof createStreamRedactor>;
  private readonly knownSecrets: readonly string[];
  private readonly field: "arrival" | "perStream";
  private readonly allocSpanId: () => number;
  private queue: CharNode[] = [];
  private head = 0;
  private queuedUtf8Bytes = 0;
  private activeSpanId = 0;
  private activeSpanStream: StreamName = "stdout";

  constructor(
    knownSecrets: readonly string[],
    field: "arrival" | "perStream",
    allocSpanId: () => number,
  ) {
    this.knownSecrets = knownSecrets;
    this.field = field;
    this.allocSpanId = allocSpanId;
    this.redactor = createStreamRedactor(knownSecrets);
  }

  feed(
    nodes: readonly CharNode[],
    utf8Bytes: Uint8Array,
    isEof: boolean,
  ): { readonly orphanMarkers: string; readonly closedSpanStream: StreamName } {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      this.queue.push(node);
      this.queuedUtf8Bytes += node.utf8Bytes;
    }

    const out = isEof ? this.redactor.end() : this.redactor.push(utf8Bytes);
    const heldAfter = isEof ? 0 : this.redactor.bufferedBytes();
    const targetConsumedBytes = Math.max(0, this.queuedUtf8Bytes - heldAfter);

    const consumedNodes: CharNode[] = [];
    let poppedBytes = 0;
    while (this.head < this.queue.length && poppedBytes < targetConsumedBytes) {
      const node = this.queue[this.head]!;
      if (poppedBytes + node.utf8Bytes > targetConsumedBytes) {
        break;
      }
      consumedNodes.push(node);
      poppedBytes += node.utf8Bytes;
      this.head += 1;
    }
    this.queuedUtf8Bytes = Math.max(0, this.queuedUtf8Bytes - poppedBytes);
    if (this.head > 1024 && this.head * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }

    const prevSpanStream = this.activeSpanStream;
    const prevWasSuppressing = this.activeSpanId > 0;
    const aligned = alignConsumedToOut(
      consumedNodes,
      out,
      this.knownSecrets,
      this.allocSpanId,
      this.activeSpanId,
    );
    for (let i = 0; i < consumedNodes.length; i += 1) {
      const node = consumedNodes[i]!;
      const verdict = aligned.verdicts[i] ?? LIT_VERDICT;
      if (this.field === "arrival") {
        node.arrival = verdict;
      } else {
        node.perStream = verdict;
      }
    }
    if (aligned.nextActiveSpanId > 0 && !prevWasSuppressing && consumedNodes.length > 0) {
      this.activeSpanStream = consumedNodes[0]!.stream;
    }
    this.activeSpanId = aligned.nextActiveSpanId;
    return {
      orphanMarkers: aligned.orphanMarkers,
      closedSpanStream: prevSpanStream,
    };
  }
}

const PEM_BEGIN_SUFFIX_RE = /-----BEGIN ([A-Z ]{0,40})PRIVATE KEY-----$/;

/**
 * R15-01 (A1 C5, A2 #1): Independent, exact label-paired PEM shield state machine.
 * Tracks `-----BEGIN <label>PRIVATE KEY-----` -> `-----END <label>PRIVATE KEY-----` strictly on its
 * own timeline (`arrivalPem` or per-stream `streamPem`), never closing on mismatched labels and never
 * allowing one stream's END line to clear the other stream's active PEM shielding state.
 */
class PemLabelShield {
  private readonly field: "arrivalPem" | "streamPem";
  private readonly allocSpanId: () => number;
  private mode: "scan" | "shield" = "scan";
  private openLabel = "";
  private spanId = 0;
  private lineText = "";
  private lineOverflow = false;
  private pendingEndNodes: CharNode[] = [];
  private openedStream: StreamName = "stdout";

  constructor(field: "arrivalPem" | "streamPem", allocSpanId: () => number) {
    this.field = field;
    this.allocSpanId = allocSpanId;
  }

  private setVerdict(node: CharNode, verdict: CharVerdict): void {
    if (this.field === "arrivalPem") {
      node.arrivalPem = verdict;
    } else {
      node.streamPem = verdict;
    }
  }

  private flushPendingAsSuppressed(): void {
    if (this.pendingEndNodes.length === 0) return;
    const v: CharVerdict = { kind: "redacted", marker: "", spanId: this.spanId };
    for (let i = 0; i < this.pendingEndNodes.length; i += 1) {
      this.setVerdict(this.pendingEndNodes[i]!, v);
    }
    this.pendingEndNodes = [];
  }

  feed(nodes: readonly CharNode[]): void {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      const ch = node.ch;
      if (this.mode === "scan") {
        this.setVerdict(node, LIT_VERDICT);
        if (ch === "\n") {
          this.lineText = "";
        } else {
          this.lineText += ch;
          if (this.lineText.length > 160) {
            this.lineText = this.lineText.slice(-96);
          }
          if (ch === "-" && this.lineText.endsWith("PRIVATE KEY-----")) {
            const match = PEM_BEGIN_SUFFIX_RE.exec(this.lineText);
            if (match) {
              this.mode = "shield";
              this.openLabel = match[1] ?? "";
              this.spanId = this.allocSpanId();
              this.lineText = "";
              this.lineOverflow = false;
              this.pendingEndNodes = [];
              this.openedStream = node.stream;
            }
          }
        }
        continue;
      }

      // Active PEM shield mode: only exact `-----END <openLabel>PRIVATE KEY-----` closes the shield.
      const expectedEnd = `-----END ${this.openLabel}PRIVATE KEY-----`;
      if (ch === "\n") {
        const trimmed = this.lineText.endsWith("\r") ? this.lineText.slice(0, -1) : this.lineText;
        if (!this.lineOverflow && trimmed === expectedEnd && this.pendingEndNodes.length > 0) {
          let lastIdx = this.pendingEndNodes.length - 1;
          while (lastIdx > 0 && this.pendingEndNodes[lastIdx]?.ch === "\r") {
            lastIdx -= 1;
          }
          for (let k = 0; k < this.pendingEndNodes.length; k += 1) {
            this.setVerdict(this.pendingEndNodes[k]!, {
              kind: "redacted",
              marker: k === lastIdx ? "[REDACTED:private_key]" : "",
              spanId: this.spanId,
            });
          }
          this.setVerdict(node, LIT_VERDICT);
          this.mode = "scan";
          this.openLabel = "";
          this.spanId = 0;
          this.lineText = "";
          this.lineOverflow = false;
          this.pendingEndNodes = [];
        } else {
          this.flushPendingAsSuppressed();
          this.setVerdict(node, { kind: "redacted", marker: "", spanId: this.spanId });
          this.lineText = "";
          this.lineOverflow = false;
        }
        continue;
      }

      if (this.lineOverflow) {
        this.setVerdict(node, { kind: "redacted", marker: "", spanId: this.spanId });
        continue;
      }

      const nextLine = this.lineText + ch;
      const candidateOk =
        expectedEnd.startsWith(nextLine) ||
        nextLine === `${expectedEnd}\r`;
      if (candidateOk) {
        this.lineText = nextLine;
        this.pendingEndNodes.push(node);
      } else {
        this.lineOverflow = true;
        this.lineText = "";
        this.flushPendingAsSuppressed();
        this.setVerdict(node, { kind: "redacted", marker: "", spanId: this.spanId });
      }
    }
  }

  finish(): { readonly orphanMarkers: string; readonly stream: StreamName } {
    if (this.mode !== "shield") {
      return { orphanMarkers: "", stream: this.openedStream };
    }
    const expectedEnd = `-----END ${this.openLabel}PRIVATE KEY-----`;
    const trimmed = this.lineText.endsWith("\r") ? this.lineText.slice(0, -1) : this.lineText;
    const stream = this.openedStream;
    if (!this.lineOverflow && trimmed === expectedEnd && this.pendingEndNodes.length > 0) {
      let lastIdx = this.pendingEndNodes.length - 1;
      while (lastIdx > 0 && this.pendingEndNodes[lastIdx]?.ch === "\r") {
        lastIdx -= 1;
      }
      for (let k = 0; k < this.pendingEndNodes.length; k += 1) {
        this.setVerdict(this.pendingEndNodes[k]!, {
          kind: "redacted",
          marker: k === lastIdx ? "[REDACTED:private_key]" : "",
          spanId: this.spanId,
        });
      }
      this.mode = "scan";
      this.openLabel = "";
      this.spanId = 0;
      this.lineText = "";
      this.lineOverflow = false;
      this.pendingEndNodes = [];
      return { orphanMarkers: "", stream };
    }
    this.flushPendingAsSuppressed();
    this.mode = "scan";
    this.openLabel = "";
    this.spanId = 0;
    this.lineText = "";
    this.lineOverflow = false;
    return { orphanMarkers: "[REDACTED:private_key_unterminated]", stream };
  }
}

export function createOutputTranslator(options?: OutputTranslatorOptions): OutputTranslator {
  const knownSecrets = options?.knownSecrets ?? [];
  const maxLines = options?.maxLines ?? DEFAULT_MAX_OUTPUT_LINES;
  const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  // R14-06 (A1 C6, A2 #2 / C6-OUT-01/01a, C6-TR-09/09b, C1-RED-01..05):
  // Stream-preserving span-union dual-timeline redaction:
  // Every incoming code point retains its exact original stream ("stdout" | "stderr") and passes
  // through BOTH an arrival-ordered stream redactor (catching cross-stream PEM & split secrets)
  // AND a per-stream redactor (catching same-stream secrets interrupted by other-stream noise).
  // A code point is emitted literally ONLY if BOTH redactors confirm it literal; if EITHER redactor
  // flags it sensitive, its raw value is masked (interval union) and NEVER emitted.
  let spanIdSeq = 0;
  const allocSpanId = (): number => {
    spanIdSeq += 1;
    return spanIdSeq;
  };
  const arrivalTracker = new RedactorSpanTracker(knownSecrets, "arrival", allocSpanId);
  const perStreamTrackers: Record<StreamName, RedactorSpanTracker> = {
    stdout: new RedactorSpanTracker(knownSecrets, "perStream", allocSpanId),
    stderr: new RedactorSpanTracker(knownSecrets, "perStream", allocSpanId),
  };
  const arrivalPemShield = new PemLabelShield("arrivalPem", allocSpanId);
  const perStreamPemShields: Record<StreamName, PemLabelShield> = {
    stdout: new PemLabelShield("streamPem", allocSpanId),
    stderr: new PemLabelShield("streamPem", allocSpanId),
  };
  const decoders: Record<StreamName, TextDecoder> = {
    stdout: new TextDecoder("utf-8", { fatal: false }),
    stderr: new TextDecoder("utf-8", { fatal: false }),
  };
  const streamQueues: Record<StreamName, CharNode[]> = { stdout: [], stderr: [] };
  const streamQueueHeads: Record<StreamName, number> = { stdout: 0, stderr: 0 };
  const emittedSpanIds = new Set<number>();
  const lineBuffers: Record<StreamName, string> = { stdout: "", stderr: "" };
  const streamChunks: Uint8Array[] = [];
  let streamByteLen = 0;
  let totalLines = 0;
  let limitExceeded = false;
  let truncationGapOccurred = false;
  let limitObserved: number | undefined;
  let limitThreshold: number | undefined;
  let finished = false;
  let finalStreamBytes: Uint8Array | null = null;

  function sliceUtf8Clean(raw: Uint8Array, limit: number): Uint8Array {
    if (raw.byteLength <= limit) return raw;
    let cut = Math.max(0, limit);
    while (cut > 0 && ((raw[cut] ?? 0) & 0xc0) === 0x80) {
      cut -= 1;
    }
    return raw.subarray(0, cut);
  }

  function appendStreamText(text: string): string {
    if (!text) return "";
    const raw = Buffer.from(text, "utf8");
    const nextTotal = streamByteLen + raw.byteLength;
    if (nextTotal > maxOutputBytes) {
      if (!limitExceeded) {
        limitExceeded = true;
        limitObserved = nextTotal;
        limitThreshold = maxOutputBytes;
      }
      truncationGapOccurred = true;
      const remaining = maxOutputBytes - streamByteLen;
      if (remaining > 0) {
        const accepted = sliceUtf8Clean(raw, remaining);
        if (accepted.byteLength > 0) {
          streamChunks.push(accepted);
          streamByteLen += accepted.byteLength;
          return Buffer.from(accepted).toString("utf8");
        }
      }
      return "";
    }
    streamChunks.push(raw);
    streamByteLen = nextTotal;
    return text;
  }

  function emitRedactedLine(
    stream: StreamName,
    rawLine: string,
    out: TranslatedOutputLine[],
  ): void {
    const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (totalLines >= maxLines) {
      if (!limitExceeded) {
        limitExceeded = true;
        limitObserved = totalLines + 1;
        limitThreshold = maxLines;
      }
      truncationGapOccurred = true;
      return;
    }
    totalLines += 1;
    const toolSignature = computeToolSignatureFromLine(cleanLine, knownSecrets);
    const truncatedRes = redactThenTruncate(cleanLine, knownSecrets, MAX_LINE_BYTES);
    out.push({
      lineNo: totalLines,
      stream,
      text: truncatedRes.text,
      truncated: truncatedRes.truncated,
      toolSignature,
    });
  }

  function drainLineBuffer(stream: StreamName, out: TranslatedOutputLine[], flushTail: boolean): void {
    let buf = lineBuffers[stream];
    while (!limitExceeded && !truncationGapOccurred) {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      const rawLine = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const accepted = appendStreamText(`${rawLine}\n`);
      if (accepted.length > 0) {
        const lineText = accepted.endsWith("\n") ? accepted.slice(0, -1) : accepted;
        emitRedactedLine(stream, lineText, out);
      } else if (!limitExceeded) {
        emitRedactedLine(stream, "", out);
      }
    }
    // Enforce maxOutputBytes immediately even on an unterminated single line with no newline
    if (!limitExceeded && !truncationGapOccurred && buf.length > 0) {
      const pendingBytes =
        Buffer.byteLength(lineBuffers.stdout === lineBuffers[stream] ? buf : lineBuffers.stdout, "utf8") +
        Buffer.byteLength(lineBuffers.stderr === lineBuffers[stream] ? buf : lineBuffers.stderr, "utf8");
      if (streamByteLen + pendingBytes > maxOutputBytes) {
        const accepted = appendStreamText(buf);
        buf = "";
        if (accepted.length > 0) {
          emitRedactedLine(stream, accepted, out);
        }
      }
    }
    if (flushTail && buf.length > 0 && !limitExceeded && !truncationGapOccurred) {
      const accepted = appendStreamText(buf);
      buf = "";
      if (accepted.length > 0) {
        emitRedactedLine(stream, accepted, out);
      }
    }
    lineBuffers[stream] = buf;
  }

  function drainReadyStream(stream: StreamName, out: TranslatedOutputLine[]): void {
    const queue = streamQueues[stream];
    let head = streamQueueHeads[stream];
    let emitted = "";
    while (head < queue.length) {
      const node = queue[head]!;
      if (
        node.arrival.kind === "pending" ||
        node.perStream.kind === "pending" ||
        node.arrivalPem.kind === "pending" ||
        node.streamPem.kind === "pending"
      ) {
        break;
      }
      head += 1;
      const a = node.arrival;
      const s = node.perStream;
      const ap = node.arrivalPem;
      const sp = node.streamPem;
      if (a.kind === "lit" && s.kind === "lit" && ap.kind === "lit" && sp.kind === "lit") {
        emitted += node.ch;
      } else {
        // Span union across all 4 timelines: if ANY timeline flags sensitive, NEVER emit node.ch!
        // If either label-paired PEM shield is still actively suppressing without closing (marker === ""),
        // suppress premature C1 `[REDACTED:private_key]` markers on mismatched END lines until the matching END closes.
        const activeUnclosedPemShield =
          (ap.kind === "redacted" && ap.marker === "") ||
          (sp.kind === "redacted" && sp.marker === "");
        if (a.kind === "redacted" && a.marker && !emittedSpanIds.has(a.spanId)) {
          if (!activeUnclosedPemShield || a.marker !== "[REDACTED:private_key]") {
            emitted += a.marker;
            emittedSpanIds.add(a.spanId);
          }
        }
        if (s.kind === "redacted" && s.marker && !emittedSpanIds.has(s.spanId)) {
          if (a.kind === "lit" && (!activeUnclosedPemShield || s.marker !== "[REDACTED:private_key]")) {
            emitted += s.marker;
          }
          emittedSpanIds.add(s.spanId);
        }
        if (ap.kind === "redacted" && ap.marker && !emittedSpanIds.has(ap.spanId)) {
          if (a.kind === "lit" && s.kind === "lit" && !activeUnclosedPemShield) {
            emitted += ap.marker;
          }
          emittedSpanIds.add(ap.spanId);
        }
        if (sp.kind === "redacted" && sp.marker && !emittedSpanIds.has(sp.spanId)) {
          if (a.kind === "lit" && s.kind === "lit" && ap.kind === "lit" && !activeUnclosedPemShield) {
            emitted += sp.marker;
          }
          emittedSpanIds.add(sp.spanId);
        }
      }
      node.ch = "";
    }
    if (head > 1024 && head * 2 >= queue.length) {
      streamQueues[stream] = queue.slice(head);
      streamQueueHeads[stream] = 0;
    } else {
      streamQueueHeads[stream] = head;
    }
    if (emittedSpanIds.size > 4096) {
      emittedSpanIds.clear();
    }
    if (emitted.length > 0 && !limitExceeded && !truncationGapOccurred) {
      lineBuffers[stream] += emitted;
      drainLineBuffer(stream, out, false);
    }
  }

  return {
    push(stream: StreamName, chunk: Uint8Array): TranslatorPushResult {
      const lines: TranslatedOutputLine[] = [];
      if (finished || limitExceeded || truncationGapOccurred || chunk.byteLength === 0) {
        return {
          lines,
          limitExceeded,
          ...(limitObserved !== undefined ? { observed: limitObserved } : {}),
          ...(limitThreshold !== undefined ? { threshold: limitThreshold } : {}),
        };
      }

      const decoded = decoders[stream].decode(chunk, { stream: true });
      if (decoded.length === 0) {
        return {
          lines,
          limitExceeded,
          ...(limitObserved !== undefined ? { observed: limitObserved } : {}),
          ...(limitThreshold !== undefined ? { threshold: limitThreshold } : {}),
        };
      }

      const utf8Bytes = Buffer.from(decoded, "utf8");
      const nodes = splitIntoCharNodes(stream, decoded);
      const q = streamQueues[stream];
      for (let i = 0; i < nodes.length; i += 1) {
        q.push(nodes[i]!);
      }

      const arrivalRes = arrivalTracker.feed(nodes, utf8Bytes, false);
      const streamRes = perStreamTrackers[stream].feed(nodes, utf8Bytes, false);
      arrivalPemShield.feed(nodes);
      perStreamPemShields[stream].feed(nodes);

      // R15-01 (A1 C5, A2 #1): NEVER reset `perStreamTrackers[other]` when an END line arrives on `stream`!
      // Each stream maintains completely independent PEM shielding state until that stream itself closes its label.

      if (arrivalRes.orphanMarkers) {
        lineBuffers[stream] += arrivalRes.orphanMarkers;
      }
      if (streamRes.orphanMarkers && !arrivalRes.orphanMarkers) {
        lineBuffers[stream] += streamRes.orphanMarkers;
      }

      // Drain BOTH streams because arrivalTracker may have resolved previously-pending nodes on `other`
      drainReadyStream("stdout", lines);
      drainReadyStream("stderr", lines);

      return {
        lines,
        limitExceeded,
        ...(limitObserved !== undefined ? { observed: limitObserved } : {}),
        ...(limitThreshold !== undefined ? { threshold: limitThreshold } : {}),
      };
    },

    finish(options?: { readonly truncated?: boolean }): TranslatorFinishResult {
      const lines: TranslatedOutputLine[] = [];
      if (!finished) {
        finished = true;
        // R3-1 / R13-05 / R14-06 (C6-OUT-01a, C6-TR-09b, C1-RED-01/03/04): when the stream was cut by L0
        // output limits or abnormal truncation (not natural EOF), NEVER call redactor.end() because any
        // held suffix may be an undecided prefix of a known/pattern secret or PEM header split across the cut.
        const discardUndecidedTail = options?.truncated === true || limitExceeded || truncationGapOccurred;
        if (!discardUndecidedTail) {
          for (const stream of ["stdout", "stderr"] as const) {
            const tailStr = decoders[stream].decode();
            if (tailStr.length > 0) {
              const tailBytes = Buffer.from(tailStr, "utf8");
              const tailNodes = splitIntoCharNodes(stream, tailStr);
              const q = streamQueues[stream];
              for (let i = 0; i < tailNodes.length; i += 1) {
                q.push(tailNodes[i]!);
              }
              arrivalTracker.feed(tailNodes, tailBytes, false);
              perStreamTrackers[stream].feed(tailNodes, tailBytes, false);
              arrivalPemShield.feed(tailNodes);
              perStreamPemShields[stream].feed(tailNodes);
            }
          }
          const arrEnd = arrivalTracker.feed([], new Uint8Array(0), true);
          const outEnd = perStreamTrackers.stdout.feed([], new Uint8Array(0), true);
          const errEnd = perStreamTrackers.stderr.feed([], new Uint8Array(0), true);
          const arrPemEnd = arrivalPemShield.finish();
          const outPemEnd = perStreamPemShields.stdout.finish();
          const errPemEnd = perStreamPemShields.stderr.finish();

          drainReadyStream("stdout", lines);
          drainReadyStream("stderr", lines);

          if (arrEnd.orphanMarkers) {
            lineBuffers[arrEnd.closedSpanStream] += arrEnd.orphanMarkers;
          } else {
            if (outEnd.orphanMarkers) lineBuffers.stdout += outEnd.orphanMarkers;
            if (errEnd.orphanMarkers) lineBuffers.stderr += errEnd.orphanMarkers;
          }
          if (!arrEnd.orphanMarkers && !outEnd.orphanMarkers && !errEnd.orphanMarkers) {
            if (arrPemEnd.orphanMarkers) {
              lineBuffers[arrPemEnd.stream] += arrPemEnd.orphanMarkers;
            } else {
              if (outPemEnd.orphanMarkers) lineBuffers.stdout += outPemEnd.orphanMarkers;
              if (errPemEnd.orphanMarkers) lineBuffers.stderr += errPemEnd.orphanMarkers;
            }
          }
        }
        if (!limitExceeded && !truncationGapOccurred) {
          for (const stream of ["stdout", "stderr"] as const) {
            drainLineBuffer(stream, lines, true);
          }
        }
        // R5-03 defense-in-depth: Re-redact combined artifact bytes before finalizing.
        const combinedText = Buffer.concat(streamChunks).toString("utf8");
        const reRedactedText = redact(combinedText, knownSecrets).text;
        finalStreamBytes = sliceUtf8Clean(Buffer.from(reRedactedText, "utf8"), maxOutputBytes);
      }
      return {
        lines,
        streamBytes: finalStreamBytes ?? Buffer.concat(streamChunks),
        totalLines,
        limitExceeded,
      };
    },
  };
}

function utf8CodePointByteLen(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function trimTailToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let startIdx = text.length;
  for (let i = text.length - 1; i >= 0; ) {
    let charStart = i;
    const cu = text.charCodeAt(i);
    if (cu >= 0xdc00 && cu <= 0xdfff && i > 0) {
      const prev = text.charCodeAt(i - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        charStart = i - 1;
      }
    }
    const cp = text.codePointAt(charStart) ?? 0;
    const cpBytes = utf8CodePointByteLen(cp);
    if (bytes + cpBytes > maxBytes) {
      break;
    }
    bytes += cpBytes;
    startIdx = charStart;
    i = charStart - 1;
  }
  return text.slice(startIdx);
}

export interface DualStreamTailRedactor {
  push(stream: "stdout" | "stderr", chunk: Uint8Array): void;
  finish(options?: { readonly truncated?: boolean }): string;
}

/**
 * R17-06 (A1 Imp #2 / C1-RED-01/03/04): Bounded dual-timeline streaming tail redactor for public
 * runTrustedCommand / runCommandInSandbox output_tail. Runs independent per-stream (`stdout` & `stderr`)
 * streaming redactors + PEM shields ALONGSIDE combined chronological arrival-order redaction so secrets
 * split across stdout chunks while stderr arrives in between AND secrets spanning stdout->stderr are
 * BOTH redacted with ZERO raw byte leakage (span-union), while discarding undecided carry bytes on truncation!
 */
export function createDualStreamTailRedactor(
  knownSecrets: readonly string[],
  tailWindowBytes: number,
): DualStreamTailRedactor {
  let spanIdSeq = 0;
  const allocSpanId = (): number => {
    spanIdSeq += 1;
    return spanIdSeq;
  };
  const arrivalTracker = new RedactorSpanTracker(knownSecrets, "arrival", allocSpanId);
  const perStreamTrackers: Record<StreamName, RedactorSpanTracker> = {
    stdout: new RedactorSpanTracker(knownSecrets, "perStream", allocSpanId),
    stderr: new RedactorSpanTracker(knownSecrets, "perStream", allocSpanId),
  };
  const arrivalPemShield = new PemLabelShield("arrivalPem", allocSpanId);
  const perStreamPemShields: Record<StreamName, PemLabelShield> = {
    stdout: new PemLabelShield("streamPem", allocSpanId),
    stderr: new PemLabelShield("streamPem", allocSpanId),
  };
  const decoders: Record<StreamName, TextDecoder> = {
    stdout: new TextDecoder("utf-8", { fatal: false }),
    stderr: new TextDecoder("utf-8", { fatal: false }),
  };
  let arrivalQueue: CharNode[] = [];
  let arrivalHead = 0;
  const emittedSpanIds = new Set<number>();
  let tailText = "";
  let finished = false;

  const appendTail = (piece: string): void => {
    if (piece.length === 0) return;
    const next = tailText + piece;
    tailText =
      Buffer.byteLength(next, "utf8") > tailWindowBytes
        ? trimTailToUtf8Bytes(next, tailWindowBytes)
        : next;
  };

  const drainArrivalQueue = (): void => {
    let emitted = "";
    while (arrivalHead < arrivalQueue.length) {
      const node = arrivalQueue[arrivalHead]!;
      if (
        node.arrival.kind === "pending" ||
        node.perStream.kind === "pending" ||
        node.arrivalPem.kind === "pending" ||
        node.streamPem.kind === "pending"
      ) {
        break;
      }
      arrivalHead += 1;
      const a = node.arrival;
      const s = node.perStream;
      const ap = node.arrivalPem;
      const sp = node.streamPem;
      if (a.kind === "lit" && s.kind === "lit" && ap.kind === "lit" && sp.kind === "lit") {
        emitted += node.ch;
      } else {
        const activeUnclosedPemShield =
          (ap.kind === "redacted" && ap.marker === "") ||
          (sp.kind === "redacted" && sp.marker === "");
        if (a.kind === "redacted" && a.marker && !emittedSpanIds.has(a.spanId)) {
          if (!activeUnclosedPemShield || a.marker !== "[REDACTED:private_key]") {
            emitted += a.marker;
            emittedSpanIds.add(a.spanId);
          }
        }
        if (s.kind === "redacted" && s.marker && !emittedSpanIds.has(s.spanId)) {
          if (a.kind === "lit" && (!activeUnclosedPemShield || s.marker !== "[REDACTED:private_key]")) {
            emitted += s.marker;
          }
          emittedSpanIds.add(s.spanId);
        }
        if (ap.kind === "redacted" && ap.marker && !emittedSpanIds.has(ap.spanId)) {
          if (a.kind === "lit" && s.kind === "lit" && !activeUnclosedPemShield) {
            emitted += ap.marker;
          }
          emittedSpanIds.add(ap.spanId);
        }
        if (sp.kind === "redacted" && sp.marker && !emittedSpanIds.has(sp.spanId)) {
          if (a.kind === "lit" && s.kind === "lit" && ap.kind === "lit" && !activeUnclosedPemShield) {
            emitted += sp.marker;
          }
          emittedSpanIds.add(sp.spanId);
        }
      }
      node.ch = "";
    }
    if (arrivalHead > 1024 && arrivalHead * 2 >= arrivalQueue.length) {
      arrivalQueue = arrivalQueue.slice(arrivalHead);
      arrivalHead = 0;
    }
    if (emittedSpanIds.size > 4096) {
      emittedSpanIds.clear();
    }
    appendTail(emitted);
  };

  return {
    push(stream: StreamName, chunk: Uint8Array): void {
      if (finished || chunk.byteLength === 0) return;
      const decoded = decoders[stream].decode(chunk, { stream: true });
      if (decoded.length === 0) return;
      const utf8Bytes = Buffer.from(decoded, "utf8");
      const nodes = splitIntoCharNodes(stream, decoded);
      for (let i = 0; i < nodes.length; i += 1) {
        arrivalQueue.push(nodes[i]!);
      }
      const arrivalRes = arrivalTracker.feed(nodes, utf8Bytes, false);
      const streamRes = perStreamTrackers[stream].feed(nodes, utf8Bytes, false);
      arrivalPemShield.feed(nodes);
      perStreamPemShields[stream].feed(nodes);
      drainArrivalQueue();
      if (arrivalRes.orphanMarkers) {
        appendTail(arrivalRes.orphanMarkers);
      } else if (streamRes.orphanMarkers) {
        appendTail(streamRes.orphanMarkers);
      }
    },

    finish(options?: { readonly truncated?: boolean }): string {
      if (!finished) {
        finished = true;
        if (options?.truncated !== true) {
          for (const stream of ["stdout", "stderr"] as const) {
            const tailStr = decoders[stream].decode();
            if (tailStr.length > 0) {
              const tailBytes = Buffer.from(tailStr, "utf8");
              const tailNodes = splitIntoCharNodes(stream, tailStr);
              for (let i = 0; i < tailNodes.length; i += 1) {
                arrivalQueue.push(tailNodes[i]!);
              }
              arrivalTracker.feed(tailNodes, tailBytes, false);
              perStreamTrackers[stream].feed(tailNodes, tailBytes, false);
              arrivalPemShield.feed(tailNodes);
              perStreamPemShields[stream].feed(tailNodes);
            }
          }
          const arrEnd = arrivalTracker.feed([], new Uint8Array(0), true);
          const outEnd = perStreamTrackers.stdout.feed([], new Uint8Array(0), true);
          const errEnd = perStreamTrackers.stderr.feed([], new Uint8Array(0), true);
          const arrPemEnd = arrivalPemShield.finish();
          const outPemEnd = perStreamPemShields.stdout.finish();
          const errPemEnd = perStreamPemShields.stderr.finish();
          drainArrivalQueue();
          if (arrEnd.orphanMarkers) {
            appendTail(arrEnd.orphanMarkers);
          } else {
            if (outEnd.orphanMarkers) appendTail(outEnd.orphanMarkers);
            if (errEnd.orphanMarkers) appendTail(errEnd.orphanMarkers);
          }
          if (!arrEnd.orphanMarkers && !outEnd.orphanMarkers && !errEnd.orphanMarkers) {
            if (arrPemEnd.orphanMarkers) {
              appendTail(arrPemEnd.orphanMarkers);
            } else {
              if (outPemEnd.orphanMarkers) appendTail(outPemEnd.orphanMarkers);
              if (errPemEnd.orphanMarkers) appendTail(errPemEnd.orphanMarkers);
            }
          }
        }
        tailText = redact(tailText, knownSecrets).text;
      }
      return tailText;
    },
  };
}
