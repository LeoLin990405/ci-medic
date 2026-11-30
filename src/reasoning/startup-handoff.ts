// Host-internal single-FD script startup handoff (R15-03 / A1 #4).
// NOT re-exported from src/reasoning/index.ts; used exclusively by src/main.ts so the
// single non-blocking FD read performed during startup validation is forwarded to the
// scripted runtime without reopening script_path or exposing conflicting { script, script_path }
// on the public AgentRuntimeFactory API.

export {
  attachStartupScriptHandoff,
  readStartupScriptHandoff,
  type StartupScriptHandoffToken,
} from "./adapters/pi/scripted.js";
