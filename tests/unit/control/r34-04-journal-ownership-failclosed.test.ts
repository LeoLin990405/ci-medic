// R34-04 (A2 #3): every recovery journal descriptor is checked for owner and group/world-writability
// through fstat. A group/world-writable or legacy/unverifiable journal is refused FAIL CLOSED: the
// existing trace files, their inodes, and the journal itself all survive untouched.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publishTraceFilesPinned } from "../../../src/control/adapters/cli/cli-state.js";

const LEAVES = ["trace.jsonl", "trace.head.json", "trace.md"] as const;

function freshOut(): string {
  const root = mkdtempSync(join(tmpdir(), "cimedic-r34-04-"));
  const out = join(root, "out");
  mkdirSync(out, { mode: 0o700 });
  for (const leaf of LEAVES) {
    writeFileSync(join(out, leaf), `OLD:${leaf}\n`, { mode: 0o644 });
  }
  return out;
}

function filesOf(marker: string) {
  return LEAVES.map((leaf) => ({ leaf, content: `${marker}:${leaf}\n` }));
}

function snapshot(out: string) {
  return LEAVES.map((leaf) => {
    const st = statSync(join(out, leaf));
    return { leaf, body: readFileSync(join(out, leaf), "utf8"), dev: st.dev, ino: st.ino };
  });
}

function writeJournal(out: string, body: Record<string, unknown>, mode = 0o600): void {
  writeFileSync(join(out, ".trace-export.journal"), `${JSON.stringify(body)}\n`, { mode });
  chmodSync(join(out, ".trace-export.journal"), mode);
}

function intendedOf(out: string) {
  return LEAVES.map((leaf) => {
    const st = lstatSync(join(out, leaf));
    // These crafted journals claim the OLD files are the staged generation, so a rollback would
    // reclaim them; the ownership check must reject BEFORE that can happen.
    return { leaf, sourceDev: st.dev, sourceIno: st.ino };
  });
}

describe("R34-04 recovery journal ownership and legacy fail-closed", () => {
  it("refuses a group/world-writable recovery journal and leaves every file and inode untouched", () => {
    const out = freshOut();
    const before = snapshot(out);
    try {
      writeJournal(
        out,
        {
          v: 1,
          phase: "installing",
          runId: "aabbccdd",
          files: [...LEAVES],
          backups: [],
          installed: [],
          intended: intendedOf(out),
        },
        0o666,
      );
      expect(() => publishTraceFilesPinned(out, filesOf("NEW"), 0o644)).toThrow(/journal|ownership|writable|bounded/i);
      const after = snapshot(out);
      for (let i = 0; i < LEAVES.length; i += 1) {
        expect(after[i]!.body).toBe(before[i]!.body);
        expect(after[i]!.ino).toBe(before[i]!.ino);
      }
      expect(existsSync(join(out, ".trace-export.journal"))).toBe(true);
    } finally {
      chmodSync(join(out, ".trace-export.journal"), 0o600);
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("refuses a legacy journal without staged inode intent and leaves the old generation untouched", () => {
    const out = freshOut();
    const before = snapshot(out);
    try {
      writeJournal(out, {
        v: 1,
        phase: "installing",
        runId: "aabbccdd",
        files: [...LEAVES],
        backups: [],
        installed: ["trace.jsonl"],
      });
      expect(() => publishTraceFilesPinned(out, filesOf("NEW"), 0o644)).toThrow(/legacy|journal|unverifiable/i);
      const after = snapshot(out);
      for (let i = 0; i < LEAVES.length; i += 1) {
        expect(after[i]!.body).toBe(before[i]!.body);
        expect(after[i]!.ino).toBe(before[i]!.ino);
      }
      expect(readFileSync(join(out, ".trace-export.journal"), "utf8")).toContain('"installing"');
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);
});
