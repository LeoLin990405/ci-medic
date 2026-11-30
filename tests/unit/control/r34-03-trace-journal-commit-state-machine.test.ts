// R34-03 (A1 #3 + A2 #2): the trace journal is an explicit commit/rollback state machine. A
// directory fsync failure AFTER the committed rename may not let an in-memory rollback leave a
// `committed` journal over a mixed generation; an interrupted rollback must be recognizable as
// `rolling_back` and completed deterministically on restart. Backups are never deleted across an
// ambiguous committed state.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publishTraceFilesPinned, type CliStateFsOps } from "../../../src/control/adapters/cli/cli-state.js";

const LEAVES = ["trace.jsonl", "trace.head.json", "trace.md"] as const;

function freshOut(): string {
  const root = mkdtempSync(join(tmpdir(), "cimedic-r34-03-"));
  const out = join(root, "out");
  mkdirSync(out, { mode: 0o700 });
  return out;
}

function seed(out: string, body: string): void {
  for (const leaf of LEAVES) {
    writeFileSync(join(out, leaf), `${body}:${leaf}\n`, { mode: 0o644 });
  }
}

function filesOf(marker: string) {
  return LEAVES.map((leaf) => ({ leaf, content: `${marker}:${leaf}\n` }));
}

function idOf(path: string): { dev: number; ino: number } {
  const st = statSync(path);
  return { dev: st.dev, ino: st.ino };
}

