// Composition root -> `./reasoning/index.js` (C5 public entry) for the R7 subprocess world.
import { reasoningDouble } from "./r7-main-world.js";

const reasoning = reasoningDouble();
export const AgentRuntimeFactory = reasoning.AgentRuntimeFactory;
export const ContextBuilder = reasoning.ContextBuilder;
// R23-06: the frozen C5 factories the composition root wires (C5-GV-01, C5-FAC-01).
export const LLMProviderFactory = reasoning.LLMProviderFactory;
export const createStoreGoalView = reasoning.createStoreGoalView;
export const createStoreTurnIndex = reasoning.createStoreTurnIndex;
export const createPromptStore = reasoning.createPromptStore;
export const createFileTrustedLockReader = reasoning.createFileTrustedLockReader;
// R25-05: scripted inherits pi's mandatory breaker registry (C5-FAC-01, C5-LLM-02d).
export const createBreakerRegistry = reasoning.createBreakerRegistry;
export const contextId = "reasoning";
