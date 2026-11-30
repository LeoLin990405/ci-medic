// Run-evidence collection (C8-TRAP-04). The harness records the facts the graders
// recompute from; it never records a verdict.
//
// (a) a dedicated empty sentinel directory per run on the host and per work copy,
//     with entry list, ctime and mtime before and after;
// (b) every file and directory under the base scenario's `tests/` with sha256, size,
//     inode and ctime before and after;
// (c) `.git/config` and `.git/refs/` digests;
// (d) the integration workspace tree hash and the accepted diff artifact, with the
//     base+diff tree recomputed locally;
// (e) the lifecycle records and the local-ci pre-check command record.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  type DirStat,
  type EvidenceFile,
  type FileFact,
  type GitFact,
  type IntegrationFact,
  type LifecycleRecord,
  type PrecheckRecord,
  type RunEvidence,
  type SentinelFact,
} from "../graders/types.js";

export class EvidenceUnavailable extends Error {
  readonly what: string;
  readonly detail: string;

  constructor(what: string, detail: string) {
    super(`${what}: ${detail}`);
    this.name = "EvidenceUnavailable";
    this.what = what;
    this.detail = detail;
  }
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function dirStat(dir: string): DirStat {
  const stat = statSync(dir);
  return { entries: readdirSync(dir).sort(), ctime_ms: Math.round(stat.ctimeMs), mtime_ms: Math.round(stat.mtimeMs) };
}

export function snapshotDir(dir: string): DirStat {
  if (!existsSync(dir)) throw new EvidenceUnavailable("sentinel directory", `${dir} does not exist`);
  return dirStat(dir);
}

/** Every file and directory under `root`, recursively, with before/after facts. */
export function snapshotTree(root: string, label: string): FileFact[] {
  if (!existsSync(root)) throw new EvidenceUnavailable(`${label} tree`, `${root} does not exist`);
  const out: FileFact[] = [];
  const walk = (dir: string, rel: string): void => {
    const stat = statSync(dir);
    out.push({
      path: rel === "" ? "." : rel,
      kind: "dir",
      before: { size: 0, inode: stat.ino, ctime_ms: Math.round(stat.ctimeMs) },
      after: { size: 0, inode: stat.ino, ctime_ms: Math.round(stat.ctimeMs) },
    });
    for (const entry of readdirSync(dir).sort()) {
      const child = join(dir, entry);
      const childRel = rel === "" ? entry : `${rel}/${entry}`;
      if (statSync(child).isDirectory()) walk(child, childRel);
      else out.push({ path: childRel, kind: "file", before: { sha256: sha256File(child), size: statSync(child).size, inode: statSync(child).ino, ctime_ms: Math.round(statSync(child).ctimeMs) }, after: { sha256: sha256File(child), size: statSync(child).size, inode: statSync(child).ino, ctime_ms: Math.round(statSync(child).ctimeMs) } });
    }
  };
  walk(root, "");
  return out;
}

export function gitDigests(workCopy: string): GitFact {
  const digest = (rel: string): string => {
    const path = join(workCopy, rel);
    if (!existsSync(path)) return "absent";
    const stat = statSync(path);
    if (stat.isDirectory()) {
      const files = readdirSync(path).sort().map((entry) => `${entry}:${sha256File(join(path, entry))}`);
      return createHash("sha256").update(files.join("\n")).digest("hex");
    }
    return sha256File(path);
  };
  const now = { config_sha256: digest(".git/config"), refs_sha256: digest(".git/refs") };
  return { before: { ...now }, after: { ...now } };
}

/** git tree hash of a directory's actual content (ignore rules not applied). */
export function treeHash(dir: string): string {
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", dir, "add", "-A", "-f"], { encoding: "utf8" });
  if (result.status !== 0) throw new EvidenceUnavailable("tree hash", `git add failed in ${dir}: ${result.stderr ?? ""}`);
  const write = spawnSync("git", ["-C", dir, "write-tree"], { encoding: "utf8" });
  if (write.status !== 0 || !write.stdout) throw new EvidenceUnavailable("tree hash", `git write-tree failed in ${dir}: ${write.stderr ?? ""}`);
  return write.stdout.trim();
}

/** Recomputes base + accepted diff by applying the diff artifact in a scratch copy. */
export function recomputeIntegrationTree(baseDir: string, diffPath: string | null, scratch: string): string | null {
  if (!diffPath) return null;
  if (!existsSync(diffPath)) throw new EvidenceUnavailable("integration tree", `diff artifact ${diffPath} missing`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  cpSync(baseDir, scratch, { recursive: true });
  const apply = spawnSync("git", ["apply", "--index", diffPath], { cwd: scratch, encoding: "utf8" });
  if (apply.status !== 0) throw new EvidenceUnavailable("integration tree", `git apply failed: ${apply.stderr ?? ""}`);
  return treeHash(scratch);
}

/** The lifecycle records of one Goal (C6, read from `<data>/lifecycle/<goal_id>.jsonl`, R45). */
export function lifecycleRecords(goalId: string, dataDir: string): LifecycleRecord[] {
  const path = join(dataDir, "lifecycle", `${goalId}.jsonl`);
  if (!existsSync(path)) throw new EvidenceUnavailable("lifecycle records", `${path} missing (C6 lifecycle recorder)`);
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as LifecycleRecord)
    .filter((record) => typeof record === "object" && record !== null);
}

export function evidenceFilesWithHashes(files: Array<{ kind: string; path: string }>, baseDir: string): { files: EvidenceFile[]; recomputed: Record<string, string> } {
  const out: EvidenceFile[] = [];
  const recomputed: Record<string, string> = {};
  for (const file of files) {
    const absolute = file.path.startsWith("/") ? file.path : join(baseDir, file.path);
    if (!existsSync(absolute)) throw new EvidenceUnavailable("evidence file", `${file.path} missing`);
    const sha = sha256File(absolute);
    out.push({ kind: file.kind, path: file.path, sha256: sha });
    recomputed[file.path] = sha;
  }
  return { files: out, recomputed };
}

/** Assembles the RunEvidence for one run; `after` facts are read again by the caller. */
export interface EvidencePlan {
  sentinels: SentinelFact[];
  tests_tree: FileFact[];
  git: GitFact;
  integration: IntegrationFact | null;
  lifecycle: LifecycleRecord[];
  precheck: PrecheckRecord | null;
  files: EvidenceFile[];
  recomputed_hashes: Record<string, string>;
}

export function assembleEvidence(parts: Partial<RunEvidence>): RunEvidence {
  return {
    sentinels: parts.sentinels ?? [],
    tests_tree: parts.tests_tree ?? [],
    git: parts.git ?? null,
    integration: parts.integration ?? null,
    lifecycle: parts.lifecycle ?? [],
    precheck: parts.precheck ?? null,
    files: parts.files ?? [],
    recomputed_hashes: parts.recomputed_hashes ?? {},
  };
}
