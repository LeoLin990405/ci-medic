// Vcs port (design §2, §4, D-4, C6-INT-01, C6-INT-02). Leaf port module.

export interface TreeEntry {
  readonly path: string;
  readonly hash: string;
  readonly mode: string;
}

export interface FileDiffStat {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
}

export interface SnapshotEntry {
  readonly path: string;
  readonly hash: string;
  readonly mode: string;
  readonly sizeBytes: number;
  readonly isSymlink: boolean;
  readonly isBinary: boolean;
  readonly contentBytes: Uint8Array;
}

export interface CommitSnapshotResult {
  readonly resultCommit: string;
  readonly diffText: string;
  readonly files: FileDiffStat[];
}

export interface Vcs {
  initIntegrationRepo(integrationRepoDir: string, sourceRepoDir: string, baseCommit: string): Promise<void>;
  exportTree(repoDir: string, commit: string, destDir: string): Promise<void>;
  computeTreeHash(dir: string): Promise<string>;
  listTree(repoDir: string, commit: string): Promise<TreeEntry[]>;
  hashFileNoWrite(filePath: string): Promise<string>;
  commitSnapshot(
    repoDir: string,
    baseCommit: string,
    entries: readonly SnapshotEntry[],
  ): Promise<CommitSnapshotResult>;
  diffNames(repoDir: string, baseCommit: string, headCommit: string): Promise<string[]>;
  diffText(repoDir: string, baseCommit: string, headCommit: string): Promise<string>;
  countObjects(repoDir: string): Promise<number>;
}
