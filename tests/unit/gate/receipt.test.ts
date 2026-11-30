// D9/D11: self-check receipt shape and verify-receipt, without Docker.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { commitAll, writeFiles } from "../../helpers/gate.js";
import { git } from "../../helpers/proc.js";
import { doneRecord, selfCheckReceipt } from "../../../gate/driver/receipt.mjs";
import { verifyReceipt } from "../../../gate/driver/verify.mjs";

function scratch(): { root: string; dir: string; sha: string; runner: string } {
  const root = mkdtempSync(join(tmpdir(), "c1-verify-"));
  const dir = join(root, "repo");
  const runner = join(root, "runner");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(runner, "runs"), { recursive: true });
  git(dir, "init", "--quiet", "-b", "main");
  writeFiles(dir, { "README.md": "base\n" });
  const sha = commitAll(dir, "base");
  return { root, dir, sha, runner };
}

function publish(box: { dir: string; sha: string; runner: string }, runId: string, last: string): void {
  const text = `gate sha=${box.sha} base=base run=${runId} driver-tree=abc started=2026-11-27T00:00:00Z\n${last}\n`;
  const sbom = "{}\n";
  const reportDir = join(box.dir, "reports", "gate", box.sha);
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, `${runId}.txt`), text);
  writeFileSync(join(reportDir, `${runId}.sbom.json`), sbom);
  writeFileSync(join(box.runner, "runs", `${runId}.txt`), text);
  writeFileSync(join(box.runner, "runs", `${runId}.sbom.json`), sbom);
  writeFileSync(join(box.runner, "runs", `${runId}.done`), doneRecord(readFileSync(join(reportDir, `${runId}.txt`)), readFileSync(join(reportDir, `${runId}.sbom.json`))));
}

it("self-check receipt is bootstrap unaudited and not a complete PASS", () => {
  const text = selfCheckReceipt({
    sha: "abc",
    base: "def",
    run: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    driverTree: "fff",
    started: "2026-11-27T00:00:00Z",
  });
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  expect(lines[1]).toBe("bootstrap: unaudited");
  expect(lines[lines.length - 1]).toBe("GATE PASS abc self-check");
  expect(lines[lines.length - 1]).not.toMatch(/ complete$/);
});

it("verify-receipt rejects a PASS the runner did not issue", () => {
  const box = scratch();
  const reportDir = join(box.dir, "reports", "gate", box.sha);
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, "01FORGED.txt"), `GATE PASS ${box.sha} complete\n`);
  writeFileSync(join(reportDir, "01FORGED.sbom.json"), "{}\n");
  commitAll(box.dir, "forged evidence");
  const result = verifyReceipt(box.dir, box.sha, { runner: box.runner });
  expect(result.ok).toBe(false);
  expect(result.lines.join("\n")).toContain("receipt not issued by runner");
  rmSync(box.root, { recursive: true, force: true });
});

it("verify-receipt accepts a runner-issued complete PASS and rejects non-report evidence", () => {
  const box = scratch();
  publish(box, "01REALRUN", `GATE PASS ${box.sha} complete`);
  commitAll(box.dir, "evidence");
  const ok = verifyReceipt(box.dir, box.sha, { runner: box.runner });
  expect(ok.ok, ok.lines.join("\n")).toBe(true);

  writeFiles(box.dir, { "src/c1-probe-extra.ts": "export const extra = 1;\n" });
  commitAll(box.dir, "evidence plus code");
  const bad = verifyReceipt(box.dir, box.sha, { runner: box.runner });
  expect(bad.ok).toBe(false);
  expect(bad.lines.join("\n")).toContain("evidence commit touches non-report paths");
  rmSync(box.root, { recursive: true, force: true });
});

it("verify-receipt rejects FAIL and self-check completions", () => {
  const box = scratch();
  publish(box, "01FAILRUN", `GATE FAIL ${box.sha} complete`);
  commitAll(box.dir, "evidence");
  const failed = verifyReceipt(box.dir, box.sha, { runner: box.runner });
  expect(failed.lines.join("\n")).toContain("no complete PASS receipt");

  const selfCheck = scratch();
  publish(selfCheck, "01SELF", `GATE PASS ${selfCheck.sha} self-check`);
  commitAll(selfCheck.dir, "evidence");
  const unaudited = verifyReceipt(selfCheck.dir, selfCheck.sha, { runner: selfCheck.runner });
  expect(unaudited.lines.join("\n")).toContain("no complete PASS receipt");
  rmSync(box.root, { recursive: true, force: true });
  rmSync(selfCheck.root, { recursive: true, force: true });
});
