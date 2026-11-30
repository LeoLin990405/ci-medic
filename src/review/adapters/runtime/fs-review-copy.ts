// Filesystem ReviewCopyPreparer adapter (C6-REV-01a, C6-REV-05a [e] / R19, C6-REV-06a).
// Exports fresh base and head copies from integration repo, scans head tree & unredacted diff secrets,
// and replaces every file matching test_globs in head copy with base's copy (delete then copy).
import fs from "node:fs";
import path from "node:path";
import {
  assertSafeSingleSegmentId,
  createGitVcs,
  ensureSafeDirWithin,
  readBoundedRegularFileWithin,
  safeRmWithin,
  writeExclusivePinnedFileWithin,
  type Vcs,
} from "../../../execution/index.js";
import { redact } from "../../../shared-kernel/index.js";
import {
  DEFAULT_TEST_GLOBS,
  findFocusOrSkipMarker,
  matchReviewGlob,
  type DiffSecretHit,
  type FocusSkipScanFinding,
  type HeadTreeFile,
} from "../../domain/static-checks.js";
import type { PreparedReviewCopies, ReviewCopyPreparer } from "../../ports/review-runtime.js";

function listRelativeFiles(rootDir: string): string[] {
  const out: string[] = [];
  function walk(absDir: string, prefix: string): void {
    if (!fs.existsSync(absDir)) return;
    for (const name of fs.readdirSync(absDir).sort()) {
      const full = path.join(absDir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        out.push(rel);
      }
    }
  }
  walk(rootDir, "");
  return out;
}

function scanDiffSecretsByFile(diffText: string, knownSecrets: readonly string[]): DiffSecretHit[] {
  const hits: DiffSecretHit[] = [];
  const seen = new Set<string>();
  let currentFile = "(diff)";

  const recordLineHits = (rawFile: string, text: string): void => {
    const red = redact(text, knownSecrets);
    if (red.hits.length === 0) return;
    const safeFile = redact(rawFile, knownSecrets).text;
    for (const hit of red.hits) {
      const key = `${safeFile}:${hit.kind}`;
      if (!seen.has(key)) {
        seen.add(key);
        hits.push({ path: safeFile, kind: hit.kind });
      }
    }
  };

  for (const line of diffText.split("\n")) {
    const fileHeader = /^\+\+\+\s+b\/(.+)$/.exec(line);
    if (fileHeader && fileHeader[1]) {
      currentFile = fileHeader[1];
      recordLineHits(currentFile, currentFile);
      continue;
    }
    const oldHeader = /^---\s+a\/(.+)$/.exec(line);
    if (oldHeader && oldHeader[1]) {
      recordLineHits(oldHeader[1], oldHeader[1]);
      continue;
    }
    if (line.startsWith("diff --git ") || line.startsWith("rename from ") || line.startsWith("rename to ")) {
      recordLineHits(currentFile, line);
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    recordLineHits(currentFile, line.slice(1));
  }
  return hits;
}

function scanChangedHeadFilesForSecrets(
  headDir: string,
  changedPaths: readonly string[],
  knownSecrets: readonly string[],
  existingHits: readonly DiffSecretHit[],
): DiffSecretHit[] {
  const hits: DiffSecretHit[] = [...existingHits];
  const seen = new Set<string>(existingHits.map((h) => `${h.path}:${h.kind}`));

  const recordHits = (relPath: string, text: string): void => {
    const red = redact(text, knownSecrets);
    if (red.hits.length === 0) return;
    const safeRel = redact(relPath, knownSecrets).text;
    for (const hit of red.hits) {
      const key = `${safeRel}:${hit.kind}`;
      if (!seen.has(key)) {
        seen.add(key);
        hits.push({ path: safeRel, kind: hit.kind });
      }
    }
  };

  for (const rel of changedPaths) {
    // R4-4 (A1-#4 / A2-C7): Always scan relative path itself before reading file bytes
    recordHits(rel, rel);
    const full = path.join(headDir, rel);
    let st: ReturnType<typeof fs.lstatSync>;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      try {
        recordHits(rel, fs.readlinkSync(full, "utf8"));
      } catch {
        // ignore unreadable symlink target
      }
      continue;
    }
    if (!st.isFile()) continue;
    const bytes = fs.readFileSync(full);
    if (bytes.byteLength === 0) continue;
    recordHits(rel, Buffer.from(bytes).toString("utf8"));
    // Binary/NUL files are not decoded cleanly in text diffs ('Binary files differ'); scan raw latin1 bytes too (Auditor2 C9).
    let hasNulOrNonAscii = false;
    const scanLen = Math.min(bytes.byteLength, 8192);
    for (let i = 0; i < scanLen; i += 1) {
      const b = bytes[i] ?? 0;
      if (b === 0 || b >= 0x80) {
        hasNulOrNonAscii = true;
        break;
      }
    }
    if (hasNulOrNonAscii) {
      recordHits(rel, Buffer.from(bytes).toString("latin1"));
    }
  }
  return hits;
}

