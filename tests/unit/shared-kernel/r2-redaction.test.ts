// R2: contiguous URL overlaps only, surrogate indexes, and the 2048-byte budget.
import { expect, it } from "vitest";
import { containsFragment, synth } from "../../helpers/synth.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";

type Redact = (text: string, known: readonly string[]) => { text: string; hits: Array<{ kind: string; count: number }> };
type Stream = { push(chunk: Uint8Array): string; end(): string; bufferedBytes(): number };

async function load(): Promise<{ redact: Redact; createStreamRedactor: (known: readonly string[]) => Stream }> {
  return {
    redact: await importOrFail<Redact>(KERNEL, "redact"),
    createStreamRedactor: await importOrFail<(known: readonly string[]) => Stream>(KERNEL, "createStreamRedactor"),
  };
}

function everySplit(create: (known: readonly string[]) => Stream, text: string, known: readonly string[]): { text: string; maxBuffered: number } {
  const raw = Buffer.from(text);
  const stream = create(known);
  let out = "";
  let maxBuffered = 0;
  for (let i = 0; i < raw.length; i += 1) {
    out += stream.push(raw.subarray(i, i + 1));
    maxBuffered = Math.max(maxBuffered, stream.bufferedBytes());
  }
  out += stream.end();
  maxBuffered = Math.max(maxBuffered, stream.bufferedBytes());
  return { text: out, maxBuffered };
}

it("keeps an ordinary URL suffix that only equals a known-secret tail", async () => {
  const { redact, createStreamRedactor } = await load();
  const head = synth.known("r2-head", 7);
  const tail = synth.known("r2-tail", 16);
  const secret = head + tail;
  const text = `https://u:${"p".repeat(250)}${head}@${tail}/keep`;
  const batch = redact(text, [secret]);
  expect(batch.text).toBe(`https://u:[REDACTED:url_credential]@${tail}/keep`);
  expect(batch.text).toContain(tail);
  const split = everySplit(createStreamRedactor, text, [secret]);
  expect(split.text).toBe(batch.text);
  expect(split.maxBuffered).toBeLessThanOrEqual(2048);
});

it("merges a known secret that continues contiguously across the URL separator", async () => {
  const { redact, createStreamRedactor } = await load();
  const secret = "Kq7Zx2Wm:p4ss@hostpa";
  const text = `https://${"u".repeat(270)}${secret}rt/x`;
  const batch = redact(text, [secret]);
  expect(batch.text).toBe("https://[REDACTED:url_credential]rt/x");
  expect(containsFragment(batch.text, secret)).toBe(false);
  expect(everySplit(createStreamRedactor, text, [secret]).text).toBe(batch.text);
});

it("redacts a supplementary-plane secret across a URL separator for every byte split", async () => {
  const { redact, createStreamRedactor } = await load();
  const emoji = "\u{1F600}";
  const tail = "TAIL99zz";
  const secret = `pre${emoji}POST@${tail}`;
  const text = `https://u:${"p".repeat(2100)}pre${emoji}POST@${tail}/x`;
  const batch = redact(text, [secret]);
  expect(batch.text).toContain("[REDACTED:url_credential]");
  expect(batch.text).not.toContain(tail);
  expect(containsFragment(batch.text, secret)).toBe(false);
  const split = everySplit(createStreamRedactor, text, [secret]);
  expect(split.text).toBe(batch.text);
  expect(split.maxBuffered).toBeLessThanOrEqual(2048);
});

it("keeps a chunked stream inside 2048 bytes when a UTF-8 character straddles the cap", async () => {
  const { redact, createStreamRedactor } = await load();
  const emoji = "\u{1F600}";
  const text = `https://u:${"p".repeat(2030)}${emoji}${"q".repeat(30)} end`;
  const batch = redact(text, []);
  const split = everySplit(createStreamRedactor, text, []);
  expect(split.maxBuffered).toBeLessThanOrEqual(2048);
  expect(split.text).toBe(batch.text);
});
