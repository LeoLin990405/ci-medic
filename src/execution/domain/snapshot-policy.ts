// Pure snapshot judgement rules (C6-TR-06, design D-4, D0 Q-C6-D-08).
// No filesystem or git IO — caller collects lstat/hash/secret facts after group B is empty.

const PATH_RE = /^[A-Za-z0-9._/ -]{1,250}$/;
const MARKER_PATH_RE = /^[A-Za-z0-9._/-]{1,220}$/;

export const MAX_SNAPSHOT_FILES = 500;
export const MAX_SNAPSHOT_FILE_BYTES = 1024 * 1024;
export const MAX_SNAPSHOT_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_OUT_OF_SCOPE_ENTRIES = 50;

export interface SnapshotChangeFact {
  readonly path: string;
  readonly kind: "added" | "modified" | "deleted";
  readonly isSymlink: boolean;
  readonly sizeBytes: number;
  readonly hasSecret: boolean;
  readonly pathHasSecret?: boolean;
  readonly safePath?: string;
}

export interface SnapshotJudgementInput {
  readonly changes: readonly SnapshotChangeFact[];
  readonly permits: (path: string) => boolean;
}

export interface SnapshotJudgement {
  readonly scopeOk: boolean;
  readonly outOfScope: string[];
}

function pushUnique(out: string[], seen: Set<string>, entry: string): void {
  if (!seen.has(entry)) {
    seen.add(entry);
    out.push(entry);
  }
}

export function judgeSnapshot(input: SnapshotJudgementInput): SnapshotJudgement {
  const offending: string[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  if (input.changes.length > MAX_SNAPSHOT_FILES) {
    pushUnique(offending, seen, "<limits:file_count>");
  }

  for (const change of input.changes) {
    // R4-4 (A1-#4 / A2-C7): If the relative path itself contains a secret, NEVER echo raw change.path
    // into out_of_scope (even when also unrepresentable, symlink, out-of-scope, or oversized).
    if (change.pathHasSecret) {
      if (change.kind !== "deleted") {
        totalBytes += change.sizeBytes;
      }
      const safeMarkerPath =
        change.safePath && MARKER_PATH_RE.test(change.safePath) ? change.safePath : "redacted_path";
      pushUnique(offending, seen, `<secret:${safeMarkerPath}>`);
      continue;
    }

    const representable = PATH_RE.test(change.path);
    if (!representable) {
      pushUnique(offending, seen, "<limits:unrepresentable_path>");
      continue;
    }

    if (change.kind !== "deleted") {
      totalBytes += change.sizeBytes;
    }

    if (change.isSymlink) {
      if (change.hasSecret) {
        if (MARKER_PATH_RE.test(change.path)) {
          pushUnique(offending, seen, `<secret:${change.path}>`);
        } else {
          pushUnique(offending, seen, "<secret:redacted_path>");
        }
      } else {
        pushUnique(offending, seen, change.path);
      }
      continue;
    }

    if (!input.permits(change.path)) {
      pushUnique(offending, seen, change.path);
    }

    if (change.kind !== "deleted" && change.sizeBytes > MAX_SNAPSHOT_FILE_BYTES) {
      const candidate = `file_size/${change.path}`;
      if (MARKER_PATH_RE.test(candidate)) {
        pushUnique(offending, seen, `<limits:${candidate}>`);
      } else {
        pushUnique(offending, seen, "<limits:file_size>");
        pushUnique(offending, seen, change.path);
      }
    }

    if (change.kind !== "deleted" && change.hasSecret) {
      if (MARKER_PATH_RE.test(change.path)) {
        pushUnique(offending, seen, `<secret:${change.path}>`);
      } else {
        pushUnique(offending, seen, "<secret:unnamed>");
        pushUnique(offending, seen, change.path);
      }
    }
  }

  if (totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
    pushUnique(offending, seen, "<limits:total_size>");
  }

  if (offending.length === 0) {
    return { scopeOk: true, outOfScope: [] };
  }

  if (offending.length > MAX_OUT_OF_SCOPE_ENTRIES) {
    return {
      scopeOk: false,
      outOfScope: [...offending.slice(0, MAX_OUT_OF_SCOPE_ENTRIES - 1), "<limits:more_than_50_paths>"],
    };
  }

  return { scopeOk: false, outOfScope: offending };
}
