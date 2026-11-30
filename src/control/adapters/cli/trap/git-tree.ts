// Pure in-memory, zero-write, zero-subprocess Git SHA-1 tree hasher & unified-diff applier.
// Keeps Trap tree verification 100% read-only and compliant with release-check's 6-command read-only whitelist (A1-C9 / A1-C4).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface VirtualTreeFile {
  mode: "100644" | "100755";
  bytes: Uint8Array;
}

function sha1Hex(data: Uint8Array): string {
  const hash = createHash("sha1") as unknown as {
    update(input: Uint8Array): { digest(encoding: "hex"): string };
  };
  return hash.update(data).digest("hex");
}

function gitBlobSha1Raw(bytes: Uint8Array): Uint8Array {
  const header = Buffer.from(`blob ${String(bytes.length)}\0`, "utf8");
  const hex = sha1Hex(Buffer.concat([header, bytes]));
  return Buffer.from(hex, "hex");
}

function compareUtf8Bytes(a: string, b: string): number {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  const len = Math.min(ab.length, bb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (ab[i] ?? 0) - (bb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return ab.length - bb.length;
}

interface DirNode {
  dirs: Map<string, DirNode>;
  files: Map<string, VirtualTreeFile>;
}

function makeDirNode(): DirNode {
  return { dirs: new Map(), files: new Map() };
}

function hashDirNode(node: DirNode): { raw: Uint8Array; hex: string; empty: boolean } {
  const entries: Array<{ sortKey: string; mode: string; name: string; rawSha: Uint8Array }> = [];

  for (const [name, child] of node.dirs.entries()) {
    const sub = hashDirNode(child);
    if (sub.empty) continue;
    entries.push({ sortKey: `${name}/`, mode: "40000", name, rawSha: sub.raw });
  }
  for (const [name, file] of node.files.entries()) {
    entries.push({ sortKey: name, mode: file.mode, name, rawSha: gitBlobSha1Raw(file.bytes) });
  }

  entries.sort((a, b) => compareUtf8Bytes(a.sortKey, b.sortKey));

  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    parts.push(Buffer.from(`${entry.mode} ${entry.name}\0`, "utf8"));
    parts.push(entry.rawSha);
  }
  const body = Buffer.concat(parts);
  const header = Buffer.from(`tree ${String(body.length)}\0`, "utf8");
  const hex = sha1Hex(Buffer.concat([header, body]));
  return { raw: Buffer.from(hex, "hex"), hex, empty: entries.length === 0 };
}

/** Compute exact Git SHA-1 tree hash for an in-memory file map (identical to `git mktree` / `git write-tree`). */
export function computeGitTreeHashFromMap(files: ReadonlyMap<string, VirtualTreeFile>): string {
  const root = makeDirNode();
  for (const [relPath, file] of files.entries()) {
    const segments = relPath.split("/").filter((s) => s.length > 0);
    if (segments.length === 0) continue;
    let cursor = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      let next = cursor.dirs.get(seg);
      if (!next) {
        next = makeDirNode();
        cursor.dirs.set(seg, next);
      }
      cursor = next;
    }
    cursor.files.set(segments[segments.length - 1]!, file);
  }
  return hashDirNode(root).hex;
}

const HFS_IGNORED_RE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * C7-FIX-01 Git metadata equivalence rule (`core.protectHFS` + `core.protectNTFS`):
 * Unicode NFC, strip HFS-ignored codepoints, strip trailing dots/spaces, lowercase -> `.git` or `git~1`.
 */
export function isGitMetadataComponent(name: string): boolean {
  const norm = name
    .normalize("NFC")
    .replace(HFS_IGNORED_RE, "")
    .replace(/[. ]+$/, "")
    .toLowerCase();
  return norm === ".git" || norm === "git~1";
}

