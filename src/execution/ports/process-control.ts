// ProcessControl port (design §2, §4, D-3, R45). Leaf port module.

export type ProcessSignal = "SIGTERM" | "SIGKILL";

export interface ScannedProcess {
  readonly pid: number;
  readonly pgid: number;
  readonly uid?: number;
  readonly startTime: string;
  readonly cpuSeconds: number;
  readonly rssMib: number;
  readonly command: string;
  readonly hasEnvMarker: boolean;
  readonly envReadable: boolean;
}

export interface GroupStats {
  readonly memberCount: number;
  readonly totalCpuSeconds: number;
  readonly totalRssMib: number;
}

export interface ScanBudgetOptions {
  readonly timeoutMs?: number;
  readonly targetPgids?: readonly number[];
  readonly currentUid?: number;
}

export interface ProcIdentity {
  readonly startTime: string;
  readonly pgid: number;
}

export interface ProcessControl {
  scanByOutbox(outboxId: string, options?: ScanBudgetOptions): Promise<ScannedProcess[]>;
  scanGroup(pgid: number, outboxId: string, options?: ScanBudgetOptions): Promise<ScannedProcess[]>;
  readGroupStats(pgid: number): Promise<GroupStats>;
  isGroupEmpty(pgid: number): Promise<boolean>;
  signalGroup(pgid: number, signal: ProcessSignal): Promise<void>;
  readProcStartTime?(pid: number, options?: { readonly timeoutMs?: number }): Promise<string | null>;
  readProcIdentity?(pid: number, options?: { readonly timeoutMs?: number }): Promise<ProcIdentity | null>;
  isPidAlive?(pid: number): Promise<boolean>;
  signalPid?(pid: number, signal: ProcessSignal): Promise<void>;
}
