// R31-02: after the group probe returns EPERM, a dead leader (ESRCH) is not proof the group is empty.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { terminateProcessGroupAndWait } from "../../../src/intake/adapters/local-ci/command-runner-factory.js";

const MEMBER = 424243;

function errno(code: string): Error {
  return Object.assign(new Error(code), { code });
}

describe("R31-02 EPERM plus leader ESRCH does not clear a live group", () => {
  it("keeps cleanup unconfirmed while a group member is still alive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cimedic-r31-02-"));
    const runId = "r31epermleaderesrch01";
    writeFileSync(join(dir, `${runId}.scope`), "", { mode: 0o600 });
    let inspected = false;
    try {
      const result = await terminateProcessGroupAndWait(
        424242,
        runId,
        Promise.resolve(),
        {
          signalGroup: () => {
            throw errno("EPERM");
          },
          signalLeader: () => {
            throw errno("ESRCH");
          },
          signalDescendant: () => undefined,
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
          verifyDescendantIdentity: () => "gone" as const,
          inspectProcessGroup: () => {
            inspected = true;
            return {
              status: "members" as const,
              members: [{ pid: MEMBER, startTime: "9", pgid: 424242, tagged: true }],
            };
          },
          maxWaitMs: 5_000,
          pollMs: 20,
        },
        null,
        { scopeDir: dir, scopeFilename: `${runId}.scope` },
        { confinementKind: "bwrap", custodyTag: null },
        () => ({ ok: true as const }),
      );
      expect(result.confirmed, `group must stay unconfirmed: ${JSON.stringify(result)}`).toBe(false);
      expect(JSON.stringify(result), "leader ESRCH must not be reported as an empty group").not.toMatch(
        /confirmed":true|pgroup_empty|group_empty/,
      );
      expect(inspected, "a live member must still be examined after leader ESRCH").toBe(true);
      expect(result.reason ?? "", "leader ESRCH must not be reported as an empty group").not.toMatch(/empty/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
