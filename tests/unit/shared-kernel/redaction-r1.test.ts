// Audit R1: a fail-closed URL must swallow every overlapping match, and a
// stream must stay within 2048 undecided bytes. Values are built at run time.
import { expect, it } from "vitest";
import { synth } from "../../helpers/synth.js";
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

function streamed(create: (known: readonly string[]) => Stream, text: string, known: readonly string[], cuts: number[]): { text: string; maxBuffered: number } {
  const stream = create(known);
  const raw = Buffer.from(text);
  const points = [0, ...cuts, raw.length];
  let out = "";
  let maxBuffered = 0;
  for (let i = 0; i + 1 < points.length; i += 1) {
    out += stream.push(raw.subarray(points[i], points[i + 1]));
    maxBuffered = Math.max(maxBuffered, stream.bufferedBytes());
  }
  out += stream.end();
  maxBuffered = Math.max(maxBuffered, stream.bufferedBytes());
  return { text: out, maxBuffered };
}

it("does not swallow a secret tail that is separated from its overlapping prefix", async () => {
  const { redact } = await load();
  const head = synth.known("r1-head", 7);
  const tail = synth.known("r1-tail", 16);
  const secret = head + tail;
  const text = `https://u:${"p".repeat(250)}${head}@${tail}/x`;
  const out = redact(text, [secret]);
  expect(out.hits).toEqual([{ kind: "url_credential", count: 1 }]);
  expect(out.text).toBe(`https://u:[REDACTED:url_credential]@${tail}/x`);
  expect(out.text).not.toContain(head);
});

it("swallows a bearer token that starts inside a fail-closed password", async () => {
  const { redact, createStreamRedactor } = await load();
  const token = synth.token("r1-bearer", 24);
  const bearer = `Bearer ${token}`;
  // A slash is still a bearer character, so the surviving tail is a newline.
  const text = `https://u:${"p".repeat(260)}x${bearer}\nTAIL`;
  const out = redact(text, []);
  expect(out.text).toBe("https://u:[REDACTED:url_credential]\nTAIL");
  expect(out.text).not.toContain(token);
  expect(out.hits).toEqual([{ kind: "url_credential", count: 1 }]);
  const streamedOut = streamed(createStreamRedactor, text, [], [text.indexOf("Bearer"), text.indexOf("\n") + 1]);
  expect(streamedOut.text).toBe(out.text);
  expect(streamedOut.maxBuffered).toBeLessThanOrEqual(2048);
});

it("keeps a long fail-closed overlap inside 2048 bytes and equal to batch", async () => {
  const { redact, createStreamRedactor } = await load();
  const secret = synth.known("r1-long", 24);
  const head = secret.slice(0, 8);
  const tail = secret.slice(8);
  const text = `https://u:${"p".repeat(3200)}${head}@${tail}/z`;
  const batch = redact(text, [secret]);
  expect(batch.text).toBe(`https://u:[REDACTED:url_credential]@${tail}/z`);
  expect(batch.text).not.toContain(head);
  const heldCut = text.indexOf(head) + head.length;
  const partial = streamed(createStreamRedactor, text, [secret], [heldCut]);
  expect(partial.maxBuffered, "undecided bytes after a cut inside the overlap").toBeLessThanOrEqual(2048);
  expect(partial.text).toBe(batch.text);
  const split = streamed(createStreamRedactor, text, [secret], [2500, text.indexOf("@") + 1]);
  expect(split.maxBuffered).toBeLessThanOrEqual(2048);
  expect(split.text).toBe(batch.text);
  expect(split.text).toContain(tail);
  const raw = Buffer.from(text);
  const stream = createStreamRedactor([secret]);
  let byteOut = "";
  let byteMax = 0;
  for (let i = 0; i < raw.length; i += 1) {
    byteOut += stream.push(raw.subarray(i, i + 1));
    byteMax = Math.max(byteMax, stream.bufferedBytes());
  }
  byteOut += stream.end();
  expect(byteMax).toBeLessThanOrEqual(2048);
  expect(byteOut).toBe(batch.text);
});
