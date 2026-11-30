// v6.2 redaction union and read-only snapshot root.
import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";

it("merges a fail-closed url credential with an overlapping known secret", async () => {
  const redact = await importOrFail<(text: string, known: string[]) => { text: string; hits: Array<{ kind: string; count: number }> }>(KERNEL, "redact");
  const createStreamRedactor = await importOrFail<(known: string[]) => { push(chunk: Uint8Array): string; end(): string }>(KERNEL, "createStreamRedactor");
  const secret = ["Kw", "0123456789abcdefXY"].join("");
  expect(secret).toHaveLength(20);
  const sameStart = `https://${secret}${"a".repeat(280)}:p4ss@host/x`;
  const crossed = `https://${"b".repeat(250)}${secret.slice(0, 10)}:p4ss@${secret.slice(10)}ost/x`;
  const known = [secret];
  const batchSame = redact(sameStart, known);
  const batchCross = redact(crossed, known);
  expect(batchSame.text).toBe("https://[REDACTED:url_credential]@host/x");
  expect(batchSame.hits).toEqual([{ kind: "url_credential", count: 1 }]);
  // The secret's tail sits after `:p4ss@`, so it is not a contiguous continuation.
  expect(batchCross.text).toBe(`https://[REDACTED:url_credential]@${secret.slice(10)}ost/x`);
  expect(batchCross.text).not.toContain(secret.slice(0, 10));
  expect(batchCross.hits).toEqual([{ kind: "url_credential", count: 1 }]);
  const streamOf = (text: string) => {
    const stream = createStreamRedactor(known);
    const raw = Buffer.from(text);
    let out = "";
    for (let i = 0; i < raw.length; i += 1) out += stream.push(raw.subarray(i, i + 1));
    out += stream.end();
    return out;
  };
  expect(streamOf(sameStart)).toBe(batchSame.text);
  expect(streamOf(crossed)).toBe(batchCross.text);
  const ordinary = redact("https://u:p4ssw0rd@host/x", known);
  expect(ordinary.text).toBe("https://u:[REDACTED:url_credential]@host/x");
});

it("makes the snapshot root and its files read-only, then verifyWorkCopy catches a later edit", async () => {
  const snapshotWorkCopy = await importOrFail<
    (src: string, lockEntry: { scenarios?: Array<{ id?: string; base_tree?: string; trusted_trees?: string[] }> }, scenarioId: string, role: string) => { ok?: boolean; dir?: string; code?: string }
  >(KERNEL, "snapshotWorkCopy");
  const verifyWorkCopy = await importOrFail<
    (lockEntry: { scenarios?: Array<{ id?: string; base_tree?: string }> }, scenarioId: string, dir: string, role: string) => { ok?: boolean; code?: string }
  >(KERNEL, "verifyWorkCopy");
  const treeHashOf = await importOrFail<(dir: string) => string | undefined>("src/shared-kernel/workcopy/index.ts", "treeHashOf");
  const src = mkdtempSync(join(tmpdir(), "c1-snap-src-"));
  writeFileSync(join(src, "note.txt"), "bytes\n");
  const tree = treeHashOf(src);
  expect(tree).toMatch(/^[0-9a-f]{40}$/);
  const lock = { scenarios: [{ id: "s", base_tree: tree, trusted_trees: [] }] };
  const shot = snapshotWorkCopy(src, lock, "s", "base");
  expect(shot.ok, JSON.stringify(shot)).toBe(true);
  const dir = shot.dir ?? "";
  expect(statSync(dir).mode & 0o777).toBe(0o500);
  expect(statSync(join(dir, "note.txt")).mode & 0o777).toBe(0o400);
  expect(verifyWorkCopy(lock, "s", dir, "base").ok).toBe(true);
  chmodSync(join(dir, "note.txt"), 0o600);
  writeFileSync(join(dir, "note.txt"), "changed\n");
  chmodSync(dir, 0o500);
  expect(verifyWorkCopy(lock, "s", dir, "base").ok).toBe(false);
  mkdirSync(src, { recursive: true });
});
