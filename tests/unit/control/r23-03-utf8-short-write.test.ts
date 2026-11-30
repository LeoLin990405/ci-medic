// R23-03: complete UTF-8 byte-loop writes; partial writes must not corrupt prior pending-kill / --out records.
import { closeSync, constants, fsyncSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { savePendingKill, type CliStateFsOps } from "../../../src/control/adapters/cli/cli-state.js";
import { writeUtf8BufferFully } from "../../../src/intake/application/utf8-fsync-write.js";

describe("R23-03 UTF-8 byte-loop atomic writers", () => {
  it("A1 #3: multi-chunk short write succeeds only after writing ALL utf8 bytes", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r23-03-loop-"));
  const path = join(tmp, "payload.txt");
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
    try {
      const payload = "ä".repeat(8);
      const buf = Buffer.from(payload, "utf8");
      let calls = 0;
      writeUtf8BufferFully(fd, payload, (f, b, off = 0, len = b.length - off) => {
        calls += 1;
        const slice = Math.min(2, len);
        return writeSyncSubset(f, b, off, slice);
      });
      expect(calls).toBeGreaterThan(1);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    expect(readFileSync(path, "utf8")).toBe("ä".repeat(8));
    rmSync(tmp, { recursive: true, force: true });
  });

  it("A1 #3: savePendingKill short-write then failure leaves prior JSON intact", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r23-03-pk-"));
    try {
      const prior = {
        idempotency_key: "kill-r23-prior01",
        scope: "global" as const,
        actor_role: "operator" as const,
        kill_id: "kill-0000000000000000000000000001",
      };
      savePendingKill(dataDir, prior);
      const priorPath = join(dataDir, "cli", "pending-kill", "kill-r23-prior01.json");
      const priorText = readFileSync(priorPath, "utf8");
      const updated = { ...prior, goal_ids: ["g_01JD00000000000000000000G1"] };
      let wrote = 0;
      const ops: CliStateFsOps = {
        writeBufferSync(fd, buffer, offset = 0, length = buffer.length - offset) {
          wrote += 1;
          if (wrote === 1) {
            return writeSyncSubset(fd, buffer, offset, Math.min(4, length));
          }
          const err = Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
          throw err;
        },
      };
      expect(() => savePendingKill(dataDir, updated, ops)).toThrow();
      expect(readFileSync(priorPath, "utf8")).toBe(priorText);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

function writeSyncSubset(fd: number, buffer: Buffer, offset: number, length: number): number {
  return writeSync(fd, buffer, offset, length, offset);
}