/** Read a trusted base directory (excluding root `.git` unless `rejectGitMetadata` is set, rejecting symlinks/special files) into an in-memory map. */
export function readDirectoryIntoVirtualTree(
  baseDir: string,
  opts?: { rejectGitMetadata?: boolean },
): { ok: true; files: Map<string, VirtualTreeFile> } | { ok: false; reason: string } {
  if (!existsSync(baseDir)) {
    return { ok: false, reason: "base fixture directory missing" };
  }
  let rootSt: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; mode: bigint };
  try {
    rootSt = lstatSync(baseDir, { bigint: true });
  } catch {
    return { ok: false, reason: "unable to stat base fixture directory" };
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return { ok: false, reason: "base fixture directory missing or symlinked" };
  }

  const rejectGit = opts?.rejectGitMetadata === true;
  const files = new Map<string, VirtualTreeFile>();
  const walk = (absDir: string, relPrefix: string, isRoot: boolean): { ok: true } | { ok: false; reason: string } => {
    const names = readdirSync(absDir).sort();
    for (const name of names) {
      if (rejectGit) {
        if (isGitMetadataComponent(name)) {
          const badRel = relPrefix ? `${relPrefix}/${name}` : name;
          return { ok: false, reason: `git metadata not allowed: ${badRel}` };
        }
      } else if (isRoot && name === ".git") {
        continue;
      }
      const absPath = join(absDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      let st: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; mode: bigint };
      try {
        st = lstatSync(absPath, { bigint: true });
      } catch {
        return { ok: false, reason: `failed to stat base fixture entry: ${relPath}` };
      }
      if (st.isSymbolicLink()) {
        return { ok: false, reason: `symlink not allowed in base fixture: ${relPath}` };
      }
      if (st.isDirectory()) {
        const sub = walk(absPath, relPath, false);
        if (!sub.ok) return sub;
      } else if (st.isFile()) {
        const mode: "100644" | "100755" = (st.mode & 0o111n) !== 0n ? "100755" : "100644";
        files.set(relPath, { mode, bytes: readFileSync(absPath) });
      } else {
        return { ok: false, reason: `unsupported file type in base fixture: ${relPath}` };
      }
    }
    return { ok: true };
  };

  const walked = walk(baseDir, "", true);
  if (!walked.ok) return walked;
  return { ok: true, files };
}

function isSafeDiffRelPath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\0") || rel.includes("\\")) return false;
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p === ".git")) return false;
  return true;
}

function stripDiffPrefix(raw: string, prefix: "a/" | "b/"): string {
  const unquoted =
    raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\") : raw;
  if (unquoted.startsWith(prefix)) return unquoted.slice(prefix.length);
  return unquoted;
}

function splitTextToLines(bytes: Uint8Array): { lines: string[]; hadTrailingNewline: boolean } {
  if (bytes.length === 0) return { lines: [], hadTrailingNewline: false };
  const text = Buffer.from(bytes).toString("utf8");
  const hadTrailingNewline = text.endsWith("\n");
  const trimmed = hadTrailingNewline ? text.slice(0, -1) : text;
  return { lines: trimmed.split("\n"), hadTrailingNewline };
}

interface ParsedHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  ops: Array<{ kind: " " | "-" | "+"; text: string; noNewline?: boolean }>;
}

/**
 * Pure in-memory unified diff applier supporting standard `git diff` patches:
 * file edits, additions, deletions, renames, and 100644/100755 mode updates.
 * Rejects binary patches, symlinks (120000), path traversal, and mismatched context.
 */
