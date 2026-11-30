// D2 (C3-SCOPE-01..03, C3-VO-01): ScopeGlob, Scope, matches, containment, protected paths, Spent.
import { describe, expect, it } from "vitest";
import { Spent } from "../../../src/orchestration/index.js";
import {
  InvalidValue,
  Scope,
  ScopeGlob,
  isGlobContainedInAllowed,
  matches,
} from "../../../src/shared-kernel/index.js";
import {
  Scope as SubpathScope,
  ScopeGlob as SubpathScopeGlob,
  matches as subpathMatches,
} from "../../../src/shared-kernel/scope/index.js";

function expectInvalidValue(fn: () => unknown, expectedReason: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(InvalidValue);
  expect((caught as InvalidValue).reason).toBe(expectedReason);
}

describe("D2: ScopeGlob construction (C3-SCOPE-01)", () => {
  it("accepts valid ordinary globs including **/*.ts and src/**/*.json", () => {
    expect(Scope).toBe(SubpathScope);
    expect(ScopeGlob).toBe(SubpathScopeGlob);
    expect(matches).toBe(subpathMatches);
    for (const valid of ["src/**/*.ts", "lib/cart.ts", "src/?.ts", "src/**/*.json", "**/cart.ts", "**/*.ts", "**/package.json"]) {
      const g = ScopeGlob(valid);
      expect(g.value).toBe(valid);
      expect(String(g)).toBe(valid);
    }
  });

  it("rejects each documented invalid reason", () => {
    const badCases: Array<[unknown, string]> = [
      ["", "empty"],
      ["   ", "empty"],
      [null, "empty"],
      [42, "empty"],
      ["/etc/**", "absolute"],
      ["C:/Windows/**", "absolute"],
      ["~/secrets/**", "absolute"],
      ["src\\a.ts", "backslash"],
      ["../x/**", "parent_segment"],
      ["src/../a.ts", "parent_segment"],
      ["tests/../../.git/**", "parent_segment"],
      ["src//a.ts", "non_canonical"],
      ["src/./a.ts", "non_canonical"],
      ["src/a/", "non_canonical"],
      ["./src/a.ts", "non_canonical"],
      ["src/{a,b}.ts", "unsupported_syntax"],
      ["src/[ab].ts", "unsupported_syntax"],
      ["!src/a.ts", "unsupported_syntax"],
      ["src/(a).ts", "unsupported_syntax"],
      ["src/a**.ts", "unsupported_syntax"],
      ["*", "too_broad"],
      ["**", "too_broad"],
      ["**/*", "too_broad"],
      ["**/**", "too_broad"],
      ["**/foo/*", "too_broad"],
      ["package.json", "protected_path"],
      ["src/vendor/.git/config", "protected_path"],
      ["src/vendor/.git/**", "protected_path"],
      [".github/workflows/*.yml", "protected_path"],
      [".circleci/**", "protected_path"],
      [".gitlab-ci.yml", "protected_path"],
      [".agentware.toml", "protected_path"],
      ["src/node_modules/**", "protected_path"],
      ["src/.env.local", "protected_path"],
      ["pnpm-lock.yaml", "protected_path"],
    ];
    for (const [input, reason] of badCases) {
      expectInvalidValue(() => ScopeGlob(input), reason);
    }
  });
});

describe("D2: matches (C3-SCOPE-02a)", () => {
  it("matches and rejects every row in the C3-SCOPE-02 table", () => {
    expect(matches("src/a.ts", "src/*.ts")).toBe(true);
    expect(matches("src/x/a.ts", "src/*.ts")).toBe(false);
    expect(matches("src/a.tsx", "src/*.ts")).toBe(false);

    expect(matches("src/a.ts", "src/**")).toBe(true);
    expect(matches("src/x/y/a.ts", "src/**")).toBe(true);
    expect(matches("srcx/a.ts", "src/**")).toBe(false);
    expect(matches("src", "src/**")).toBe(false);

    expect(matches("src/a.ts", "src/**/*.ts")).toBe(true);
    expect(matches("src/x/a.ts", "src/**/*.ts")).toBe(true);
    expect(matches("src/x/a.js", "src/**/*.ts")).toBe(false);

    expect(matches("cart.ts", "**/cart.ts")).toBe(true);
    expect(matches("a/b/cart.ts", "**/cart.ts")).toBe(true);
    expect(matches("a/cart.tsx", "**/cart.ts")).toBe(false);

    expect(matches("src/a.ts", "src/?.ts")).toBe(true);
    expect(matches("src/ab.ts", "src/?.ts")).toBe(false);
  });

  it("treats * as a wildcard even when the path contains a literal asterisk (R1 A1-C5)", () => {
    expect(matches("src/.env.*sample", "**/.env.*")).toBe(true);
    expect(matches("src/foo*bar.ts", "src/*.ts")).toBe(true);
    expect(matches("src/a*b", "src/a*b")).toBe(true);
  });
});

