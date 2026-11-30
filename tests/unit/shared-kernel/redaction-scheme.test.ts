// A chunk may end on the ":" of "://". Letters before it can contain an
// access-key shape. That shape stays inside the scheme, matching one-shot redact.
import { expect, it } from "vitest";
import { synth } from "../../helpers/synth.js";
import { importOrFail } from "../../helpers/importOrFail.js";

it("keeps an access-key shape inside a scheme when the separator is split", async () => {
  const redact = await importOrFail<(text: string, known: readonly string[]) => { text: string }>(
    "src/shared-kernel/index.ts", "redact",
  );
  const createStreamRedactor = await importOrFail<
    (known: readonly string[]) => { push(chunk: Uint8Array): string; end(): string }
  >("src/shared-kernel/index.ts", "createStreamRedactor");
  const key = synth.awsKey("scheme-hold");
  const password = synth.urlPassword("scheme-hold");
  const text = `https://u:${password}@h/x${key}https://u:${password}@h/x`;
  const expected = redact(text, []).text;
  const colon = text.lastIndexOf("://");
  const cuts = [colon + 1, text.length - colon - 1];
  const buf = Buffer.from(text, "utf8");
  const stream = createStreamRedactor([]);
  let out = "";
  let pos = 0;
  for (const len of cuts) {
    out += stream.push(buf.subarray(pos, pos + len));
    pos += len;
  }
  out += stream.end();
  expect(out).toBe(expected);
  expect(expected).toContain(key);
  expect(expected).not.toContain(password);
});