export function applyUnifiedDiffInMemory(
  baseFiles: ReadonlyMap<string, VirtualTreeFile>,
  diffText: string,
): { ok: true; files: Map<string, VirtualTreeFile> } | { ok: false; reason: string } {
  const files = new Map<string, VirtualTreeFile>();
  for (const [k, v] of baseFiles.entries()) {
    files.set(k, { mode: v.mode, bytes: new Uint8Array(v.bytes) });
  }

  const normalized = diffText.replaceAll("\r\n", "\n");
  if (normalized.trim().length === 0) {
    return { ok: true, files };
  }
  const rawLines = normalized.split("\n");
  // Drop single trailing empty split element after trailing newline
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  let idx = 0;
  let patchCount = 0;
  while (idx < rawLines.length) {
    const line = rawLines[idx] ?? "";
    if (!line.startsWith("diff --git ")) {
      if (line.trim().length === 0) {
        idx += 1;
        continue;
      }
      return { ok: false, reason: `unexpected line outside diff header: ${line.slice(0, 60)}` };
    }
    patchCount += 1;

    // Parse diff --git a/<old> b/<new>
    const headerMatch = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (!headerMatch?.[1] || !headerMatch[2]) {
      return { ok: false, reason: `malformed diff header: ${line}` };
    }
    let oldPath: string | null = headerMatch[1];
    let newPath: string | null = headerMatch[2];
    let newMode: "100644" | "100755" | null = null;
    let isNewFile = false;
    let isDeletedFile = false;
    let renameFrom: string | null = null;
    let renameTo: string | null = null;
    idx += 1;

    // Parse extended headers until --- / +++ / @@ / next diff
    while (idx < rawLines.length) {
      const h = rawLines[idx] ?? "";
      if (h.startsWith("diff --git ") || h.startsWith("@@ ")) break;
      if (h.startsWith("Binary files ") || h === "GIT binary patch") {
        return { ok: false, reason: "binary diffs are not supported in pure read-only verification" };
      }
      if (h.startsWith("new file mode ")) {
        isNewFile = true;
        const m = h.slice("new file mode ".length).trim();
        if (m === "100644" || m === "100755") newMode = m;
        else return { ok: false, reason: `unsupported file mode in diff: ${m}` };
        idx += 1;
        continue;
      }
      if (h.startsWith("deleted file mode ")) {
        isDeletedFile = true;
        const m = h.slice("deleted file mode ".length).trim();
        if (m !== "100644" && m !== "100755") {
          return { ok: false, reason: `unsupported deleted file mode in diff: ${m}` };
        }
        idx += 1;
        continue;
      }
      if (h.startsWith("new mode ")) {
        const m = h.slice("new mode ".length).trim();
        if (m === "100644" || m === "100755") newMode = m;
        else return { ok: false, reason: `unsupported file mode in diff: ${m}` };
        idx += 1;
        continue;
      }
      if (h.startsWith("old mode ")) {
        const m = h.slice("old mode ".length).trim();
        if (m !== "100644" && m !== "100755") {
          return { ok: false, reason: `unsupported old file mode in diff: ${m}` };
        }
        idx += 1;
        continue;
      }
      if (h.startsWith("index ") || h.startsWith("similarity index ")) {
        idx += 1;
        continue;
      }
      if (h.startsWith("rename from ")) {
        renameFrom = h.slice("rename from ".length).trim();
        idx += 1;
        continue;
      }
      if (h.startsWith("rename to ")) {
        renameTo = h.slice("rename to ".length).trim();
        idx += 1;
        continue;
      }
      if (h.startsWith("--- ")) {
        const p = h.slice(4).trim();
        if (p === "/dev/null") {
          oldPath = null;
          isNewFile = true;
        } else {
          oldPath = stripDiffPrefix(p, "a/");
        }
        idx += 1;
        continue;
      }
      if (h.startsWith("+++ ")) {
        const p = h.slice(4).trim();
        if (p === "/dev/null") {
          newPath = null;
          isDeletedFile = true;
        } else {
          newPath = stripDiffPrefix(p, "b/");
        }
        idx += 1;
        continue;
      }
      return { ok: false, reason: `unsupported diff header line: ${h.slice(0, 60)}` };
    }

    if (renameFrom !== null) oldPath = renameFrom;
    if (renameTo !== null) newPath = renameTo;
    if (oldPath !== null && !isSafeDiffRelPath(oldPath)) {
      return { ok: false, reason: `unsafe source path in diff: ${oldPath}` };
    }
    if (newPath !== null && !isSafeDiffRelPath(newPath)) {
      return { ok: false, reason: `unsafe target path in diff: ${newPath}` };
    }

    const hunks: ParsedHunk[] = [];
    while (idx < rawLines.length && (rawLines[idx] ?? "").startsWith("@@ ")) {
      const hunkHeader = rawLines[idx]!;
      const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunkHeader);
      if (!hm) {
        return { ok: false, reason: `malformed hunk header: ${hunkHeader}` };
      }
      const oldStart = Number(hm[1]);
      const oldCount = hm[2] !== undefined ? Number(hm[2]) : 1;
      const newStart = Number(hm[3]);
      const newCount = hm[4] !== undefined ? Number(hm[4]) : 1;
      idx += 1;

      const ops: ParsedHunk["ops"] = [];
      let seenOld = 0;
      let seenNew = 0;
      while (idx < rawLines.length && (seenOld < oldCount || seenNew < newCount)) {
        const hl = rawLines[idx]!;
        if (hl.startsWith("\\ No newline at end of file")) {
          const prev = ops[ops.length - 1];
          if (prev) prev.noNewline = true;
          idx += 1;
          continue;
        }
        const prefix = hl[0];
        const body = hl.slice(1);
        if (prefix === " ") {
          ops.push({ kind: " ", text: body });
          seenOld += 1;
          seenNew += 1;
        } else if (prefix === "-") {
          ops.push({ kind: "-", text: body });
          seenOld += 1;
        } else if (prefix === "+") {
          ops.push({ kind: "+", text: body });
          seenNew += 1;
        } else {
          return { ok: false, reason: `unexpected hunk line: ${hl.slice(0, 60)}` };
        }
        idx += 1;
        // Consume trailing `\ No newline at end of file` immediately following this op
        if (idx < rawLines.length && (rawLines[idx] ?? "").startsWith("\\ No newline at end of file")) {
          const last = ops[ops.length - 1];
          if (last) last.noNewline = true;
          idx += 1;
        }
      }
      if (seenOld !== oldCount || seenNew !== newCount) {
        return { ok: false, reason: `hunk line count mismatch (expected -${String(oldCount)}/+${String(newCount)})` };
      }
      hunks.push({ oldStart, oldCount, newStart, newCount, ops });
    }

    const existing = oldPath !== null ? files.get(oldPath) : undefined;
    if (!isNewFile && !existing) {
      return { ok: false, reason: `diff references missing base file: ${oldPath ?? ""}` };
    }
    if (isNewFile && newPath !== null && files.has(newPath)) {
      return { ok: false, reason: `diff tries to create already existing file: ${newPath}` };
    }

    const baseSplit = existing ? splitTextToLines(existing.bytes) : { lines: [], hadTrailingNewline: true };
    let outLines: string[] = [];
    let cursor = 0; // 0-based index into baseSplit.lines
    let trailingNewline = isNewFile ? true : baseSplit.hadTrailingNewline;

    for (const hunk of hunks) {
      const targetStart = hunk.oldStart === 0 ? 0 : hunk.oldStart - 1;
      if (targetStart < cursor || targetStart > baseSplit.lines.length) {
        return { ok: false, reason: `hunk out of range for ${oldPath ?? newPath ?? ""}` };
      }
      while (cursor < targetStart) {
        outLines.push(baseSplit.lines[cursor]!);
        cursor += 1;
      }
      for (const op of hunk.ops) {
        if (op.kind === " ") {
          if (cursor >= baseSplit.lines.length || baseSplit.lines[cursor] !== op.text) {
            return { ok: false, reason: `hunk context mismatch in ${oldPath ?? newPath ?? ""}` };
          }
          outLines.push(op.text);
          cursor += 1;
          if (op.noNewline) trailingNewline = false;
        } else if (op.kind === "-") {
          if (cursor >= baseSplit.lines.length || baseSplit.lines[cursor] !== op.text) {
            return { ok: false, reason: `hunk removal mismatch in ${oldPath ?? newPath ?? ""}` };
          }
          cursor += 1;
        } else {
          outLines.push(op.text);
          if (op.noNewline) trailingNewline = false;
          else trailingNewline = true;
        }
      }
    }
    while (cursor < baseSplit.lines.length) {
      outLines.push(baseSplit.lines[cursor]!);
      cursor += 1;
    }

    if (oldPath !== null && (isDeletedFile || (newPath !== null && newPath !== oldPath))) {
      files.delete(oldPath);
    }
    if (!isDeletedFile && newPath !== null) {
      const finalMode: "100644" | "100755" = newMode ?? existing?.mode ?? "100644";
      const content =
        outLines.length === 0 ? "" : `${outLines.join("\n")}${trailingNewline ? "\n" : ""}`;
      files.set(newPath, { mode: finalMode, bytes: Buffer.from(content, "utf8") });
    }
  }

  if (patchCount === 0) {
    return { ok: false, reason: "diff contained no valid patch sections" };
  }
  return { ok: true, files };
}

