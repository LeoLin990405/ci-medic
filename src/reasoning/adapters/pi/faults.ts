// Internal fault-injection registry for pi adapter tests (consumed by src/reasoning/testing.ts).
// Production code never imports src/reasoning/testing.ts (enforced by dependency-cruiser).

export type FaultSpec =
  | "finish_turn_throws"
  | "pi_echo_raw_args_error"
  | "pi_reject_after_prescan"
  | "pi_early_reject"
  | "raw_args_unavailable"
  | "abort_after_capture"
  | "payload_mismatch"
  | { kind: "hold_goal_view"; ms: number };

export type TestSleepFn = (ms: number, signal: AbortSignal) => Promise<void>;

export interface ScriptedObserver {
  onCount?(payload: unknown): void;
  onStream?(payload: unknown): void;
}

export interface FaultState {
  faults: FaultSpec[];
  testSleep?: TestSleepFn;
  scriptedObserver?: ScriptedObserver;
}

const faultRegistry = new WeakMap<object, FaultState>();

export function registerFaultTarget(target: object): FaultState {
  const existing = faultRegistry.get(target);
  if (existing) return existing;
  const state: FaultState = { faults: [] };
  faultRegistry.set(target, state);
  return state;
}

export function setTestSleep(target: object, sleep: TestSleepFn): void {
  const state = registerFaultTarget(target);
  state.testSleep = sleep;
}

export function getTestSleep(target: object): TestSleepFn | undefined {
  return faultRegistry.get(target)?.testSleep;
}

export function setScriptedObserver(target: object, observer: ScriptedObserver): void {
  const state = registerFaultTarget(target);
  state.scriptedObserver = observer;
}

export function getScriptedObserver(target: object): ScriptedObserver | undefined {
  return faultRegistry.get(target)?.scriptedObserver;
}

export function attachFault(target: object, fault: FaultSpec): void {
  let state = faultRegistry.get(target);
  if (!state) {
    state = { faults: [] };
    faultRegistry.set(target, state);
  }
  state.faults.push(fault);
}

export function getFaults(target: object): readonly FaultSpec[] {
  return faultRegistry.get(target)?.faults ?? [];
}

export function consumeFault(
  target: object,
  kind: Exclude<FaultSpec, { kind: "hold_goal_view"; ms: number }>,
): boolean {
  const state = faultRegistry.get(target);
  if (!state) return false;
  const idx = state.faults.indexOf(kind);
  if (idx === -1) return false;
  state.faults.splice(idx, 1);
  return true;
}

export function hasFault(
  target: object,
  kind: Exclude<FaultSpec, { kind: "hold_goal_view"; ms: number }>,
): boolean {
  const state = faultRegistry.get(target);
  if (!state) return false;
  return state.faults.includes(kind);
}

export function getHoldGoalViewMs(target: object): number {
  const state = faultRegistry.get(target);
  if (!state) return 0;
  for (const f of state.faults) {
    if (typeof f === "object" && f.kind === "hold_goal_view") {
      return f.ms;
    }
  }
  return 0;
}
