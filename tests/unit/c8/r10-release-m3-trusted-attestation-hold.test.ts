// R10-06 (A1 Imp #3 / A2 Imp #3) Canon TDD reproduction tests:
// 1. Under `--c6b-merged`, local `examples/traces/<scenario>/*.jsonl` + `.rerun.json` (`verdict` + `chain_head`)
//    alone MUST NOT emit `M3: ok` without C6 R44a/R44b trusted-entry independent rerun attestation; instead
//    it MUST emit an explicit `M3: HOLD` / pending-attestation status while keeping overall `release:check` on HOLD.
// 2. Corrupt JSON in `examples/traces/<scenario>` MUST NOT throw unhandled SyntaxError out of `runReleaseCheck`,
//    failing closed with `"no M3 trace for <scenario>"`.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runReleaseCheck } from "../../../src/control/adapters/cli/release-check.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

describe("R10-06 (A1 Imp #3 / A2 Imp #3): release-check --c6b-merged M3 trusted-entry attestation HOLD", () => {
  it("does not report M3: ok under --c6b-merged from local .rerun.json verdict and chain_head alone without C6 R44a/R44b trusted-entry rerun attestation, emitting explicit M3 HOLD instead", () => {
    const dir = tmp("r10-06-m3-hold");
    for (const scenario of ["PRD-S1", "PRD-S3"]) {
      const sDir = join(dir, "examples/traces", scenario);
      mkdirSync(sDir, { recursive: true });
      const events = buildSmallFixedEventStream();
      const head = String(events[events.length - 1]!["hash"]);
      writeFileSync(join(sDir, "run.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
      writeFileSync(
        join(sDir, "run.rerun.json"),
        `${JSON.stringify({ verdict: "pass", chain_head: head })}\n`,
        "utf8",
      );
    }

    const res = runReleaseCheck({
      repoDir: dir,
      codeSha: "a".repeat(40),
      c6bMerged: true,
      nowMs: () => Date.parse("2026-11-29T12:00:00Z"),
      runner: () => ({ status: 0, stdout: "", stderr: "" }),
    });

    expect(res.ok).toBe(false);
    expect(res.exitCode).not.toBe(0);
    expect(res.output).not.toContain("M3: ok");
    expect(res.output).toMatch(/M3:\s*HOLD/i);
    expect(res.output).toMatch(/R44a|R44b|attestation/i);
  });

  it("rejects malformed JSON in examples/traces without throwing and reports missing M3 trace cleanly", () => {
    const dir = tmp("r10-06-m3-corrupt");
    const s1 = join(dir, "examples/traces/PRD-S1");
    const s3 = join(dir, "examples/traces/PRD-S3");
    mkdirSync(s1, { recursive: true });
    mkdirSync(s3, { recursive: true });
    writeFileSync(join(s1, "bad.jsonl"), "{not-json\n", "utf8");
    const events = buildSmallFixedEventStream();
    writeFileSync(join(s3, "run.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    writeFileSync(join(s3, "run.rerun.json"), "{not-json\n", "utf8");

    const res = runReleaseCheck({
      repoDir: dir,
      codeSha: "a".repeat(40),
      c6bMerged: true,
      nowMs: () => Date.parse("2026-11-29T12:00:00Z"),
      runner: () => ({ status: 0, stdout: "", stderr: "" }),
    });

    expect(res.ok).toBe(false);
    expect(res.errors).toContain("no M3 trace for PRD-S1");
    expect(res.errors).toContain("no M3 trace for PRD-S3");
    expect(res.output).not.toContain("M3: ok");
  });
});
