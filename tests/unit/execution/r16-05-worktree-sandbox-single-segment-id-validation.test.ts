// R16-05 (Auditor 2 C4 / C6-FAC-02, C6-INT-01/03, D-2):
// WorktreeSandbox.prepare() / dispose() (and FsReviewCopyPreparer.prepareCopies() / dispose())
// MUST strictly validate taskId / outboxId / goalId as single-segment safe identifiers (no `/`, `\`,
// `..`, `.`, empty string, or control characters) BEFORE `path.join` or any filesystem operation,
// and anchor recursive deletion strictly inside `<dataDir>/workspaces/<taskId>` (never escaping to sibling dirs).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorktreeSandbox } from "../../../src/execution/adapters/sandbox/worktree-sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import { createFsReviewCopyPreparer } from "../../../src/review/adapters/runtime/fs-review-copy.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function makeNoopVcs(): Vcs {
  return {
    async initIntegrationRepo() {},
    async listTree() { return []; },
    async exportTree() {},
    async computeTreeHash() { return "0".repeat(40); },
    async hashFileNoWrite() { return "0".repeat(40); },
    async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
    async diffNames() { return []; },
    async diffText() { return ""; },
    async countObjects() { return 0; },
  };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R16-05: Strict single-segment taskId/outboxId validation and anchored workspace cleanup", () => {
  it("rejects traversal and multi-segment taskId values ('../blobs', 'a/..', 'a/b', '..\\\\blobs', '.', '..', '', control chars) in WorktreeSandbox.prepare() BEFORE touching sibling blobs/ or workspaces/ (A2 C4)", async () => {
    const root = makeTempDir("cimedic-r16-05-ws-");
    const dataDir = path.join(root, "data");
    const blobsDir = path.join(dataDir, "blobs");
    const blobsFile = path.join(blobsDir, "precious.txt");
    const siblingTaskDir = path.join(dataDir, "workspaces", "t_sibling");
    const siblingFile = path.join(siblingTaskDir, "keep.txt");
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.mkdirSync(siblingTaskDir, { recursive: true });
    fs.writeFileSync(blobsFile, "DO NOT DELETE", "utf8");
    fs.writeFileSync(siblingFile, "SIBLING DATA", "utf8");

    const sandbox = createWorktreeSandbox({ dataDir, probeSeatbelt: false }, makeNoopVcs());
    const maliciousTaskIds = [
      "../blobs",
      "a/..",
      "a/b",
      "..\\blobs",
      ".",
      "..",
      "",
      "t\0evil",
      "t\nevil",
      "t\revil",
    ];

    for (const badTaskId of maliciousTaskIds) {
      await expect(
        sandbox.prepare({
          goalId: "g_r16_05",
          taskId: badTaskId,
          outboxId: "o_r16_05_ok",
          baseCommit: "a".repeat(40),
        }),
      ).rejects.toThrow();
    }

    // Sibling <dataDir>/blobs/ and <dataDir>/workspaces/t_sibling/ MUST remain completely untouched!
    expect(fs.readFileSync(blobsFile, "utf8")).toBe("DO NOT DELETE");
    expect(fs.readFileSync(siblingFile, "utf8")).toBe("SIBLING DATA");
    expect(fs.existsSync(path.join(blobsDir, "tree"))).toBe(false);
    expect(fs.existsSync(path.join(blobsDir, "tmp"))).toBe(false);
    expect(fs.existsSync(path.join(blobsDir, ".cimedic"))).toBe(false);
  });

  it("rejects traversal and multi-segment outboxId values in WorktreeSandbox.prepare() and anchors valid dispose() strictly within <dataDir>/workspaces/<taskId> (A2 C4)", async () => {
    const root = makeTempDir("cimedic-r16-05-ob-");
    const dataDir = path.join(root, "data");
    const blobsDir = path.join(dataDir, "blobs");
    const blobsFile = path.join(blobsDir, "precious.txt");
    const siblingTaskDir = path.join(dataDir, "workspaces", "t_other");
    const siblingFile = path.join(siblingTaskDir, "keep.txt");
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.mkdirSync(siblingTaskDir, { recursive: true });
    fs.writeFileSync(blobsFile, "BLOBS INTACT", "utf8");
    fs.writeFileSync(siblingFile, "OTHER TASK INTACT", "utf8");

    const sandbox = createWorktreeSandbox({ dataDir, probeSeatbelt: false }, makeNoopVcs());
    const maliciousOutboxIds = [
      "../tree",
      "../../blobs",
      "a/..",
      "a/b",
      "..\\tree",
      ".",
      "..",
      "",
      "o\0bad",
      "o\nbad",
    ];

    for (const badOutboxId of maliciousOutboxIds) {
      await expect(
        sandbox.prepare({
          goalId: "g_r16_05",
          taskId: "t_valid",
          outboxId: badOutboxId,
          baseCommit: "a".repeat(40),
        }),
      ).rejects.toThrow();
    }

    // Positive control: valid single-segment IDs prepare & dispose cleanly without touching siblings
    const prepared = await sandbox.prepare({
      goalId: "g_r16_05",
      taskId: "t_valid",
      outboxId: "o_valid",
      baseCommit: "a".repeat(40),
    });
    expect(fs.existsSync(prepared.workspace.rootDir)).toBe(true);
    await prepared.dispose({ retainHintsOnly: true });
    expect(fs.existsSync(prepared.workspace.treeDir)).toBe(false);
    expect(fs.existsSync(prepared.workspace.metaDir)).toBe(true);
    await prepared.dispose();
    expect(fs.existsSync(prepared.workspace.rootDir)).toBe(false);
    expect(fs.readFileSync(blobsFile, "utf8")).toBe("BLOBS INTACT");
    expect(fs.readFileSync(siblingFile, "utf8")).toBe("OTHER TASK INTACT");
  });

  it("FsReviewCopyPreparer rejects traversal taskId/outboxId/goalId BEFORE touching <dataDir>/blobs or sibling reviews (A2 C4)", async () => {
    const root = makeTempDir("cimedic-r16-05-rev-");
    const dataDir = path.join(root, "data");
    const blobsDir = path.join(dataDir, "blobs");
    const blobsFile = path.join(blobsDir, "precious.txt");
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.writeFileSync(blobsFile, "REVIEW BLOBS INTACT", "utf8");

    const preparer = createFsReviewCopyPreparer({ dataDir, vcs: makeNoopVcs() });
    await expect(
      preparer.prepareCopies({
        goalId: "g_rev",
        taskId: "../blobs",
        outboxId: ".",
        baseCommit: "a".repeat(40),
        headCommit: "b".repeat(40),
      }),
    ).rejects.toThrow();
    await expect(
      preparer.prepareCopies({
        goalId: "g_rev",
        taskId: "t_rev",
        outboxId: "../../blobs",
        baseCommit: "a".repeat(40),
        headCommit: "b".repeat(40),
      }),
    ).rejects.toThrow();
    await expect(
      preparer.prepareCopies({
        goalId: "../evil",
        taskId: "t_rev",
        outboxId: "o_rev",
        baseCommit: "a".repeat(40),
        headCommit: "b".repeat(40),
      }),
    ).rejects.toThrow();

    expect(fs.readFileSync(blobsFile, "utf8")).toBe("REVIEW BLOBS INTACT");
  });
});
