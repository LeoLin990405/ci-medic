// C7 acceptance-test helpers. New helpers live under tests/helpers/c7/; C1 helpers
// (tests/helpers/*.ts) are reused unchanged. The system under test is only reached through the
// entry points catalogued in entries.ts; a missing entry fails inside the case via
// importOrFail/requireFile, never at collection.
export * from "./harness.js";
export * from "./entries.js";
export * from "./pg.js";
export * from "./store.js";
export * from "./schema.js";
export * from "./http.js";
export * from "./procs.js";
export * from "./cli.js";
export * from "./hooks.js";
export * from "./assembly.js";
export * from "./givens.js";
export * from "./fakes.js";
export * from "./fixtures.js";
export * from "./killkit.js";
export * from "./chaos.js";

/** Full case title for a scenario and, when it has an `Examples:` table, its row identifier. */
export const scenarioTitle = (name: string, row?: string): string => `Scenario: ${name}${row ? ` [${row}]` : ""}`;

export { useTmpDirs, REPO_ROOT, repoPath, requireFile, requireOneOf } from "../repo.js";
export { run, git, jsonLines, type RunResult } from "../proc.js";
export { someTokens, aBudget, flagsSnapshot, FLAGS, CHECK_IDS, ID, anEvent, aScript, aTargetRequest, COMMIT_A, type EnvTokens } from "../builders.js";
export { synth, containsFragment } from "../synth.js";
export { sk, infra, fakes, validate, validateEvent, errorText, type ValidationResult } from "../sut.js";
export { copyWorkingTree, writeFiles } from "../gate.js";
export { treeHashOf } from "../tree.js";
