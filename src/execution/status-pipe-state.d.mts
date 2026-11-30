export interface ChildExitSnapshot {
  readonly exited: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
}

export type PostGoOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly refusedReason: "snapshot_mismatch" }
  | {
      readonly ok: false;
      readonly execFailed: true;
      readonly unconfirmedExec?: true;
      readonly reason: string;
    };

export interface StatusPipeTracker {
  onChunk(chunk: string): { readonly ready: boolean; readonly postGo: PostGoOutcome | null };
  onEof(childExit?: ChildExitSnapshot): PostGoOutcome;
  isReady(): boolean;
  hasPreExecX(): boolean;
  currentOutcome(): PostGoOutcome | null;
}

export function createStatusPipeTracker(): StatusPipeTracker;
