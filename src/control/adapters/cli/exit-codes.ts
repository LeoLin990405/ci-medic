// Closed-surface CLI exit code table (C7-CLI-01, design 5.7 & D-8).
// Once published, only additions are permitted; meanings and numbers are frozen.

export const EXIT_CODES = {
  SUCCESS: 0,
  UNEXPECTED: 1,
  USAGE_OR_INPUT: 2,
  NOTHING_TO_SUBMIT: 3,
  ISOLATION_UNAVAILABLE: 4,
  TRACE_INTEGRITY_FAILURE: 5,
  AUTH_FAILED: 6,
  API_UNREACHABLE: 7,
  IDEMPOTENCY_CONFLICT: 8,
  TOO_MANY_ACTIVE_GOALS: 9,
  GOAL_STOPPED: 10,
  NOT_CONFIRMED_IN_TIME: 11,
  CONFIG_ERROR: 78,
  INTERRUPTED: 130,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export interface ExitCodeDoc {
  readonly code: ExitCode;
  readonly meaning: string;
}

export const EXIT_CODE_TABLE: ReadonlyArray<ExitCodeDoc> = [
  { code: EXIT_CODES.SUCCESS, meaning: "success" },
  { code: EXIT_CODES.UNEXPECTED, meaning: "unexpected error" },
  {
    code: EXIT_CODES.USAGE_OR_INPUT,
    meaning:
      "usage or input error (bad arguments, invalid fixture manifest, unknown or ambiguous scenario, reset failure, invalid trace file, API 400, test command could not run or timed out)",
  },
  { code: EXIT_CODES.NOTHING_TO_SUBMIT, meaning: "nothing to submit (fixture tests pass)" },
  {
    code: EXIT_CODES.ISOLATION_UNAVAILABLE,
    meaning:
      "isolation required but unavailable (container sandbox required for an external or drifted target — including a snapshot that fails verification before exec or after the run, C1-CON-15 v6.2, amendments-register R44b — or with sandbox.container on, amendments-register R5 ③; or no host write-confinement for a trusted fixture, C7-INT-02)",
  },
  { code: EXIT_CODES.TRACE_INTEGRITY_FAILURE, meaning: "trace integrity failure or server/offline verdict mismatch" },
  { code: EXIT_CODES.AUTH_FAILED, meaning: "authentication or authorization failed (API 401/403, required token missing)" },
  { code: EXIT_CODES.API_UNREACHABLE, meaning: "API unreachable or not ready (connection refused, API 503 after retries)" },
  { code: EXIT_CODES.IDEMPOTENCY_CONFLICT, meaning: "idempotency conflict (API 409)" },
  { code: EXIT_CODES.TOO_MANY_ACTIVE_GOALS, meaning: "too many active goals (API 429)" },
  { code: EXIT_CODES.GOAL_STOPPED, meaning: "goal ended stopped (with --wait)" },
  {
    code: EXIT_CODES.NOT_CONFIRMED_IN_TIME,
    meaning: "not confirmed in time (kill report with unknown/stop_failed rows or without goal.stopped, --wait timeout)",
  },
  { code: EXIT_CODES.CONFIG_ERROR, meaning: "configuration error (C1-CFG-03)" },
  { code: EXIT_CODES.INTERRUPTED, meaning: "interrupted" },
];

export function exitCodeForApiStatus(status: number): ExitCode {
  switch (status) {
    case 400:
    case 404:
      return EXIT_CODES.USAGE_OR_INPUT;
    case 401:
    case 403:
      return EXIT_CODES.AUTH_FAILED;
    case 409:
      return EXIT_CODES.IDEMPOTENCY_CONFLICT;
    case 429:
      return EXIT_CODES.TOO_MANY_ACTIVE_GOALS;
    case 503:
      return EXIT_CODES.API_UNREACHABLE;
    default:
      return EXIT_CODES.UNEXPECTED;
  }
}

export function renderHelpText(commands: ReadonlyArray<{ readonly name: string; readonly summary: string }>): string {
  const lines: string[] = [
    "Usage: npm run cli -- <command> [options]",
    "",
    "Commands:",
    ...commands.map((c) => `  ${c.name.padEnd(16)}  ${c.summary}`),
    "",
    "Exit codes:",
    ...EXIT_CODE_TABLE.map((entry) => `  ${String(entry.code).padEnd(4)}  ${entry.meaning}`),
  ];
  return `${lines.join("\n")}\n`;
}
