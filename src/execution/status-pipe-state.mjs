// Single shared exec-shim FD 4 status-pipe state machine (R3-5 / R4-8 / R5-06 / A1 #7 / A2 C5 / H-18 S5).
// Imported directly by BOTH production src/execution/launcher.js AND src/execution/domain/status-pipe-state.ts.
// Zero I/O, zero dependencies.
//
// Invariants:
// - 'M' / 'E' / 'A' settle postGo immediately as failure (explicit failure ALWAYS wins over pre-exec 'X').
// - Raw 'X' NEVER settles postGo as ok while FD 4 is still open (so split-frame 'X' + 'E' still rejects).
// - At FD 4 EOF without explicit 'M'/'E'/'A', missing 'R' or missing 'X' deterministically fails;
//   'R' + 'X' + EOF stays conservatively undecided (does NOT guess exec_failed from signal-exit timers,
//   while exact kind:"start" counting remains HELD per H-18 S5).

export function createStatusPipeTracker() {
  let statusBytes = "";
  let ready = false;
  let postGo = null;

  function settle(outcome) {
    if (postGo === null) {
      postGo = outcome;
    }
    return postGo;
  }

  return {
    onChunk(chunk) {
      statusBytes += String(chunk);
      if (statusBytes.includes("R")) {
        ready = true;
      }
      if (statusBytes.includes("M")) {
        settle({ ok: false, refusedReason: "snapshot_mismatch" });
      } else if (statusBytes.includes("E")) {
        settle({ ok: false, execFailed: true, reason: "exec_failed" });
      } else if (statusBytes.includes("A")) {
        settle({ ok: false, execFailed: true, reason: "shim_aborted" });
      }
      // Do NOT settle on raw 'X' here: explicit 'E'/'M'/'A' may still arrive before FD 4 closes.
      return { ready, postGo };
    },

    onEof(_childExit) {
      if (postGo !== null) return postGo;
      if (statusBytes.includes("M")) {
        return settle({ ok: false, refusedReason: "snapshot_mismatch" });
      }
      if (statusBytes.includes("E")) {
        return settle({ ok: false, execFailed: true, reason: "exec_failed" });
      }
      if (statusBytes.includes("A")) {
        return settle({ ok: false, execFailed: true, reason: "shim_aborted" });
      }
      if (!statusBytes.includes("R")) {
        return settle({ ok: false, execFailed: true, reason: "shim_init_failed" });
      }
      if (statusBytes.includes("X")) {
        return settle({ ok: true });
      }
      return settle({ ok: false, execFailed: true, reason: "shim_eof_before_exec" });
    },

    isReady() {
      return ready;
    },

    hasPreExecX() {
      return ready && statusBytes.includes("X") && postGo === null;
    },

    currentOutcome() {
      return postGo;
    },
  };
}
