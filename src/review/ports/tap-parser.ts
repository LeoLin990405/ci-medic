// Review TAP parser port (design §3.3 anti-corruption layer). Leaf port module.

export type ParsedTestStatus = "ok" | "not_ok" | "skip" | "todo";

export interface ParsedTestCase {
  readonly id: string;
  readonly status: ParsedTestStatus;
}

export interface TapParseOptions {
  readonly rootDir?: string;
  readonly allowedRoots?: readonly string[];
  readonly requireSummary?: boolean;
}

export interface TestResults {
  readonly tests: readonly ParsedTestCase[];
  readonly plan: { readonly start: number; readonly end: number } | null;
  readonly exitCode: number;
  readonly parsable: boolean;
  readonly planConsistent: boolean;
  readonly hasCompleteSummary?: boolean;
  readonly hasFileIdentity?: boolean;
  readonly hasDuplicateIds?: boolean;
  readonly hasParentFailures?: boolean;
  readonly hasParentSkipOrTodo?: boolean;
}

export interface TapParser {
  parse(output: string, exitCode: number, opts?: TapParseOptions): TestResults;
}