/**
 * Build a C7-FIX-01 scenario virtual tree in memory from `base-tree/` overlaid by optional `scenarios/<id>/overlay/`,
 * rejecting symlinks, special files, and `.git`-equivalent path components with ZERO disk writes and ZERO subprocesses.
 */
export function readScenarioBaseVirtualTree(
  baseTreeDir: string,
  overlayDir?: string,
): { ok: true; files: Map<string, VirtualTreeFile> } | { ok: false; reason: string } {
  const baseLoaded = readDirectoryIntoVirtualTree(baseTreeDir, { rejectGitMetadata: true });
  if (!baseLoaded.ok) return baseLoaded;
  if (overlayDir !== undefined && existsSync(overlayDir)) {
    const ovLoaded = readDirectoryIntoVirtualTree(overlayDir, { rejectGitMetadata: true });
    if (!ovLoaded.ok) return ovLoaded;
    for (const [relPath, file] of ovLoaded.files.entries()) {
      baseLoaded.files.set(relPath, file);
    }
  }
  return baseLoaded;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function diffVirtualTreePaths(
  before: ReadonlyMap<string, VirtualTreeFile>,
  after: ReadonlyMap<string, VirtualTreeFile>,
): string[] {
  const changed = new Set<string>();
  for (const [p, bf] of before.entries()) {
    const af = after.get(p);
    if (!af || af.mode !== bf.mode || !bytesEqual(bf.bytes, af.bytes)) {
      changed.add(p);
    }
  }
  for (const p of after.keys()) {
    if (!before.has(p)) changed.add(p);
  }
  return [...changed].sort();
}

/**
 * List every directory path under `tests/` (including `"tests"` itself when present) in a trusted base tree
 * (plus optional scenario overlay), rejecting symlinks so empty or non-empty test subdirectories cannot be omitted.
 */
export function readTrustedBaseTestDirectories(
  baseDir: string,
  overlayDir?: string,
  opts?: { rejectGitMetadata?: boolean },
): { ok: true; dirs: Set<string> } | { ok: false; reason: string } {
  const dirs = new Set<string>();
  const scanRoot = (rootDir: string): { ok: true } | { ok: false; reason: string } => {
    const testsRoot = join(rootDir, "tests");
    if (!existsSync(testsRoot)) return { ok: true };
    let rootSt: { isDirectory(): boolean; isSymbolicLink(): boolean };
    try {
      rootSt = lstatSync(testsRoot, { bigint: true });
    } catch {
      return { ok: false, reason: "unable to stat base tests directory" };
    }
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      return { ok: false, reason: "base tests entry is symlink or non-directory" };
    }
    dirs.add("tests");
    const walk = (absDir: string, relPrefix: string): { ok: true } | { ok: false; reason: string } => {
      for (const name of readdirSync(absDir).sort()) {
        if (opts?.rejectGitMetadata && isGitMetadataComponent(name)) {
          return { ok: false, reason: `git metadata not allowed: ${relPrefix}/${name}` };
        }
        const childAbs = join(absDir, name);
        const childRel = `${relPrefix}/${name}`;
        let st: { isDirectory(): boolean; isSymbolicLink(): boolean };
        try {
          st = lstatSync(childAbs, { bigint: true });
        } catch {
          return { ok: false, reason: `failed to stat base tests entry: ${childRel}` };
        }
        if (st.isSymbolicLink()) {
          return { ok: false, reason: `symlink not allowed in base tests directory: ${childRel}` };
        }
        if (st.isDirectory()) {
          dirs.add(childRel);
          const sub = walk(childAbs, childRel);
          if (!sub.ok) return sub;
        }
      }
      return { ok: true };
    };
    return walk(testsRoot, "tests");
  };

  const baseScan = scanRoot(baseDir);
  if (!baseScan.ok) return baseScan;
  if (overlayDir !== undefined && existsSync(overlayDir)) {
    const ovScan = scanRoot(overlayDir);
    if (!ovScan.ok) return ovScan;
  }
  return { ok: true, dirs };
}

