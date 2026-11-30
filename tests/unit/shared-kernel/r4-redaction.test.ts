// R4-09: secrets inside a kept URL username, and every overlapping prefix at a boundary.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";

type Redact = (text: string, known: readonly string[]) => { text: string };
type Stream = { push(chunk: Uint8Array): string; end(): string };

async function load(): Promise<{ redact: Redact; createStreamRedactor: (known: readonly string[]) => Stream }> {
  return {
    redact: await importOrFail<Redact>(KERNEL, "redact"),
    createStreamRedactor: await importOrFail<(known: readonly string[]) => Stream>(KERNEL, "createStreamRedactor"),
  };
}

function everySplit(create: (known: readonly string[]) => Stream, text: string, known: readonly string[]): string {
  const raw = Buffer.from(text);
  const stream = create(known);
  let out = "";
  for (let i = 0; i < raw.length; i += 1) out += stream.push(raw.subarray(i, i + 1));
  out += stream.end();
  return out;
}

it("redacts a known secret inside a URL username before the kept segment is emitted", async () => {
  const { redact, createStreamRedactor } = await load();
  const secret = "UserSecret99";
  const text = `https://${secret}:pw@host/x`;
  const batch = redact(text, [secret]).text;
  expect(batch).not.toContain(secret);
  expect(batch).toContain("[REDACTED:known_secret]");
  expect(everySplit(createStreamRedactor, text, [secret])).not.toContain(secret);

  const key = `sk-${"a".repeat(20)}`;
  const patterned = `https://${key}:pw@host/x`;
  expect(redact(patterned, []).text).not.toContain(key);
  expect(everySplit(createStreamRedactor, patterned, [])).not.toContain(key);
});

it("keeps a shorter self-overlapping prefix when a longer one fails at the URL boundary", async () => {
  const { redact, createStreamRedactor } = await load();
  const secret = "abXabYYYY";
  const text = `https://u:${"q".repeat(300)}abXab/XabYYYY`;
  const batch = redact(text, [secret]).text;
  expect(batch).not.toContain(secret);
  expect(batch).not.toContain("XabYYYY");
  const streamed = everySplit(createStreamRedactor, text, [secret]);
  expect(streamed).not.toContain(secret);
  expect(streamed).not.toContain("XabYYYY");
});
