// R6-07: a private-key block closes only on the same BEGIN label, including CRLF.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const ENTRY = "src/shared-kernel/index.ts";

type Redact = (text: string, known: readonly string[]) => { text: string };
interface Stream {
  push(chunk: Uint8Array): string;
  end(): string;
}

const pemLine = (kind: string, label: string) => `-----${kind} ${label}-----`;
const BLOCK = [
  pemLine("BEGIN", "RSA PRIVATE KEY"),
  pemLine("END", "EC PRIVATE KEY"),
  "STILL_SECRET",
  pemLine("END", "RSA PRIVATE KEY"),
  "after",
].join("\n");

async function redactOf(): Promise<Redact> {
  return importOrFail<Redact>(ENTRY, "redact");
}

it("keeps redacting until the END label matches the BEGIN label", async () => {
  const redact = await redactOf();
  const out = redact(`${BLOCK}\n`, []).text;
  expect(out).not.toContain("STILL_SECRET");
  expect(out).not.toContain("EC PRIVATE KEY");
  expect(out).toContain("[REDACTED:private_key]");
  expect(out).toContain("after");
});

it("accepts a CRLF end line for the same label in batch and stream", async () => {
  const redact = await redactOf();
  const createStreamRedactor = await importOrFail<(known: string[]) => Stream>(ENTRY, "createStreamRedactor");
  const text = `${pemLine("BEGIN", "RSA PRIVATE KEY")}\nSECRET\n${pemLine("END", "RSA PRIVATE KEY")}\r\nafter\n`;
  const batch = redact(text, []).text;
  expect(batch).not.toContain("SECRET");
  expect(batch).toContain("after");
  const stream = createStreamRedactor([]);
  const raw = Buffer.from(text);
  let got = "";
  for (let i = 0; i < raw.length; i += 1) got += stream.push(raw.subarray(i, i + 1));
  got += stream.end();
  expect(got).toBe(batch);
  const mismatched = createStreamRedactor([]);
  const rawBlock = Buffer.from(`${BLOCK}\n`);
  let streamed = "";
  for (let i = 0; i < rawBlock.length; i += 1) streamed += mismatched.push(rawBlock.subarray(i, i + 1));
  streamed += mismatched.end();
  expect(streamed).toBe(redact(`${BLOCK}\n`, []).text);
  expect(streamed).not.toContain("STILL_SECRET");
});
