// D7 unit tests: Output translator, streaming redaction, UTF-8 4096-byte truncation,
// RFC 8785 JCS tool_signature fixed vector (C6-OUT-01a [a-e]), and 2000-line / byte cap (C6-TR-09b).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const OUT_MOD = "src/execution/adapters/worker/output-translator.ts";

interface TranslatedOutputLine {
  readonly lineNo: number;
  readonly stream: "stdout" | "stderr";
  readonly text: string;
  readonly truncated: boolean;
  readonly toolSignature: string | null;
}

interface OutputTranslator {
  push(stream: "stdout" | "stderr", chunk: Uint8Array): {
    lines: TranslatedOutputLine[];
    limitExceeded: boolean;
    observed?: number;
    threshold?: number;
  };
  finish(): {
    lines: TranslatedOutputLine[];
    streamBytes: Uint8Array;
    totalLines: number;
    limitExceeded: boolean;
  };
}

type CreateTranslatorFn = (opts?: {
  knownSecrets?: readonly string[];
  maxLines?: number;
  maxOutputBytes?: number;
}) => OutputTranslator;

describe("Worker output translator and tool_signature (D7)", () => {
  it("C6-OUT-01a [a]: redacts synthetic sk-ant key split across three chunks in events and final stream artifact", async () => {
    const createOutputTranslator = await importOrFail<CreateTranslatorFn>(OUT_MOD, "createOutputTranslator");
    const fakeKey = "sk-ant-api03-" + "K9mN2pQ4rS6tU8vW0xY2zA4bC6dE8fG0hI2jK4lM";
    const translator = createOutputTranslator({ knownSecrets: [fakeKey] });

    const part1 = `prefix ${fakeKey.slice(0, 12)}`;
    const part2 = fakeKey.slice(12, 28);
    const part3 = `${fakeKey.slice(28)} suffix\n`;

    const out: TranslatedOutputLine[] = [];
    out.push(...translator.push("stdout", Buffer.from(part1, "utf8")).lines);
    out.push(...translator.push("stdout", Buffer.from(part2, "utf8")).lines);
    out.push(...translator.push("stdout", Buffer.from(part3, "utf8")).lines);
    const fin = translator.finish();
    out.push(...fin.lines);

    expect(out).toHaveLength(1);
    const lineText = out[0]?.text ?? "";
    const artifactText = Buffer.from(fin.streamBytes).toString("utf8");

    expect(lineText).toContain("[REDACTED:");
    expect(artifactText).toContain("[REDACTED:");
    // Ensure no >= 8-byte substring of the key body leaks into event or artifact
    for (let i = 0; i <= fakeKey.length - 8; i += 4) {
      const seg = fakeKey.slice(i, i + 8);
      expect(lineText).not.toContain(seg);
      expect(artifactText).not.toContain(seg);
    }
  });

  it("C6-OUT-01a [b]: truncates 10 KiB multibyte line to <= 4096 valid UTF-8 bytes with truncated=true and 1-based lineNo", async () => {
    const createOutputTranslator = await importOrFail<CreateTranslatorFn>(OUT_MOD, "createOutputTranslator");
    const translator = createOutputTranslator();
    const bigLine = "你".repeat(3500) + "\n"; // 10,500 UTF-8 bytes
    const res = translator.push("stdout", Buffer.from(bigLine, "utf8"));
    const fin = translator.finish();
    const lines = [...res.lines, ...fin.lines];

    expect(lines).toHaveLength(1);
    const first = lines[0];
    expect(first?.lineNo).toBe(1);
    expect(first?.truncated).toBe(true);
    const encoded = Buffer.from(first?.text ?? "", "utf8");
    expect(encoded.byteLength).toBeLessThanOrEqual(4096);
    // Must decode cleanly as strict UTF-8 without replacement characters
    expect(new TextDecoder("utf-8", { fatal: true }).decode(encoded)).toBe(first?.text);
  });

  it("C6-OUT-01a [c]: keeps unparsable non-JSON lines verbatim with toolSignature=null", async () => {
    const createOutputTranslator = await importOrFail<CreateTranslatorFn>(OUT_MOD, "createOutputTranslator");
    const translator = createOutputTranslator();
    const res = translator.push("stdout", Buffer.from("not json\nstill plain\n", "utf8"));
    const fin = translator.finish();
    const lines = [...res.lines, ...fin.lines];

    expect(lines.map((l) => ({ n: l.lineNo, s: l.stream, t: l.text, sig: l.toolSignature }))).toEqual([
      { n: 1, s: "stdout", t: "not json", sig: null },
      { n: 2, s: "stdout", t: "still plain", sig: null },
    ]);
  });

  it("C6-OUT-01a [d]: computes identical tool_signature for equivalent inputs (regardless of key order) and distinct for different inputs", async () => {
    const createOutputTranslator = await importOrFail<CreateTranslatorFn>(OUT_MOD, "createOutputTranslator");
    const translator = createOutputTranslator();
    const linesInput = [
      JSON.stringify({ type: "tool_call", tool: "Edit", input: { file: "src/a.ts", old: "x", new: "y" } }),
      JSON.stringify({ type: "tool_call", tool: "Edit", input: { new: "y", file: "src/a.ts", old: "x" } }),
      JSON.stringify({ type: "tool_call", tool: "Edit", input: { file: "src/a.ts", old: "x", new: "z" } }),
    ].join("\n") + "\n";

    const res = translator.push("stdout", Buffer.from(linesInput, "utf8"));
    const lines = [...res.lines, ...translator.finish().lines];
    expect(lines).toHaveLength(3);
    expect(lines[0]?.toolSignature).toMatch(/^[0-9a-f]{64}$/);
    expect(lines[0]?.toolSignature).toBe(lines[1]?.toolSignature);
    expect(lines[0]?.toolSignature).not.toBe(lines[2]?.toolSignature);
  });

  it("C6-OUT-01a [e]: matches fixed SHA-256(tool + newline + JCS(redactedInput)) vector and redacts secrets prior to hashing", async () => {
    const createOutputTranslator = await importOrFail<CreateTranslatorFn>(OUT_MOD, "createOutputTranslator");
    const expectedVector = createHash("sha256")
      .update('Edit\n{"file":"src/a.ts","new":"y","old":"x"}', "utf8")
      .digest("hex");

    const fakeKey = "sk-ant-api03-" + "X".repeat(40);
    const translator = createOutputTranslator({ knownSecrets: [fakeKey] });

    const l1 = JSON.stringify({ type: "tool_call", tool: "Edit", input: { file: "src/a.ts", old: "x", new: "y" } });
    const l2 = JSON.stringify({ type: "tool_call", tool: "Edit", input: { file: "src/a.ts", token: fakeKey } });
    const l3 = JSON.stringify({
      type: "tool_call",
      tool: "Edit",
      input: { file: "src/a.ts", token: "[REDACTED:known]" },
    });

    const res = translator.push("stdout", Buffer.from(`${l1}\n${l2}\n${l3}\n`, "utf8"));
    const lines = [...res.lines, ...translator.finish().lines];

    expect(lines[0]?.toolSignature).toBe(expectedVector);
    // Secret inside input was redacted before JCS hashing, so its signature equals the redacted literal
    expect(lines[1]?.text).not.toContain(fakeKey);
    expect(lines[1]?.toolSignature).toMatch(/^[0-9a-f]{64}$/);
    // Verify second line's redacted input matches independent hash of the redacted text's parsed input
    const parsedRedacted = JSON.parse(lines[1]?.text ?? "{}") as { input: Record<string, string> };
    const tokenPlaceholder = parsedRedacted.input["token"] ?? "";
    expect(tokenPlaceholder).toContain("[REDACTED:");
    const expectedRedactedSig = createHash("sha256")
      .update(`Edit\n{"file":"src/a.ts","token":${JSON.stringify(tokenPlaceholder)}}`, "utf8")
      .digest("hex");
    expect(lines[1]?.toolSignature).toBe(expectedRedactedSig);
    expect(lines[2]?.toolSignature).toMatch(/^[0-9a-f]{64}$/);
  });

  it("C6-TR-09b: enforces 2000-line cap and byte cap on redacted stream artifact", async () => {
    const createOutputTranslator = await importOrFail<CreateTranslatorFn>(OUT_MOD, "createOutputTranslator");

    // 1. Line cap
    const tLines = createOutputTranslator({ maxLines: 5, maxOutputBytes: 1024 * 1024 });
    const r1 = tLines.push("stdout", Buffer.from("a\nb\nc\nd\ne\nf\ng\n", "utf8"));
    expect(r1.limitExceeded).toBe(true);
    expect(r1.lines).toHaveLength(5);
    expect(tLines.finish().totalLines).toBe(5);

    // 2. Byte cap
    const tBytes = createOutputTranslator({ maxLines: 2000, maxOutputBytes: 50 });
    const r2 = tBytes.push("stdout", Buffer.from("0123456789".repeat(10) + "\n", "utf8"));
    expect(r2.limitExceeded).toBe(true);
    expect(tBytes.finish().streamBytes.byteLength).toBeLessThanOrEqual(50);
  });
});