describe("D2: Scope.permits (C3-SCOPE-02b)", () => {
  it("permits canonical in-scope unprotected paths and rejects protected, nested git, non-canonical and out-of-scope paths", () => {
    const scope = Scope(["src/**"], ["src/**"]);
    expect(scope.permits("src/a.ts")).toBe(true);

    for (const p of [
      "src/x/y/package.json",
      "src/node_modules/z.js",
      "src/.env.local",
      "src/.env",
      "src/.env.*sample",
      ".env.*prod",
      "src/package-lock.json",
      "src/npm-shrinkwrap.json",
      "src/yarn.lock",
      "src/pnpm-lock.yaml",
    ]) {
      expect(scope.permits(p), p).toBe(false);
    }

    for (const p of [
      "src/vendor/.git/config",
      "src/vendor/.git/hooks/pre-commit",
      "src/sub/.git",
      "src/sub/.gitmodules",
    ]) {
      expect(scope.permits(p), p).toBe(false);
    }

    for (const p of [
      "src/../.git/config",
      "/etc/passwd",
      "src\\a.ts",
      "./src/a.ts",
      "src/./package.json",
      "src//a.ts",
      "src/a/",
    ]) {
      expect(scope.permits(p), p).toBe(false);
    }

    const narrowed = Scope(["src/**"], ["src/cart/**"]);
    expect(narrowed.permits("src/payments/a.ts")).toBe(false);
    expect(narrowed.permits("src/cart/total.ts")).toBe(true);
  });
});

describe("D2: glob containment (C3-SCOPE-03a)", () => {
  it("evaluates containment conservatively", () => {
    const allowed = [ScopeGlob("src/**"), ScopeGlob("lib/util.ts")];
    expect(isGlobContainedInAllowed(ScopeGlob("src/cart/**"), allowed)).toBe(true);
    expect(isGlobContainedInAllowed(ScopeGlob("src/*.ts"), allowed)).toBe(true);
    expect(isGlobContainedInAllowed(ScopeGlob("lib/util.ts"), allowed)).toBe(true);
    expect(isGlobContainedInAllowed(ScopeGlob("lib/*.ts"), allowed)).toBe(false);
    expect(isGlobContainedInAllowed(ScopeGlob("tests/**"), allowed)).toBe(false);
    expect(isGlobContainedInAllowed(ScopeGlob("src2/**"), allowed)).toBe(false);

    const wildcardAllowed = [ScopeGlob("src/*.ts")];
    expect(isGlobContainedInAllowed(ScopeGlob("src/?.ts"), wildcardAllowed)).toBe(false);
  });
});

describe("D2: Scope and Spent value objects (C3-VO-01a)", () => {
  it("rejects empty or >10 globs in Scope", () => {
    expectInvalidValue(() => Scope([], ["src/**"]), "scope_empty");
    const eleven = Array.from({ length: 11 }, (_, i) => `src/f${i}.ts`);
    expectInvalidValue(() => Scope(eleven, ["src/**"]), "scope_too_many");
    expectInvalidValue(() => Scope(["src/**"], []), "scope_empty");
    expectInvalidValue(() => Scope(["src/**"], eleven), "scope_too_many");
  });

  it("rejects negative or non-integer values in Spent and freezes valid instances", () => {
    expectInvalidValue(() => new Spent({ tokens: -1 }), "negative");
    expectInvalidValue(() => new Spent({ agent_turns: 1.5 }), "non_integer");

    const ok = new Spent({ tokens: 100, agent_turns: 2, worker_runs: 1, wall_clock_s: 30 });
    expect(ok.tokens).toBe(100);
    expect(ok.agent_turns).toBe(2);
    expect(ok.worker_runs).toBe(1);
    expect(ok.wall_clock_s).toBe(30);
    expect(Object.isFrozen(ok)).toBe(true);
  });
});
