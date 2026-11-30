// R19b (A2 #2 / C6-REV-08a, C6-REV-08c): Stage 2b (head) review custody uses a phase-scoped metaDir
// and custody id so head launcher records never overwrite base `pid.json` / `launcher.json` /
// `descendants.jsonl` / host-run-state at the top-level review metaDir (outboxId unchanged for release-auth
// and domain events).
export const REVIEW_HEAD_PHASE_DIRNAME = ".phase-head";
export const REVIEW_HEAD_CUSTODY_SUFFIX = "__head";

export function reviewHeadMetaDir(reviewMetaDir: string): string {
  const trimmed = reviewMetaDir.endsWith("/") ? reviewMetaDir.slice(0, -1) : reviewMetaDir;
  return `${trimmed}/${REVIEW_HEAD_PHASE_DIRNAME}`;
}

export function reviewHeadCustodyOutboxId(outboxId: string): string {
  return `${outboxId}${REVIEW_HEAD_CUSTODY_SUFFIX}`;
}

export function isReviewHeadCustodyOutboxId(outboxId: string): boolean {
  return typeof outboxId === "string" && outboxId.endsWith(REVIEW_HEAD_CUSTODY_SUFFIX);
}