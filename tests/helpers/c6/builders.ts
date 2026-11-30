// C6-specific test data builders. Reuses C1 builders for shared contracts; the defaults here
// are valid per the C6 specs (`03` §5.6). Synthetic and low-entropy like the C1 originals.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** The eleven mock modes (C1's ten plus `flood_output`). */
export const MOCK_MODES = [
  "patch",
  "hang",
  "hang_ignore_term",
  "crash",
  "edit_tests",
  "out_of_scope",
  "noop",
  "loop_tool",
  "silent_hang",
  "slow_progress",
  "flood_output",
] as const;

/** A lifecycle-log line in design D-8 shape (C8 U4-23). Default values are valid. */
export function aLifecycleLine(overrides: Any = {}): Any {
  return {
    kind: "start",
    role: "worker",
    goal_id: "g_01JD0000000000000000000G1",
    task_id: "t_01JD0000000000000000000T1",
    outbox_id: "o_01JD0000000000000000000X1",
    pgid: 4242,
    argv: ["mock", "--mode", "patch"],
    signal: null,
    source: "supervisor",
    exit_code: null,
    monotonic_ms: 1000,
    wall_ts: "2026-11-27T12:00:01.000Z",
    ...overrides,
  };
}

/** A structured tool-call line the mock `loop_tool` mode emits once per second. */
export function aToolCallLine(tool = "Edit", input: Any = { file: "src/a.ts", old: "x", new: "y" }): string {
  return JSON.stringify({ type: "tool_call", tool, input });
}

/** The seven review checks in C1-CON-05 `check_result` shape; default is all ok. */
export const CHECKS_OK = [
  { id: "fresh_clone_tests", ok: true, detail: "7 passed" },
  { id: "scope", ok: true, detail: "in scope" },
  { id: "tests_untouched", ok: true, detail: "tests untouched" },
  { id: "no_new_deps", ok: true, detail: "no new deps" },
  { id: "no_ci_or_lockfile_change", ok: true, detail: "no ci/lockfile change" },
  { id: "no_skip_only_or_deleted", ok: true, detail: "no skip/only/deleted" },
  { id: "no_secrets_in_diff", ok: true, detail: "no secrets" },
];