// Typed domain re-export of the single shared exec-shim FD 4 status-pipe state machine (R4-8 / A2-C4 / H-18 S5).
// Production src/execution/launcher.js imports ../status-pipe-state.mjs directly so there is only ONE FSM implementation.
export {
  createStatusPipeTracker,
  type ChildExitSnapshot,
  type PostGoOutcome,
  type StatusPipeTracker,
} from "../status-pipe-state.mjs";
