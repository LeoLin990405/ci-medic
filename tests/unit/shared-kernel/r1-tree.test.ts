// R1: a snapshot hash is the raw bytes. A clean filter must not make LF and CRLF the same object.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const trash: string[] = [];
afterEach(() => {
  for (const root of trash.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("R1 hashes LF and CRLF file bytes as different trees", async () => {
  const treeHashOf = await importOrFail<(dir: string) => string | undefined>("src/shared-kernel/workcopy/index.ts", "treeHashOf");
  const lf = mkdtempSync(join(tmpdir(), "c1-r1-lf-"));
  const cr = mkdtempSync(join(tmpdir(), "c1-r1-cr-"));
  trash.push(lf, cr);
  mkdirSync(join(lf, "src"), { recursive: true });
  mkdirSync(join(cr, "src"), { recursive: true });
  // A text attribute would make `git add` store both files as LF. The hash must stay the raw bytes.
  writeFileSync(join(lf, ".gitattributes"), "* text eol=lf\n");
  writeFileSync(join(cr, ".gitattributes"), "* text eol=lf\n");
  writeFileSync(join(lf, "src/note.txt"), "line\n");
  writeFileSync(join(cr, "src/note.txt"), "line\r\n");
  const left = treeHashOf(lf);
  const right = treeHashOf(cr);
  expect(left).toMatch(/^[0-9a-f]{40}$/);
  expect(right).toMatch(/^[0-9a-f]{40}$/);
  expect(left).not.toBe(right);
});
