// Content-addressed artifact port. No IO. Callers in infra implement it.

export interface ArtifactSignal {
  readonly aborted: boolean;
}

export interface ArtifactAbort {
  readonly signal?: ArtifactSignal;
}

export type ArtifactKind = "ci_log" | "worker_output" | "diff" | "argv" | "context" | "trace";

export interface ArtifactStore {
  putBlob(bytes: Uint8Array, opts?: ArtifactAbort): Promise<{ sha256: string; bytes: number }>;
  putArtifact(
    goal_id: string,
    kind: ArtifactKind,
    bytes: Uint8Array,
    opts?: ArtifactAbort,
  ): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  getArtifact(goal_id: string, sha256: string, opts?: ArtifactAbort): Promise<Uint8Array | null>;
}