function replaceHeadTestFilesFromBase(
  trustedBaseDir: string,
  trustedHeadDir: string,
  headFiles: readonly string[],
  globs: readonly string[],
): void {
  // R21-03 (A1 #3): anchor delete/mkdir/copy under pinned dirfd chains (O_NOFOLLOW).
  for (const rel of headFiles) {
    if (globs.some((g) => matchReviewGlob(rel, g))) {
      safeRmWithin(trustedHeadDir, path.join(trustedHeadDir, rel));
    }
  }
  const baseFiles = listRelativeFiles(trustedBaseDir);
  for (const rel of baseFiles) {
    if (globs.some((g) => matchReviewGlob(rel, g))) {
      const srcPath = path.join(trustedBaseDir, rel);
      const destPath = path.join(trustedHeadDir, rel);
      ensureSafeDirWithin(trustedHeadDir, path.dirname(destPath), 0o700);
      const read = readBoundedRegularFileWithin(trustedBaseDir, srcPath, 64 * 1024 * 1024);
      if (!read.ok) {
        throw new Error(`REVIEW_COPY_UNREADABLE: ${rel}: ${read.code}`);
      }
      writeExclusivePinnedFileWithin(trustedHeadDir, destPath, read.bytes, 0o644);
    }
  }
}

const STATIC_SCAN_IN_MEMORY_LIMIT_BYTES = 1024 * 1024;
const LARGE_FILE_SCAN_CHUNK_BYTES = 64 * 1024;
const LARGE_FILE_SCAN_OVERLAP_CHARS = 256;

const fsReadSyncChunk = (
  fs as unknown as {
    readSync(
      fd: number,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
    ): number;
  }
).readSync;

/**
 * R17-05 (A1 C8 / C6-REV-05, D-5): Bounded chunked streaming scan with sliding boundary overlap
 * for head-tree files > 1 MiB. Uses O(1) heap (64 KiB read buffer + 256-char overlap), catches
 * markers split across chunk seams, and fails closed if the file cannot be read!
 */
