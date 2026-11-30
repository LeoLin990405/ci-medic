// In-memory fake ProcessControl adapter for unit and contract tests (design §2).
import type {
  GroupStats,
  ProcessControl,
  ProcessSignal,
  ScannedProcess,
} from "../../ports/process-control.js";

export interface FakeProcessControlController extends ProcessControl {
  readonly signals: Array<{ pgid: number; signal: ProcessSignal }>;
  setProcesses(outboxId: string, procs: ScannedProcess[]): void;
  setScanError(error: Error | null): void;
}

export function createFakeProcessControl(): FakeProcessControlController {
  const byOutbox = new Map<string, ScannedProcess[]>();
  const signals: Array<{ pgid: number; signal: ProcessSignal }> = [];
  let scanError: Error | null = null;

  function allProcs(): ScannedProcess[] {
    const out: ScannedProcess[] = [];
    for (const list of byOutbox.values()) out.push(...list);
    return out;
  }

  return {
    signals,
    setProcesses(outboxId: string, procs: ScannedProcess[]) {
      byOutbox.set(outboxId, [...procs]);
    },
    setScanError(error: Error | null) {
      scanError = error;
    },
    async scanByOutbox(outboxId: string): Promise<ScannedProcess[]> {
      if (scanError) throw scanError;
      return [...(byOutbox.get(outboxId) ?? [])];
    },
    async scanGroup(pgid: number, outboxId: string): Promise<ScannedProcess[]> {
      if (scanError) throw scanError;
      const inGroup = allProcs().filter((p) => p.pgid === pgid);
      if (inGroup.length > 0) return inGroup;
      return (byOutbox.get(outboxId) ?? []).filter((p) => p.pgid === pgid);
    },
    async readGroupStats(pgid: number): Promise<GroupStats> {
      if (scanError) throw scanError;
      const procs = allProcs().filter((p) => p.pgid === pgid);
      return {
        memberCount: procs.length,
        totalCpuSeconds: procs.reduce((acc, p) => acc + p.cpuSeconds, 0),
        totalRssMib: procs.reduce((acc, p) => acc + p.rssMib, 0),
      };
    },
    async isGroupEmpty(pgid: number): Promise<boolean> {
      if (scanError) throw scanError;
      return allProcs().every((p) => p.pgid !== pgid);
    },
    async signalGroup(pgid: number, signal: ProcessSignal): Promise<void> {
      signals.push({ pgid, signal });
      if (signal === "SIGKILL") {
        for (const [oid, list] of byOutbox.entries()) {
          byOutbox.set(oid, list.filter((p) => p.pgid !== pgid));
        }
      }
    },
  };
}
