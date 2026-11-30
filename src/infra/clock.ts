// Real clock for contract tests. Product callers that need a clock port use this
// only in tests; a failed clock must throw ClockUnavailable instead of reading
// the process clock again (the fake does that).
export interface Clock {
  now(): string;
}

export function systemClockForTests(): Clock {
  return {
    now(): string {
      return new Date().toISOString();
    },
  };
}