function scanLargeFileForFocusOrSkipSync(fullPath: string, relPath: string): FocusSkipScanFinding | null {
  const fsConst = fs.constants as unknown as Record<string, number | undefined>;
  const openNumeric = fs.openSync as unknown as (p: string, flags: number) => number;
  const openFlags = (fsConst["O_RDONLY"] ?? 0) | (fsConst["O_NOFOLLOW"] ?? 0);
  let fd: number | null = null;
  try {
    fd = openNumeric(fullPath, openFlags);
    const buf = new Uint8Array(LARGE_FILE_SCAN_CHUNK_BYTES);
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let overlap = "";
    let isContinuation = false;
    while (true) {
      const bytesRead = fsReadSyncChunk(fd, buf, 0, buf.byteLength, null);
      if (bytesRead <= 0) break;
      const chunkText = decoder.decode(buf.subarray(0, bytesRead), { stream: true });
      if (chunkText.length === 0) continue;
      const window = overlap + chunkText;
      const label = findFocusOrSkipMarker(window, isContinuation);
      if (label !== null) {
        return { path: relPath, label };
      }
      if (window.length > LARGE_FILE_SCAN_OVERLAP_CHARS) {
        overlap = window.slice(-LARGE_FILE_SCAN_OVERLAP_CHARS);
        isContinuation = true;
      } else {
        overlap = window;
      }
    }
    const trailing = decoder.decode();
    if (trailing.length > 0) {
      const label = findFocusOrSkipMarker(overlap + trailing, isContinuation);
      if (label !== null) {
        return { path: relPath, label };
      }
    }
    return null;
  } catch {
    return { path: relPath, label: "unreadable_for_static_scan" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function createFsReviewCopyPreparer(config: {
  readonly dataDir: string;
  readonly vcs?: Vcs;
}): ReviewCopyPreparer {
  const vcs = config.vcs ?? createGitVcs({ dataDir: config.dataDir });

  return {
    async prepareCopies(params): Promise<PreparedReviewCopies> {
      // R16-05 (A2 C4): Strictly validate single-segment IDs BEFORE path.join or any deletion!
      const goalId = assertSafeSingleSegmentId(params.goalId, "goalId");
      const taskId = assertSafeSingleSegmentId(params.taskId, "taskId");
      const outboxId = assertSafeSingleSegmentId(params.outboxId, "outboxId");

      const repoDir = path.join(config.dataDir, "repos", `${goalId}.git`);
      const reviewsRoot = ensureSafeDirWithin(config.dataDir, path.join(config.dataDir, "reviews"), 0o700);
      const reviewTaskRoot = ensureSafeDirWithin(reviewsRoot, path.join(reviewsRoot, taskId), 0o700);
      const reviewRoot = path.join(reviewTaskRoot, outboxId);
      const relReview = path.relative(reviewTaskRoot, reviewRoot);
      if (!relReview || relReview !== outboxId || relReview.includes(path.sep)) {
        throw new Error(`Review copy root escapes <dataDir>/reviews/${taskId} (${params.outboxId})`);
      }

      // Verify ALL ancestors from trusted reviewTaskRoot (<outboxId>) have zero symlinks BEFORE deleting (R2-6, R16-05)
      safeRmWithin(reviewTaskRoot, reviewRoot);
      const safeReviewRoot = ensureSafeDirWithin(reviewTaskRoot, reviewRoot, 0o700);
      const baseDir = path.join(safeReviewRoot, "base");
      const headDir = path.join(safeReviewRoot, "head");
      const safeBaseDir = ensureSafeDirWithin(safeReviewRoot, baseDir, 0o700);
      const safeHeadDir = ensureSafeDirWithin(safeReviewRoot, headDir, 0o700);

      await vcs.exportTree(repoDir, params.baseCommit, safeBaseDir);
      await vcs.exportTree(repoDir, params.headCommit, safeHeadDir);

      const changedPaths = await vcs.diffNames(repoDir, params.baseCommit, params.headCommit);
      const rawDiff = await vcs.diffText(repoDir, params.baseCommit, params.headCommit);
      const knownSecrets = params.knownSecrets ?? [];
      const textDiffSecrets = scanDiffSecretsByFile(rawDiff, knownSecrets);
      const diffSecrets = scanChangedHeadFilesForSecrets(safeHeadDir, changedPaths, knownSecrets, textDiffSecrets);

      // Collect head tree text files BEFORE test-file replacement for Stage 1 static marker scan
      const headFiles = listRelativeFiles(safeHeadDir);
      const headTreeFiles: HeadTreeFile[] = [];
      const largeFileFocusSkipFindings: FocusSkipScanFinding[] = [];
      for (const rel of headFiles) {
        const fullPath = path.join(safeHeadDir, rel);
        let st: ReturnType<typeof fs.lstatSync>;
        try {
          st = fs.lstatSync(fullPath);
        } catch {
          largeFileFocusSkipFindings.push({ path: rel, label: "unreadable_for_static_scan" });
          continue;
        }
        if (!st.isFile()) continue;
        const fileSize = (st as unknown as { size?: number }).size;
        if (typeof fileSize === "number" && fileSize <= STATIC_SCAN_IN_MEMORY_LIMIT_BYTES) {
          const bytes = fs.readFileSync(fullPath);
          headTreeFiles.push({ path: rel, content: Buffer.from(bytes).toString("utf8") });
        } else {
          const finding = scanLargeFileForFocusOrSkipSync(fullPath, rel);
          if (finding !== null) {
            largeFileFocusSkipFindings.push(finding);
          }
        }
      }

      // R19: delete every test_globs match in headDir, then copy every test_globs match from baseDir
      const globs = params.testGlobs && params.testGlobs.length > 0 ? params.testGlobs : DEFAULT_TEST_GLOBS;
      replaceHeadTestFilesFromBase(safeBaseDir, safeHeadDir, headFiles, globs);

      return {
        baseDir: safeBaseDir,
        headDir: safeHeadDir,
        changedPaths,
        diffSecrets,
        headTreeFiles,
        ...(largeFileFocusSkipFindings.length > 0 ? { largeFileFocusSkipFindings } : {}),
        testFilesReplacedFromBase: true,
        async dispose() {
          safeRmWithin(reviewTaskRoot, safeReviewRoot);
        },
      };
    },
  };
}
