// Test-only fault injection entry for Reasoning (C5-RT-01b, C5-RT-02c, C5-TURN-02a/02b/04a).
// Restricted to tests/** by dependency-cruiser rule `testing-only-from-tests`.

import {
  attachFault,
  setScriptedObserver as setInternalScriptedObserver,
  setTestSleep as setInternalTestSleep,
  type FaultSpec,
  type ScriptedObserver,
  type TestSleepFn,
} from "./adapters/pi/faults.js";

export type { FaultSpec, ScriptedObserver, TestSleepFn };

export function injectFault(runtime: object, fault: FaultSpec): void {
  attachFault(runtime, fault);
}

export function setTestSleep(runtime: object, sleep: TestSleepFn): void {
  setInternalTestSleep(runtime, sleep);
}

export function attachScriptedObserver(runtime: object, observer: ScriptedObserver): void {
  setInternalScriptedObserver(runtime, observer);
}

// Raw constructors stay on this test-only module. The public index does not export them:
// a usable runtime has to come from AgentRuntimeFactory, whose start() loads the prompt
// resource before runTurn is allowed to call a provider (R9, C1-ARCH-02, C5-FAC-01, C5-CTX-02b).
export { createPiAgentRuntime } from "./adapters/pi/runtime.js";
export { createStepExecutor } from "./application/request-wrapper.js";
export { createAnthropicProvider, createOpenAIProvider } from "./adapters/pi/providers.js";

export {
  createScriptedAgentRuntime,
  createScriptedProvider,
} from "./adapters/pi/scripted.js";