function journalOf(out: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(out, ".trace-export.journal"), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function snapshotAll(out: string): Record<string, { body: string; dev: number; ino: number }> {
  const result: Record<string, { body: string; dev: number; ino: number }> = {};
  for (const leaf of LEAVES) {
    const st = statSync(join(out, leaf));
    result[leaf] = { body: readFileSync(join(out, leaf), "utf8"), dev: st.dev, ino: st.ino };
  }
  return result;
}

describe("R34-03 trace journal commit/rollback state machine", () => {
  it("recovers one generation after a committed-rename fsync failure and an interrupted rollback", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      const old = snapshotAll(out);
      let injected = false;
      let interrupted = false;
      const ops = {
        fsyncDirSync: () => {
          const journal = journalOf(out);
          if (!injected && journal && journal["phase"] === "committed") {
            injected = true;
            throw new Error("injected directory fsync failure after committed rename");
          }
        },
        beforeTraceRollbackStepForTest: () => {
          if (!interrupted) {
            interrupted = true;
            throw new Error("injected rollback interruption");
          }
        },
      } as CliStateFsOps;

      expect(() => publishTraceFilesPinned(out, filesOf("NEW"), 0o644, ops)).toThrow(/injected/i);
      expect(injected, "the committed-journal directory fsync must have been exercised").toBe(true);
      expect(interrupted, "the rollback must have been interrupted").toBe(true);
      const interruptedJournal = journalOf(out);
      expect(interruptedJournal, "the journal must survive the interrupted rollback").not.toBeNull();
      expect(interruptedJournal!["phase"]).toBe("rolling_back");

      let recoveredAllOld = false;
      const restartOps = {
        afterTraceRecoveryForTest: () => {
          recoveredAllOld = LEAVES.every(
            (leaf) => readFileSync(join(out, leaf), "utf8") === old[leaf]!.body,
          );
          expect(
            readdirSync(out).filter((name) => name.startsWith(".bak.")),
            "recovery must finish the rollback and remove the consumed backups",
          ).toEqual([]);
        },
      } as CliStateFsOps;
      publishTraceFilesPinned(out, filesOf("NEXT"), 0o644, restartOps);
      expect(recoveredAllOld, "restart must restore all 3 trace files from the ONE prior generation").toBe(true);
      for (const leaf of LEAVES) {
        expect(readFileSync(join(out, leaf), "utf8")).toBe(`NEXT:${leaf}\n`);
      }
      expect(existsSync(join(out, ".trace-export.journal"))).toBe(false);
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects an ambiguous committed journal without deleting any backup or touching the files", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      for (const leaf of LEAVES) renameBak(out, leaf);
      // The new generation is intentionally only partially present: trace.md is NOT the intended inode.
      writeFileSync(join(out, "trace.jsonl"), "NEW:trace.jsonl\n", { mode: 0o644 });
      writeFileSync(join(out, "trace.head.json"), "NEW:trace.head.json\n", { mode: 0o644 });
      writeFileSync(join(out, "trace.md"), "FOREIGN:trace.md\n", { mode: 0o644 });
      const jl = idOf(join(out, "trace.jsonl"));
      const jh = idOf(join(out, "trace.head.json"));
      const jm = idOf(join(out, "trace.md"));
      const before = snapshotAll(out);
      writeFileSync(
        join(out, ".trace-export.journal"),
        `${JSON.stringify({
          v: 1,
          phase: "committed",
          runId: "aabbccdd",
          files: [...LEAVES],
          backups: [
            { leaf: "trace.jsonl", bak: ".bak.aabbccdd.trace.jsonl" },
            { leaf: "trace.head.json", bak: ".bak.aabbccdd.trace.head.json" },
            { leaf: "trace.md", bak: ".bak.aabbccdd.trace.md" },
          ],
          installed: [...LEAVES],
          intended: [
            { leaf: "trace.jsonl", sourceDev: jl.dev, sourceIno: jl.ino },
            { leaf: "trace.head.json", sourceDev: jh.dev, sourceIno: jh.ino },
            // Deliberately wrong intent for trace.md: the committed generation cannot be proven.
            { leaf: "trace.md", sourceDev: jm.dev + 1, sourceIno: jm.ino + 1 },
          ],
        })}\n`,
        { mode: 0o600 },
      );
      expect(() => publishTraceFilesPinned(out, filesOf("NEXT"), 0o644)).toThrow(/committed|generation|journal/i);
      const after = snapshotAll(out);
      for (const leaf of LEAVES) {
        expect(after[leaf]!.body).toBe(before[leaf]!.body);
        expect(after[leaf]!.ino).toBe(before[leaf]!.ino);
      }
      for (const leaf of LEAVES) {
        expect(existsSync(join(out, `.bak.aabbccdd.${leaf}`)), "ambiguous committed backup must survive").toBe(true);
      }
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 30_000);

  it("rolls back a committing journal to the previous generation before accepting the next publish", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      const old = snapshotAll(out);
      for (const leaf of LEAVES) renameBak(out, leaf);
      for (const leaf of LEAVES) {
        writeFileSync(join(out, leaf), `NEW:${leaf}\n`, { mode: 0o644 });
      }
      const intended = LEAVES.map((leaf) => ({
        leaf,
        sourceDev: idOf(join(out, leaf)).dev,
        sourceIno: idOf(join(out, leaf)).ino,
      }));
      writeFileSync(
        join(out, ".trace-export.journal"),
        `${JSON.stringify({
          v: 1,
          phase: "committing",
          runId: "aabbccdd",
          files: [...LEAVES],
          backups: LEAVES.map((leaf) => ({ leaf, bak: `.bak.aabbccdd.${leaf}` })),
          installed: [...LEAVES],
          intended,
        })}\n`,
        { mode: 0o600 },
      );
      let recoveredAllOld = false;
      publishTraceFilesPinned(out, filesOf("NEXT"), 0o644, {
        afterTraceRecoveryForTest: () => {
          recoveredAllOld = LEAVES.every(
            (leaf) => readFileSync(join(out, leaf), "utf8") === old[leaf]!.body,
          );
        },
      } as CliStateFsOps);
      expect(recoveredAllOld).toBe(true);
      for (const leaf of LEAVES) {
        expect(readFileSync(join(out, leaf), "utf8")).toBe(`NEXT:${leaf}\n`);
      }
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 30_000);

  it("records backups that actually moved, including a file that appeared after the initial plan", () => {
    const out = freshOut();
    try {
      writeFileSync(join(out, "trace.jsonl"), "OLD:trace.jsonl\n", { mode: 0o644 });
      let journalBeforeInstall: Record<string, unknown> | null = null;
      const ops = {
        beforeTraceBackupMoveForTest: (leaf: string) => {
          if (leaf === "trace.head.json") {
            writeFileSync(join(out, "trace.head.json"), "LATE:trace.head.json\n", { mode: 0o644 });
          }
        },
        onTraceInstallRenameForTest: (index: number) => {
          if (index === 0) journalBeforeInstall = journalOf(out);
        },
      } as CliStateFsOps;
      publishTraceFilesPinned(out, filesOf("NEXT"), 0o644, ops);
      const journal = journalBeforeInstall as unknown as {
        backups: Array<{ leaf: string; bak: string }>;
      } | null;
      expect(journal).not.toBeNull();
      expect(journal!.backups.map((item) => item.leaf).sort()).toEqual(["trace.head.json", "trace.jsonl"]);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toBe("NEXT:trace.jsonl\n");
      expect(readFileSync(join(out, "trace.head.json"), "utf8")).toBe("NEXT:trace.head.json\n");
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 30_000);
});

function renameBak(out: string, leaf: string): void {
  renameSync(join(out, leaf), join(out, `.bak.aabbccdd.${leaf}`));
}
