// Leaf validator for C1 contracts/trusted-lock.v1.schema.json (R4 A1-#5).
// Kept free of intake-application dependencies so fixtures-lock, reset-fixture, and trigger share it with zero cycles.
import { validator } from "../../shared-kernel/index.js";

export interface TrustedLockExpectedEntry {
  readonly ids_sha256: string;
  readonly all_ok: boolean;
}

export interface TrustedLockScenario {
  readonly id: string;
  readonly base_commit: string;
  readonly base_tree: string;
  readonly trusted_trees: string[];
  readonly expected: Record<string, TrustedLockExpectedEntry>;
}

export interface TrustedLockFixture {
  readonly name: string;
  readonly manifest_sha256: string;
  readonly scenarios: TrustedLockScenario[];
}

export interface TrustedLockFile {
  readonly entries: TrustedLockFixture[];
}

export const ZERO_EXPECTED_SHA256 = "0".repeat(64);
const EXPECTED_PATH_RE = /^\/entries\/(\d+)\/scenarios\/(\d+)\/expected$/;

export interface ValidateTrustedLockOptions {
  /**
   * Explicitly permit empty `expected: {}` entries ONLY for R48-held static tooling
   * (`fixtures:lock --check`) or base-tree/patch-tree materialization paths that never consume
   * issued acceptance expectations.
   * Defaults to `false` (strict C1 `validator("trusted-lock.v1.schema.json")` enforcement,
   * preserving `expected_trees` errors).
   */
  readonly allowHeldEmptyExpected?: boolean;
}

export type ValidateTrustedLockResult =
  | { readonly ok: true; readonly heldEmptyExpected: boolean; readonly heldScenarios: readonly string[] }
  | { readonly ok: false; readonly errors: string[] };

/**
 * Validates a parsed lock object against C1 `contracts/trusted-lock.v1.schema.json` (R4 A1-#5; hardened R5-06 / A1 C4):
 * - Enforces all C1 JSON Schema and semantic rules, including `expected_trees` by default (`allowHeldEmptyExpected: false`).
 * - ONLY when `options.allowHeldEmptyExpected === true` waives `expected_trees` for genuinely empty
 *   `expected: {}` entries (while still rejecting partial/malformed `expected` objects), and explicitly
 *   reports `heldEmptyExpected: true` + `heldScenarios` so callers never mistake held empty locks for issued trust.
 * - Unconditionally rejects any unissued all-zero `ids_sha256` placeholder.
 */
export function validateTrustedLockDocument(
  parsed: unknown,
  options: ValidateTrustedLockOptions = {},
): ValidateTrustedLockResult {
  const allowHeldEmpty = options.allowHeldEmptyExpected === true;
  const validateLock = validator("trusted-lock.v1.schema.json");
  const check = validateLock(parsed);
  const errors: string[] = [];
  const heldScenarios: string[] = [];

  if (!check.ok) {
    const entries =
      parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
        ? ((parsed as {
            entries: Array<{ name?: unknown; scenarios?: Array<{ id?: unknown; expected?: unknown }> }>;
          }).entries)
        : null;
    for (const err of check.errors) {
      if (allowHeldEmpty && err.code === "expected_trees" && entries) {
        const m = EXPECTED_PATH_RE.exec(err.path);
        if (m) {
          const entry = entries[Number(m[1])];
          const sc = entry?.scenarios?.[Number(m[2])];
          if (
            sc &&
            sc.expected &&
            typeof sc.expected === "object" &&
            !Array.isArray(sc.expected) &&
            Object.keys(sc.expected as Record<string, unknown>).length === 0
          ) {
            heldScenarios.push(`${String(entry?.name ?? "?")}/${String(sc.id ?? "?")}`);
            continue;
          }
        }
      }
      errors.push(`invalid fixtures/TRUSTED.lock schema: ${err.path} (${err.code})`);
    }
  }

  // Reject any fabricated all-zero ids_sha256 placeholder in expected.
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)) {
    for (const entry of (parsed as { entries: TrustedLockFixture[] }).entries) {
      for (const sc of entry?.scenarios ?? []) {
        if (!sc?.expected || typeof sc.expected !== "object" || Array.isArray(sc.expected)) continue;
        for (const [tree, exp] of Object.entries(sc.expected)) {
          if (exp && typeof exp.ids_sha256 === "string" && exp.ids_sha256 === ZERO_EXPECTED_SHA256) {
            errors.push(
              `unissued all-zero placeholder expected ids_sha256 in lock: ${entry.name}/${sc.id}/${tree}`,
            );
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    heldEmptyExpected: heldScenarios.length > 0,
    heldScenarios,
  };
}
