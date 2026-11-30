// WorktreeSandbox adapter (design D-2, D-10; C6-FAC-02, C6-INT-01, C6-INT-03).
// Plain exported directory (no .git), sibling .cimedic/<outbox_id>/ hints, Seatbelt write confinement probe,
// and dispose() respecting retainWorkspace (kill_switch / unconfirmed) and retainHintsOnly.
import path from "node:path";
import type {
  DisposeWorkspaceOptions,
  PreparedSandbox,
  Sandbox,
  SandboxTaskSpec,
  WorktreeSandboxConfig,
  WriteConfinement,
} from "../../ports/sandbox.js";
import type { Vcs } from "../../ports/vcs.js";
import { assertSafeSingleSegmentId, ensureSafeDirWithin, safeRmWithin } from "../fs/safe-fs.js";
import { createGitVcs } from "../vcs/git-vcs.js";
import { probeSeatbelt } from "./seatbelt.js";

export function createWorktreeSandbox(config: WorktreeSandboxConfig, vcs?: Vcs): Sandbox {
  // Zero IO during construction (C1-ARCH-02 / C6-FAC-02)
  const resolvedVcs = vcs ?? createGitVcs({ dataDir: config.dataDir });

  return {
    async prepare(spec: SandboxTaskSpec): Promise<PreparedSandbox> {
      // R16-05 (A2 C4): Strictly validate single-segment IDs BEFORE path.join or any filesystem operation
      // and anchor creation + recursive deletion strictly inside <dataDir>/workspaces/<taskId>!
      assertSafeSingleSegmentId(spec.goalId, "goalId");
      const taskId = assertSafeSingleSegmentId(spec.taskId, "taskId");
      const outboxId = assertSafeSingleSegmentId(spec.outboxId, "outboxId");

      const workspacesRoot = ensureSafeDirWithin(config.dataDir, path.join(config.dataDir, "workspaces"), 0o700);
      const rootDir = path.join(workspacesRoot, taskId);
      const relRoot = path.relative(workspacesRoot, rootDir);
      if (!relRoot || relRoot !== taskId || relRoot.includes(path.sep) || relRoot === "." || relRoot === "..") {
        throw new Error(`Workspace root escapes <dataDir>/workspaces (${spec.taskId})`);
      }

      // Verify EVERY ancestor segment from trusted workspacesRoot (<taskId>, .cimedic, <outboxId>, tree, tmp)
      // has zero symlinks before deleting residual tree/tmp or creating private 0700 directories (R2-6, R16-05).
      const safeRootDir = ensureSafeDirWithin(workspacesRoot, rootDir, 0o700);
      const treeDir = path.join(safeRootDir, "tree");
      const metaDir = path.join(safeRootDir, ".cimedic", outboxId);
      const tempDir = path.join(safeRootDir, "tmp");

      safeRmWithin(safeRootDir, treeDir);
      safeRmWithin(safeRootDir, tempDir);
      const safeTreeDir = ensureSafeDirWithin(safeRootDir, treeDir, 0o700);
      const safeTempDir = ensureSafeDirWithin(safeRootDir, tempDir, 0o700);
      const safeMetaDir = ensureSafeDirWithin(safeRootDir, metaDir, 0o700);

      if (spec.integrationRepoDir) {
        await resolvedVcs.exportTree(spec.integrationRepoDir, spec.baseCommit, safeTreeDir);
      }

      const writeConfinement: WriteConfinement =
        config.probeSeatbelt === false ? "none" : (config.probeSeatbeltFn ?? probeSeatbelt)();
      if (process.platform === "darwin" && config.probeSeatbelt !== false && writeConfinement === "none") {
        config.logger?.warn("seatbelt_unavailable_fallback_none", {
          goal_id: spec.goalId,
          task_id: taskId,
          outbox_id: outboxId,
          write_confinement: "none",
        });
      }

      return {
        workspace: {
          rootDir: safeRootDir,
          treeDir: safeTreeDir,
          metaDir: safeMetaDir,
          writeConfinement,
        },
        async dispose(options?: DisposeWorkspaceOptions): Promise<void> {
          if (options?.retainWorkspace) {
            return;
          }
          if (options?.retainHintsOnly) {
            safeRmWithin(safeRootDir, safeTreeDir);
            safeRmWithin(safeRootDir, safeTempDir);
            return;
          }
          const disposeRel = path.relative(workspacesRoot, safeRootDir);
          if (!disposeRel || disposeRel !== taskId || disposeRel.includes(path.sep)) {
            throw new Error(`Refusing workspace disposal outside <dataDir>/workspaces/${taskId}`);
          }
          safeRmWithin(workspacesRoot, safeRootDir);
        },
      };
    },
  };
}
