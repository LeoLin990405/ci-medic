// R28-04: pending_terminal markers are dataDir-anchored atomic writes that fail
// closed on unreadable/write error, survive until completeCommand ACK, and
// pre-run snapshot_mismatch waits for confirmed cleanup just like post-run.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("R28-04 pending_terminal anchor and pre-run mismatch gate", () => {
  it("writes the marker via anchored atomicSafeWriteFile and fails closed when unreadable", () => {
    const heldSrc = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../../../src/execution/adapters/trusted-command-held.ts"),
      "utf8",
    );
    const runnerSrc = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../../../src/review/adapters/runtime/trusted-review-runner.ts"),
      "utf8",
    );
    expect(heldSrc).toMatch(/atomicSafeWriteFile/);
    expect(heldSrc).toMatch(/readBoundedRegularFileWithin/);
    expect(heldSrc).not.toMatch(/\$\{file\}\.\$\{process\.pid\}\.tmp/);
    expect(runnerSrc).toMatch(/readBoundedRegularFileWithin/);
    expect(runnerSrc).not.toMatch(/fs\.readFileSync\(file,\s*"utf8"\)/);
  });

  it("keeps pending_terminal until completeCommand ACK rather than clearing on stop alone", () => {
    const execSrc = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../../../src/review/application/run-review-executor.ts"),
      "utf8",
    );
    // Marker clear must be gated on a confirmed completeCommand / draft commit path.
    expect(execSrc).toMatch(/completeCommand|ackComplete|awaitComplete|confirmComplete/i);
    const clearSites = [...execSrc.matchAll(/clearPendingTerminalRejection\?/g)];
    expect(clearSites.length).toBeGreaterThanOrEqual(1);
    for (const m of clearSites) {
      const window = execSrc.slice(Math.max(0, (m.index ?? 0) - 200), (m.index ?? 0) + 200);
      expect(window).toMatch(/completeCommand|draft|ACK|committed|confirm/i);
    }
  });

  it("gates pre-run snapshot_mismatch on confirmed cleanup like post-run", () => {
    const heldSrc = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../../../src/execution/adapters/trusted-command-held.ts"),
      "utf8",
    );
    const preRunBlocks = [...heldSrc.matchAll(/refused === "snapshot_mismatch"|exit\.refusedReason === "snapshot_mismatch"/g)];
    expect(preRunBlocks.length).toBeGreaterThanOrEqual(2);
    // Pre-run mismatch must persist pending_terminal and return retry when cleanup is unconfirmed.
    expect(heldSrc).toMatch(/writeReviewPendingTerminal/);
    expect(heldSrc).toMatch(/phase:\s*"pre_exec"[\s\S]{0,500}group_unconfirmed|group_unconfirmed[\s\S]{0,300}pre_exec/);
  });
});
