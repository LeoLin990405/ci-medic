// In-memory fake Sandbox adapter for unit and contract tests (design §2, C6-FAC-02).
import type {
  DisposeWorkspaceOptions,
  PreparedSandbox,
  Sandbox,
  SandboxTaskSpec,
} from "../../ports/sandbox.js";

export interface FakeSandboxController extends Sandbox {
  readonly prepared: SandboxTaskSpec[];
  readonly disposals: Array<{ taskId: string; options: DisposeWorkspaceOptions | undefined }>;
}

export function createFakeSandbox(): FakeSandboxController {
  const prepared: SandboxTaskSpec[] = [];
  const disposals: Array<{ taskId: string; options: DisposeWorkspaceOptions | undefined }> = [];

  return {
    prepared,
    disposals,
    async prepare(spec: SandboxTaskSpec): Promise<PreparedSandbox> {
      prepared.push(spec);
      let disposed = false;
      const rootDir = `/fake/workspaces/${spec.taskId}`;
      return {
        workspace: {
          rootDir,
          treeDir: `${rootDir}/tree`,
          metaDir: `${rootDir}/.cimedic/${spec.outboxId}`,
          writeConfinement: "none",
        },
        async dispose(options?: DisposeWorkspaceOptions): Promise<void> {
          if (disposed) return;
          disposed = true;
          disposals.push({ taskId: spec.taskId, options });
        },
      };
    },
  };
}
