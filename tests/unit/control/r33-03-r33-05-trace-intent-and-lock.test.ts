// R33-03/R33-04: the trace installer persists the intended staged (dev, ino) BEFORE the first
// rename, recovers the post-install/pre-progress window, and never unlinks a foreign inode.
// R33-05: the export lock and journal are opened relative to the verified directory fd; a missing
// or swapped lock entry is a hard mismatch, and a swapped-out decoy directory never receives the lock.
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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publishTraceFilesPinned, type CliStateFsOps } from "../../../src/control/adapters/cli/cli-state.js";

const LEAVES = ["trace.jsonl", "trace.head.json", "trace.md"] as const;

function freshOut(): string {
  const root = mkdtempSync(join(tmpdir(), "cimedic-r33-03-"));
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

function devInoOf(path: string): { dev: number; ino: number } {
  const st = statSync(path);
  return { dev: st.dev, ino: st.ino };
}

describe("R33-03 trace install intent and foreign-inode-safe rollback", () => {
  it("persists intended staged source inodes before the first install rename", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      let journal: Record<string, unknown> | null = null;
      const ops = {
        onTraceInstallRenameForTest: (index: number) => {
          if (index === 0) {
            journal = JSON.parse(readFileSync(join(out, ".trace-export.journal"), "utf8")) as Record<string, unknown>;
          }
        },
      } as CliStateFsOps;
      publishTraceFilesPinned(out, filesOf("NEW"), 0o644, ops);
      expect(journal, "the journal must exist before the first install rename").not.toBeNull();
      const body = journal as unknown as {
        installed: string[];
        intended: Array<{ leaf: string; sourceDev: number; sourceIno: number }>;
      };
      expect(body.installed).toEqual([]);
      expect(Array.isArray(body.intended)).toBe(true);
      expect(body.intended.length).toBe(3);
      for (const item of body.intended) {
        expect(LEAVES).toContain(item.leaf as (typeof LEAVES)[number]);
        expect(typeof item.sourceDev).toBe("number");
        expect(typeof item.sourceIno).toBe("number");
      }
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("rolls back a first-generation file installed before its journal progress write", () => {
    const out = freshOut();
    try {
      writeFileSync(join(out, "trace.jsonl"), "CRASH-NEW:trace.jsonl\n", { mode: 0o644 });
      const installed = devInoOf(join(out, "trace.jsonl"));
      writeFileSync(
        join(out, ".trace-export.journal"),
        `${JSON.stringify({
          v: 1,
          phase: "installing",
          runId: "aabbccdd",
          files: [...LEAVES],
          backups: [],
          installed: [],
          intended: [{ leaf: "trace.jsonl", sourceDev: installed.dev, sourceIno: installed.ino }],
        })}\n`,
        { mode: 0o600 },
      );
      let recovered = false;
      const ops = {
        afterTraceRecoveryForTest: () => {
          recovered = true;
          expect(existsSync(join(out, "trace.jsonl"))).toBe(false);
        },
        beforeTraceFilePublishForTest: () => {
          throw new Error("next export failed");
        },
      } as CliStateFsOps;
      expect(() => publishTraceFilesPinned(out, filesOf("NEXT"), 0o644, ops)).toThrow(/next export failed/);
      expect(recovered).toBe(true);
      expect(existsSync(join(out, "trace.jsonl"))).toBe(false);
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("restores the pre-crash generation when the crash happened after a backup rename", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      renameSync(join(out, "trace.jsonl"), join(out, ".bak.aabbccdd.trace.jsonl"));
      writeFileSync(join(out, "trace.jsonl"), "CRASH-NEW:trace.jsonl\n", { mode: 0o644 });
      const installed = devInoOf(join(out, "trace.jsonl"));
      writeFileSync(
        join(out, ".trace-export.journal"),
        `${JSON.stringify({
          v: 1,
          phase: "installing",
          runId: "aabbccdd",
          files: [...LEAVES],
          backups: [{ leaf: "trace.jsonl", bak: ".bak.aabbccdd.trace.jsonl" }],
          installed: [],
          intended: [{ leaf: "trace.jsonl", sourceDev: installed.dev, sourceIno: installed.ino }],
        })}\n`,
        { mode: 0o600 },
      );
      expect(() =>
        publishTraceFilesPinned(out, filesOf("NEXT"), 0o644, {
          beforeTraceFilePublishForTest: () => {
            throw new Error("next export failed");
          },
        } as CliStateFsOps),
      ).toThrow(/next export failed/);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("OLD");
      expect(existsSync(join(out, ".bak.aabbccdd.trace.jsonl"))).toBe(false);
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("leaves a pre-existing target intact when a planned backup was never created", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      writeFileSync(
        join(out, ".trace-export.journal"),
        `${JSON.stringify({
          v: 1,
          phase: "installing",
          runId: "aabbccdd",
          files: [...LEAVES],
          backups: [{ leaf: "trace.jsonl", bak: ".bak.aabbccdd.trace.jsonl" }],
          installed: [],
          intended: [{ leaf: "trace.jsonl", sourceDev: 1, sourceIno: 1 }],
        })}\n`,
        { mode: 0o600 },
      );
      publishTraceFilesPinned(out, filesOf("NEXT"), 0o644);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("NEXT");
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("preserves a foreign destination inode and contents on uncertain install rollback", () => {
    const out = freshOut();
    const foreignDir = mkdtempSync(join(tmpdir(), "cimedic-r33-03-foreign-"));
    try {
      writeFileSync(join(foreignDir, "other.txt"), "FOREIGN\n", { mode: 0o644 });
      const foreignIno = lstatSync(join(foreignDir, "other.txt")).ino;
      const ops = {
        dirfdRenameOptionsForTest: {
          dropReply: true,
          swapAt: "after-link",
          swapWith: join(foreignDir, "other.txt"),
        },
      } as CliStateFsOps;
      expect(() => publishTraceFilesPinned(out, filesOf("NEW"), 0o644, ops)).toThrow(/inode|identity|mismatch/i);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toBe("FOREIGN\n");
      expect(lstatSync(join(out, "trace.jsonl")).ino).toBe(foreignIno);
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
      rmSync(foreignDir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("R33-05 verified-dirfd lock and journal", () => {
  it("fails closed when the trace export lock entry disappears after acquisition", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      const ops = {
        afterTraceLockAcquiredForTest: () => {
          unlinkSync(join(out, ".trace-export.lock"));
        },
      } as CliStateFsOps;
      expect(() => publishTraceFilesPinned(out, filesOf("NEW"), 0o644, ops)).toThrow(/lock/i);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("OLD");
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("does not create the lock or trace files in a directory swapped in before lock open", () => {
    const root = mkdtempSync(join(tmpdir(), "cimedic-r33-05-swap-"));
    const out = join(root, "out");
    const decoy = join(root, "decoy");
    mkdirSync(out, { mode: 0o700 });
    mkdirSync(decoy, { mode: 0o700 });
    try {
      const ops = {
        afterTraceDirPinnedForTest: () => {
          renameSync(out, `${out}.pinned`);
          renameSync(decoy, out);
        },
      } as CliStateFsOps;
      try {
        publishTraceFilesPinned(out, filesOf("NEW"), 0o644, ops);
      } catch {
        // Failing closed on the detected swap is also acceptable.
      }
      expect(readdirSync(out), "the swapped-in decoy must stay empty").toEqual([]);
      expect(existsSync(join(out, ".trace-export.lock"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects an oversized trace journal before parsing it", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      writeFileSync(join(out, ".trace-export.journal"), "x".repeat(65_537), { mode: 0o600 });
      expect(() => publishTraceFilesPinned(out, filesOf("NEW"), 0o644)).toThrow(/journal|bounded|regular/i);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("OLD");
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("reads the journal through a bounded O_NOFOLLOW handle on the pinned directory fd", () => {
    const src = readFileSync(join(import.meta.dirname, "../../../src/control/adapters/cli/cli-state.ts"), "utf8");
    const body = src.slice(src.indexOf("function readTraceExportJournal"), src.indexOf("export function publishTraceFilesPinned"));
    expect(body).toContain("readBoundedRegularFileNoFollow");
    expect(body).not.toContain("readFileSync(journalName");
    expect(body).not.toContain("lstatSync(journalName)");
  });
});