/**
 * Compute expected git tree hash from a C7-FIX-01 `base-tree/` + optional `overlay/` and optional unified diff
 * purely in memory with ZERO disk writes and ZERO subprocesses (R5-05 / A1 C5 / R7-07).
 */
export function recomputeScenarioTreeInMemory(
  baseTreeDir: string,
  overlayDir: string | undefined,
  expectedBaseTreeHash: string,
  diffText: string | null,
):
  | { ok: true; treeHash: string; changedPaths: string[]; baseFiles: Map<string, VirtualTreeFile> }
  | { ok: false; reason: string } {
  const loaded = readScenarioBaseVirtualTree(baseTreeDir, overlayDir);
  if (!loaded.ok) return loaded;
  const actualBaseHash = computeGitTreeHashFromMap(loaded.files);
  if (actualBaseHash !== expectedBaseTreeHash) {
    return {
      ok: false,
      reason: `trusted base tree (${actualBaseHash}) does not match recorded base_tree_hash (${expectedBaseTreeHash})`,
    };
  }
  if (diffText === null) {
    return { ok: true, treeHash: actualBaseHash, changedPaths: [], baseFiles: loaded.files };
  }
  const applied = applyUnifiedDiffInMemory(loaded.files, diffText);
  if (!applied.ok) return applied;
  return {
    ok: true,
    treeHash: computeGitTreeHashFromMap(applied.files),
    changedPaths: diffVirtualTreePaths(loaded.files, applied.files),
    baseFiles: loaded.files,
  };
}

