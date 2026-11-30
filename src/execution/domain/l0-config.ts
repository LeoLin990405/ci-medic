// Table-driven L0 hard resource limits (design D-3, §5.7 open-closed, D0 Q-C6-D-03).
export interface L0LimitsConfig {
  readonly cpuSeconds: number;
  readonly rssMib: number;
  readonly pids: number;
  readonly diskMib: number;
  readonly outputLines: number;
  readonly outputBytes: number;
  readonly maxConsecutivePsErrors?: number;
}

export const DEFAULT_L0_CONFIG: L0LimitsConfig = {
  cpuSeconds: 600,
  rssMib: 1024,
  pids: 64,
  diskMib: 50,
  outputLines: 2000,
  outputBytes: 4194304,
};

export type L0ResourceDetector =
  | "resource_cpu"
  | "resource_memory"
  | "resource_pids"
  | "resource_disk"
  | "resource_output";

export interface L0Observation {
  readonly cpuSeconds?: number;
  readonly rssMib?: number;
  readonly pids?: number;
  readonly diskMib?: number;
  readonly outputLines?: number;
  readonly outputBytes?: number;
}

export interface L0CheckResult {
  readonly exceeded: boolean;
  readonly detector?: L0ResourceDetector;
  readonly resourceKey?: "cpu" | "memory" | "pids" | "disk" | "output";
  readonly observed?: number;
  readonly threshold?: number;
}

interface L0Rule {
  readonly detector: L0ResourceDetector;
  readonly resourceKey: "cpu" | "memory" | "pids" | "disk" | "output";
  readonly observe: (obs: L0Observation) => number | undefined;
  readonly limit: (cfg: L0LimitsConfig) => number;
}

const L0_RULES: readonly L0Rule[] = [
  { detector: "resource_cpu", resourceKey: "cpu", observe: (o) => o.cpuSeconds, limit: (c) => c.cpuSeconds },
  { detector: "resource_memory", resourceKey: "memory", observe: (o) => o.rssMib, limit: (c) => c.rssMib },
  { detector: "resource_pids", resourceKey: "pids", observe: (o) => o.pids, limit: (c) => c.pids },
  { detector: "resource_disk", resourceKey: "disk", observe: (o) => o.diskMib, limit: (c) => c.diskMib },
  { detector: "resource_output", resourceKey: "output", observe: (o) => o.outputLines, limit: (c) => c.outputLines },
  { detector: "resource_output", resourceKey: "output", observe: (o) => o.outputBytes, limit: (c) => c.outputBytes },
];

/** Evaluates observed L0 metrics against the configured table. */
export function evaluateL0Limits(
  observed: L0Observation,
  config: L0LimitsConfig = DEFAULT_L0_CONFIG,
): L0CheckResult {
  for (const rule of L0_RULES) {
    const val = rule.observe(observed);
    const max = rule.limit(config);
    if (val !== undefined && val > max) {
      return {
        exceeded: true,
        detector: rule.detector,
        resourceKey: rule.resourceKey,
        observed: val,
        threshold: max,
      };
    }
  }
  return { exceeded: false };
}
