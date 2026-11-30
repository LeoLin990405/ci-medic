// R5-05: a known secret in a URL scheme or username must not survive batch or 1-byte streaming.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { synth } from "../../helpers/synth.js";

const ENTRY = "src/shared-kernel/index.ts";

it("redacts a known secret in the URL scheme and username for batch and 1-byte chunks", async () => {
  const redact = await importOrFail<
    (text: string, known: readonly string[]) => { text: string }
  >(ENTRY, "redact");
  const createStreamRedactor = await importOrFail<
    (known: readonly string[]) => { push(chunk: Uint8Array): string; end(): string }
  >(ENTRY, "createStreamRedactor");
  const schemeSecret = `s${synth.known("scheme", 15)}`;
  const userSecret = `u${synth.known("user", 15)}`;
  const password = synth.urlPassword("r5-url");
  const text = `${schemeSecret}://${userSecret}:${password}@host/x`;
  const expected = "[REDACTED:known_secret]://[REDACTED:known_secret]:[REDACTED:url_credential]@host/x";
  const batch = redact(text, [schemeSecret, userSecret]).text;
  const bytes = Buffer.from(text, "utf8");
  const stream = createStreamRedactor([schemeSecret, userSecret]);
  let streamed = "";
  for (let i = 0; i < bytes.length; i += 1) streamed += stream.push(bytes.subarray(i, i + 1));
  streamed += stream.end();
  expect(batch).toBe(expected);
  expect(streamed).toBe(expected);
  expect(batch).not.toContain(schemeSecret);
  expect(batch).not.toContain(userSecret);
  expect(batch).not.toContain(password);
});
