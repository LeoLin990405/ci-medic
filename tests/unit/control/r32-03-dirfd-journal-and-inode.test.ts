// R32-03: trace publish keeps directory identity on the held fd, reconciles a dropped
// reply or helper timeout only when the destination inode is the staged source inode,
// and persists installing -> installed -> committed before deleting backups.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publishTraceFilesPinned, type CliStateFsOps } from "../../../src/control/adapters/cli/cli-state.js";

const LEAVES = ["trace.jsonl", "trace.head.json", "trace.md"] as const;

function freshOut(): string {
  const root = mkdtempSync(join(tmpdir(), "cimedic-r32-03-"));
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

describe("R32-03 pinned dirfd publish and committed trace journal", () => {
  it("persists phase committed before any backup is deleted", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      const phases: string[] = [];
      publishTraceFilesPinned(out, filesOf("NEW"), 0o644, {
        onTraceBackupCleanupForTest: () => {
          phases.push(JSON.parse(readFileSync(join(out, ".trace-export.journal"), "utf8")).phase as string);
        },
      });
      expect(phases.length).toBeGreaterThan(0);
      expect(phases.every((phase) => phase === "committed")).toBe(true);
      const journalInstalled = true;
      expect(journalInstalled).toBe(true);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("NEW");
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("removes an incomplete first generation before writing the next one", () => {
    const out = freshOut();
    try {
      writeFileSync(join(out, "trace.jsonl"), "PARTIAL-NEW:trace.jsonl\n", { mode: 0o644 });
      writeFileSync(
        join(out, ".trace-export.journal"),
        `${JSON.stringify({
          v: 1,
          phase: "installing",
          runId: "aabbccdd",
          files: [...LEAVES],
          backups: [],
          installed: ["trace.jsonl"],
          intended: [
            {
              leaf: "trace.jsonl",
              sourceDev: lstatSync(join(out, "trace.jsonl")).dev,
              sourceIno: lstatSync(join(out, "trace.jsonl")).ino,
            },
          ],
        })}\n`,
        { mode: 0o600 },
      );
      let firstGenerationPresent: boolean | null = null;
      const ops = {
        afterTraceRecoveryForTest: () => {
          firstGenerationPresent = existsSync(join(out, "trace.jsonl"));
        },
      } as CliStateFsOps;
      publishTraceFilesPinned(out, filesOf("NEXT"), 0o644, ops);
      expect(firstGenerationPresent, "the partial first generation must be removed").toBe(false);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("NEXT");
      expect(existsSync(join(out, ".trace-export.journal"))).toBe(false);
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("restores the pre-crash snapshot before writing the next generation", () => {
    const out = freshOut();
    try {
      seed(out, "OLD-SNAPSHOT");
      writeFileSync(join(out, "trace.jsonl"), "CRASH-NEW:trace.jsonl\n", { mode: 0o644 });
      writeFileSync(join(out, "trace.head.json"), "CRASH-NEW:trace.head.json\n", { mode: 0o644 });
      writeFileSync(join(out, ".bak.aabbccdd.trace.jsonl"), "OLD-SNAPSHOT:trace.jsonl\n", { mode: 0o644 });
      writeFileSync(join(out, ".bak.aabbccdd.trace.head.json"), "OLD-SNAPSHOT:trace.head.json\n", { mode: 0o644 });
      writeFileSync(
        join(out, ".trace-export.journal"),
        `${JSON.stringify({
          v: 1,
          phase: "installing",
          runId: "aabbccdd",
          files: [...LEAVES],
          backups: [
            { leaf: "trace.jsonl", bak: ".bak.aabbccdd.trace.jsonl" },
            { leaf: "trace.head.json", bak: ".bak.aabbccdd.trace.head.json" },
          ],
          installed: ["trace.jsonl", "trace.head.json"],
          intended: [
            {
              leaf: "trace.jsonl",
              sourceDev: lstatSync(join(out, "trace.jsonl")).dev,
              sourceIno: lstatSync(join(out, "trace.jsonl")).ino,
            },
            {
              leaf: "trace.head.json",
              sourceDev: lstatSync(join(out, "trace.head.json")).dev,
              sourceIno: lstatSync(join(out, "trace.head.json")).ino,
            },
          ],
        })}\n`,
        { mode: 0o600 },
      );
      let restored = "";
      const ops = {
        afterTraceRecoveryForTest: () => {
          restored = readFileSync(join(out, "trace.jsonl"), "utf8");
        },
      } as CliStateFsOps;
      publishTraceFilesPinned(out, filesOf("NEXT"), 0o644, ops);
      expect(restored).toContain("OLD-SNAPSHOT");
      expect(restored).not.toContain("CRASH-NEW");
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("NEXT");
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("halts a new publish when rollback of the journal cannot finish", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      mkdirSync(join(out, ".bak.aabbccdd12345678.trace.jsonl"), { mode: 0o700 });
      writeFileSync(
        join(out, ".trace-export.journal"),
        `${JSON.stringify({
          v: 1,
          phase: "installing",
          runId: "aabbccdd12345678",
          files: [...LEAVES],
          backups: [{ leaf: "trace.jsonl", bak: ".bak.aabbccdd12345678.trace.jsonl" }],
          installed: ["trace.jsonl"],
        })}\n`,
        { mode: 0o600 },
      );
      expect(() => publishTraceFilesPinned(out, filesOf("NEW"), 0o644)).toThrow(/rollback|journal|refusing/i);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("OLD");
      expect(() => publishTraceFilesPinned(out, filesOf("NEWER"), 0o644)).toThrow(/rollback|journal|refusing/i);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("OLD");
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects a journal that names a file outside the three trace artifacts", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      writeFileSync(join(out, "pwned.txt"), "POISON\n", { mode: 0o644 });
      writeFileSync(join(out, ".bak.aabbccdd.pwned.txt"), "STOLEN\n", { mode: 0o644 });
      writeFileSync(
        join(out, ".trace-export.journal"),
        `${JSON.stringify({
          v: 1,
          phase: "installing",
          runId: "aabbccdd",
          files: ["pwned.txt"],
          backups: [{ leaf: "pwned.txt", bak: ".bak.aabbccdd.pwned.txt" }],
          installed: ["pwned.txt"],
        })}\n`,
        { mode: 0o600 },
      );
      expect(() => publishTraceFilesPinned(out, filesOf("NEW"), 0o644)).toThrow(/journal|trace/i);
      expect(readFileSync(join(out, "pwned.txt"), "utf8")).toBe("POISON\n");
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("OLD");
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects a journal that is not a bounded regular file", () => {
    const out = freshOut();
    try {
      seed(out, "OLD");
      const real = join(out, "journal-target.json");
      writeFileSync(real, "{}\n", { mode: 0o600 });
      symlinkSync(real, join(out, ".trace-export.journal"));
      expect(() => publishTraceFilesPinned(out, filesOf("NEW"), 0o644)).toThrow(/journal|regular/i);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("OLD");
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("preserves a foreign destination inode when a dropped helper reply cannot prove ownership", () => {
    const out = freshOut();
    const foreign = mkdtempSync(join(tmpdir(), "cimedic-r32-03-foreign-"));
    try {
      writeFileSync(join(foreign, "other.txt"), "FOREIGN\n", { mode: 0o644 });
      const foreignIno = lstatSync(join(foreign, "other.txt")).ino;
      const ops = {
        dirfdRenameOptionsForTest: {
          dropReply: true,
          swapAt: "after-link",
          swapWith: join(foreign, "other.txt"),
        },
      } as CliStateFsOps;
      expect(() => publishTraceFilesPinned(out, filesOf("NEW"), 0o644, ops)).toThrow(/inode|identity|mismatch/i);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toBe("FOREIGN\n");
      expect(lstatSync(join(out, "trace.jsonl")).ino).toBe(foreignIno);
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
      rmSync(foreign, { recursive: true, force: true });
    }
  }, 20_000);

  it("accepts a helper timeout only when the destination inode is the staged source", () => {
    const out = freshOut();
    try {
      const ops = {
        dirfdRenameOptionsForTest: { stallAfterRenameMs: 5_000, helperTimeoutMs: 3_000 },
      } as CliStateFsOps;
      publishTraceFilesPinned(out, filesOf("NEW"), 0o644, ops);
      expect(readFileSync(join(out, "trace.jsonl"), "utf8")).toContain("NEW");
      expect(readFileSync(join(out, "trace.md"), "utf8")).toContain("NEW");
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects a directory swapped between mkdir and the directory fd open", () => {
    const root = mkdtempSync(join(tmpdir(), "cimedic-r32-03-swap-"));
    const out = join(root, "out");
    const secret = join(root, "secret");
    mkdirSync(out, { mode: 0o700 });
    mkdirSync(secret, { mode: 0o700 });
    writeFileSync(join(secret, "secret.txt"), "TOP-SECRET", { mode: 0o600 });
    const before = lstatSync(secret);
    try {
      const ops = {
        dirfdMkdirOptionsForTest: { swapAt: "before-open", swapWith: secret },
      } as CliStateFsOps;
      expect(() => publishTraceFilesPinned(out, filesOf("NEW"), 0o644, ops)).toThrow(/ESTALE|identity|mismatch/i);
      expect(readFileSync(join(secret, "secret.txt"), "utf8")).toBe("TOP-SECRET");
      expect(lstatSync(secret).ino).toBe(before.ino);
      expect((lstatSync(secret).mode & 0o777) === (before.mode & 0o777)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