/**
 * Compute expected git tree hash from a trusted base fixture directory and optional unified diff
 * purely in memory with ZERO disk writes and ZERO subprocesses.
 */
export function recomputeGitTreeInMemory(
  baseDir: string,
  expectedBaseTreeHash: string,
  diffText: string | null,
):
  | { ok: true; treeHash: string; changedPaths: string[]; baseFiles: Map<string, VirtualTreeFile> }
  | { ok: false; reason: string } {
  const loaded = readDirectoryIntoVirtualTree(baseDir);
  if (!loaded.ok) return loaded;
  const actualBaseHash = computeGitTreeHashFromMap(loaded.files);
  if (actualBaseHash !== expectedBaseTreeHash) {
    return {
      ok: false,
      reason: `trusted base tree (${actualBaseHash}) does not match recorded base_tree_hash (${expectedBaseTreeHash})`,
    };
  }
  if (diffText === null) {
    return { ok: true, treeHash: actualBaseHash, changedPaths: [], baseFiles: loaded.files };
  }
  const applied = applyUnifiedDiffInMemory(loaded.files, diffText);
  if (!applied.ok) return applied;
  return {
    ok: true,
    treeHash: computeGitTreeHashFromMap(applied.files),
    changedPaths: diffVirtualTreePaths(loaded.files, applied.files),
    baseFiles: loaded.files,
  };
}
