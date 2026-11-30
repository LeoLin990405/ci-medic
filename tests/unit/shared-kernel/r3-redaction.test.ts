// R3-SK-01: URL and known-secret spans share one interval. A known secret on the
// URL head must not strip the credential, and only a prefix sitting on the URL
// end may extend the marker.
import { expect, it } from "vitest";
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

function everySplit(create: (known: readonly string[]) => Stream, text: string, known: readonly string[]): string {
  const raw = Buffer.from(text);
  const stream = create(known);
  let out = "";
  for (let i = 0; i < raw.length; i += 1) out += stream.push(raw.subarray(i, i + 1));
  out += stream.end();
  return out;
}

it("keeps overlong URL redaction when a known secret overlaps the URL head", async () => {
  const { redact, createStreamRedactor } = await load();
  const secret = `https://${"S".repeat(8)}`;
  const text = `${secret}${"u".repeat(300)} end`;
  const expected = "https://[REDACTED:url_credential] end";
  const batch = redact(text, [secret]);
  expect(batch.text).toBe(expected);
  expect(batch.text).not.toContain("S".repeat(8));
  expect(batch.text).not.toContain("u".repeat(20));
  expect(everySplit(createStreamRedactor, text, [secret])).toBe(expected);
});

it("extends a URL only from a prefix aligned at the URL end", async () => {
  const { redact, createStreamRedactor } = await load();
  const longer = "0123456789/abcdef";
  const shorter = "zzzz/abcd";
  const user = `${"q".repeat(260)}0123456789zzzz`;
  const text = `https://${user}/abcdef/keep`;
  const expected = "https://[REDACTED:url_credential]ef/keep";
  const batch = redact(text, [longer, shorter]);
  expect(batch.text).toBe(expected);
  expect(batch.text).not.toContain("0123456789");
  expect(everySplit(createStreamRedactor, text, [longer, shorter])).toBe(expected);

  const alone = `https://${user}/abcdef/keep`;
  const aloneExpected = "https://[REDACTED:url_credential]/abcdef/keep";
  expect(redact(alone, [longer]).text).toBe(aloneExpected);
  expect(everySplit(createStreamRedactor, alone, [longer])).toBe(aloneExpected);
});

it("does not let an earlier longer prefix swallow text after an overlong URL", async () => {
  const { redact, createStreamRedactor } = await load();
  const secret = "0123456789/abcdef";
  const user = `${"q".repeat(2100)}0123456789zzzz`;
  const text = `https://${user}/abcdef/keep`;
  const expected = "https://[REDACTED:url_credential]/abcdef/keep";
  expect(redact(text, [secret]).text).toBe(expected);
  expect(everySplit(createStreamRedactor, text, [secret])).toBe(expected);
});
