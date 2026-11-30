// In-memory fake Vcs adapter for unit and contract tests (design §2).
import type {
  CommitSnapshotResult,
  SnapshotEntry,
  TreeEntry,
  Vcs,
} from "../../ports/vcs.js";

export interface FakeVcsController extends Vcs {
  readonly commits: Map<string, TreeEntry[]>;
  setTreeHash(dir: string, hash: string): void;
  setDiff(base: string, head: string, names: string[], text: string): void;
}

export function createFakeVcs(): FakeVcsController {
  const commits = new Map<string, TreeEntry[]>();
  const treeHashes = new Map<string, string>();
  const diffs = new Map<string, { names: string[]; text: string }>();
  let objectCount = 1;
  let commitSeq = 0;

  return {
    commits,
    setTreeHash(dir: string, hash: string) {
      treeHashes.set(dir, hash);
    },
    setDiff(base: string, head: string, names: string[], text: string) {
      diffs.set(`${base}..${head}`, { names, text });
    },
    async initIntegrationRepo(_integrationRepoDir: string, _sourceRepoDir: string, baseCommit: string): Promise<void> {
      if (!commits.has(baseCommit)) commits.set(baseCommit, []);
    },
    async exportTree(_repoDir: string, _commit: string, _destDir: string): Promise<void> {
      return undefined;
    },
    async computeTreeHash(dir: string): Promise<string> {
      return treeHashes.get(dir) ?? "a".repeat(40);
    },
    async listTree(_repoDir: string, commit: string): Promise<TreeEntry[]> {
      return commits.get(commit) ?? [];
    },
    async hashFileNoWrite(_filePath: string): Promise<string> {
      return "b".repeat(40);
    },
    async commitSnapshot(
      _repoDir: string,
      baseCommit: string,
      entries: readonly SnapshotEntry[],
    ): Promise<CommitSnapshotResult> {
      commitSeq += 1;
      objectCount += entries.length + 1;
      const resultCommit = commitSeq.toString(16).padStart(40, "0");
      commits.set(
        resultCommit,
        entries.map((e) => ({ path: e.path, hash: e.hash, mode: e.mode })),
      );
      return {
        resultCommit: entries.length === 0 ? baseCommit : resultCommit,
        diffText: "",
        files: [],
      };
    },
    async diffNames(_repoDir: string, baseCommit: string, headCommit: string): Promise<string[]> {
      return diffs.get(`${baseCommit}..${headCommit}`)?.names ?? [];
    },
    async diffText(_repoDir: string, baseCommit: string, headCommit: string): Promise<string> {
      return diffs.get(`${baseCommit}..${headCommit}`)?.text ?? "";
    },
    async countObjects(_repoDir: string): Promise<number> {
      return objectCount;
    },
  };
}
