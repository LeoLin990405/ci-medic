// Sandbox port (design §2, §4, D-2, D-10, C6-FAC-02, C6-INT-03). Leaf port module.

export type WriteConfinement = "seatbelt" | "none";

export interface Workspace {
  readonly rootDir: string;
  readonly treeDir: string;
  readonly metaDir: string;
  readonly writeConfinement: WriteConfinement;
}

export interface SandboxTaskSpec {
  readonly goalId: string;
  readonly taskId: string;
  readonly outboxId: string;
  readonly baseCommit: string;
  readonly integrationRepoDir?: string;
}

export interface DisposeWorkspaceOptions {
  readonly retainWorkspace?: boolean;
  readonly retainHintsOnly?: boolean;
}

export interface PreparedSandbox {
  readonly workspace: Workspace;
  dispose(options?: DisposeWorkspaceOptions): Promise<void>;
}

export interface Sandbox {
  prepare(spec: SandboxTaskSpec): Promise<PreparedSandbox>;
}

export interface WorktreeSandboxConfig {
  readonly dataDir: string;
  readonly probeSeatbelt?: boolean;
  readonly probeSeatbeltFn?: () => WriteConfinement;
  readonly logger?: {
    warn(event: string, fields?: Record<string, unknown>): void;
  };
}
