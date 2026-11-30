// C3-SCOPE-01a, C3-SCOPE-02a, C3-SCOPE-02b, C3-SCOPE-03a, C3-VO-01a, C3-ID-01a (specs/budget-scope-ids.md)
import { expect, it } from "vitest";
import { errorText, sk } from "../../helpers/sut.js";
import { sha256hex } from "../../helpers/jcs.js";
import { expectedId } from "../../helpers/c3/ids.js";
import { GoalRun } from "../../helpers/c3/run.js";
import { orch, scope } from "../../helpers/c3/sut.js";
import { S } from "./cases/common.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Calls a constructor-like export either as a function or with `new` (C1-SKL-03a does the same). */
function construct<T = Any>(fn: Any, ...args: unknown[]): T {
  try {
    return fn(...args);
  } catch (e) {
    if (e instanceof TypeError && /class constructor/i.test(String(e))) return new fn(...args);
    throw e;
  }
}
/** The `InvalidValue{reason}` of a construction that must fail. */
function failureOf(fn: Any, ...args: unknown[]): string {
  let caught: unknown;
  try {
    construct(fn, ...args);
  } catch (e) {
    caught = e;
  }
  expect(caught, `expected ${String(fn?.name)}(${JSON.stringify(args)}) to throw InvalidValue`).toBeInstanceOf(Error);
  const err = caught as Any;
  return String(err.reason ?? err.code ?? err.message);
}

// ---------- C3-SCOPE-01a ----------
const REASON_SAMPLES: Array<[string, string]> = [
  ["empty", ""],
  ["absolute", "/etc/**"],
  ["backslash", "src\\a.ts"],
  ["parent_segment", "../x/**"],
  ["non_canonical", "src//a.ts"],
  ["unsupported_syntax", "src/a**.ts"],
  ["too_broad", "**"],
  ["protected_path", "package.json"],
];
const MORE_REASON_SAMPLES: Array<[string, string]> = [
  ["empty", "   "],
  ["absolute", "C:/x/**"],
  ["absolute", "~/.ssh/**"],
  ["non_canonical", "src/./a.ts"],
  ["non_canonical", "src/"],
  ["unsupported_syntax", "src/{a,b}.ts"],
  ["too_broad", "*"],
  ["too_broad", "**/*"],
  ["too_broad", "**/**"],
  ["too_broad", "**/src/*"],
  ["protected_path", ".github/workflows/ci.yml"],
  ["protected_path", "src/vendor/.git/config"],
  ["protected_path", "node_modules/x.js"],
];
const OK_GLOBS = ["src/**/*.ts", "lib/cart.ts", "src/?.ts", "src/**/*.json"];

it(`Scenario: ${S.SCOPE01A}`, async () => {
  const ScopeGlob = await scope("ScopeGlob");
  for (const [reason, sample] of [...REASON_SAMPLES, ...MORE_REASON_SAMPLES]) {
    expect(failureOf(ScopeGlob, sample), `${JSON.stringify(sample)} → ${reason}`).toContain(reason);
  }
  for (const glob of OK_GLOBS) {
    expect(() => construct(ScopeGlob, glob), `${glob} is accepted`).not.toThrow();
  }
  // the table's `empty` row also covers a non-string (its parenthetical says `type`): either reason is accepted
  expect(["empty", "type"]).toContain(failureOf(ScopeGlob, 42));
});

// ---------- C3-SCOPE-02a ----------
const MATCHER_TABLE: Array<[string, string[], string[]]> = [
  ["src/*.ts", ["src/a.ts"], ["src/x/a.ts", "src/a.tsx"]],
  ["src/**", ["src/a.ts", "src/x/y/a.ts"], ["srcx/a.ts", "src"]],
  ["src/**/*.ts", ["src/a.ts", "src/x/a.ts"], ["src/x/a.js"]],
  ["**/cart.ts", ["cart.ts", "a/b/cart.ts"], ["a/cart.tsx"]],
  ["src/?.ts", ["src/a.ts"], ["src/ab.ts"]],
];

it(`Scenario: ${S.SCOPE02A}`, async () => {
  const matches = await scope("matches");
  for (const [glob, yes, no] of MATCHER_TABLE) {
    for (const path of yes) expect(matches(path, glob), `matches(${path}, ${glob})`).toBe(true);
    for (const path of no) expect(matches(path, glob), `matches(${path}, ${glob})`).toBe(false);
  }
});

// ---------- C3-SCOPE-02b ----------
const PERMITS_ROWS: Array<[string, string[], string[], string[]]> = [
  ["ok", ["src/**"], ["src/**"], ["src/a.ts"]],
  ["protected", ["src/**"], ["src/**"], ["src/x/y/package.json", "src/node_modules/z.js", "src/.env.local"]],
  ["nested-git", ["src/**"], ["src/**"], ["src/vendor/.git/config", "src/vendor/.git/hooks/pre-commit", "src/sub/.git", "src/sub/.gitmodules"]],
  ["non-canonical", ["src/**"], ["src/**"], ["src/../.git/config", "/etc/passwd", "src\\a.ts", "./src/a.ts", "src/./package.json", "src//a.ts", "src/a/"]],
  ["outside", ["src/**"], ["src/cart/**"], ["src/payments/a.ts"]],
];
const PERMITS_EXPECT: Record<string, boolean> = { ok: true, protected: false, "nested-git": false, "non-canonical": false, outside: false };

for (const [row, task, allowed, paths] of PERMITS_ROWS) {
  it(`Scenario: ${S.SCOPE02B} [${row}]`, async () => {
    const Scope = await scope("Scope");
    const sc = construct(Scope, task, allowed);
    for (const path of paths) {
      expect(sc.permits(path), `permits(${path}) with task ${JSON.stringify(task)} / allowed ${JSON.stringify(allowed)}`).toBe(PERMITS_EXPECT[row]);
    }
  });
}

// ---------- C3-SCOPE-03a ----------
const CONTAINMENT_ROWS: Array<[string, string[], string[], boolean]> = [
  ["prefix", ["src/**", "lib/util.ts"], ["src/cart/**"], true],
  ["prefix-file", ["src/**", "lib/util.ts"], ["src/*.ts"], true],
  ["literal", ["src/**", "lib/util.ts"], ["lib/util.ts"], true],
  ["outside", ["src/**", "lib/util.ts"], ["lib/*.ts", "tests/**", "src2/**"], false],
  ["conservative", ["src/*.ts"], ["src/?.ts"], false],
];

for (const [row, allowed, globs, contained] of CONTAINMENT_ROWS) {
  it(`Scenario: ${S.SCOPE03A} [${row}]`, async () => {
    // Containment has no dedicated export: it is observed through Policy's `scope` rule, the only
    // consumer C3 names (C3-POL-05), on a dispatch decision whose globs are the task glob G.
    const run = await GoalRun.start({ allowed_scope: allowed });
    run.toDispatch();
    for (const glob of globs) {
      const result = run.checkNow("dispatch", { objective: "fix the off-by-one", scope_globs: [glob] });
      expect(result?.allow, `${row}: ${glob}`).toBe(contained);
      if (!contained) {
        expect(result.rule, `${row}: ${glob}`).toBe("scope");
        expect(result.detail, `${row}: ${glob}`).toContain("not_within_allowed_scope");
      }
    }
  });
}

// ---------- C3-VO-01a ----------
it(`Scenario: ${S.VO01A}`, async () => {
  const Scope = await scope("Scope");
  const Spent = await orch("Spent");
  const spent = { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 };
  const eleven = Array.from({ length: 11 }, (_, i) => `src/d${i}/**`);
  expect(failureOf(Scope, [], ["src/**"])).toContain("scope_empty");
  expect(failureOf(Scope, ["src/**"], [])).toContain("scope_empty");
  expect(failureOf(Scope, eleven, ["src/**"])).toContain("scope_too_many");
  expect(failureOf(Scope, ["src/**"], eleven)).toContain("scope_too_many");
  expect(failureOf(Scope, ["src/**", "../x"], ["src/**"]), "an invalid task glob is rejected").toBeTruthy();
  expect(failureOf(Scope, ["src/**"], ["../x"]), "an invalid allowed glob is rejected").toBeTruthy();
  expect(failureOf(Spent, { ...spent, tokens: -1 })).toContain("negative");
  expect(failureOf(Spent, { ...spent, agent_turns: 1.5 })).toContain("non_integer");
  expect(() => construct(Scope, ["src/**"], ["src/**"])).not.toThrow();
  expect(() => construct(Spent, spent)).not.toThrow();
});

// ---------- C3-ID-01a ----------
/**
 * Expected values computed by the tester with an independent implementation (node:crypto sha256 +
 * a hand-written Crockford Base32 encoder, MSB-first 5-bit groups over the first 10 bytes), per
 * budget-scope-ids.md C3-ID-01 and D0 Q-C3-D-15. The seed's first ULID contributes its first 10
 * characters; a seed without a ULID contributes `0000000000`.
 */
const VECTORS = [
  { seed: "e_01JDE000000000000000000007", digest: "9587e94bc7762c88c5198cc626bc69dd347e9eca5c90a1eba3b4590257074583", t: "t_01JDE00000JP3YJJY7ERP8HH8S", g: "g_01JDE00000JP3YJJY7ERP8HH8S" },
  { seed: "policy.allowed:o_01JDX000000000000000000042", digest: "14a83d5d2769262bf1b587f5282118af345151698887da91b090f16a33b383eb", t: "t_01JDX000002JM3TQ97D4K2QWDN", g: "g_01JDX000002JM3TQ97D4K2QWDN" },
  { seed: "no-ulid-here", digest: "d4b6452ff063d38397d7f4b67ddccab62c25bace32f27aec532b9f51135349ba", t: "t_0000000000TJV4ABZGCF9R75YQ", g: "g_0000000000TJV4ABZGCF9R75YQ" },
];

it(`Scenario: ${S.ID01A}`, async () => {
  const deriveId = await orch("deriveId");
  for (const v of VECTORS) {
    expect(sha256hex(v.seed), "the digest the vectors were computed from").toBe(v.digest);
    expect(deriveId("t", v.seed, sha256hex)).toBe(v.t);
    expect(deriveId("g", v.seed, sha256hex)).toBe(v.g);
  }

  // 10 000 random seeds from a printed, fixed xorshift32 stream
  let state = 0x9e3779b9;
  const rnd32 = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const ulid = () => Array.from({ length: 26 }, () => CROCKFORD[rnd32() % 32]).join("");
  const seedKinds = [
    (i: number) => `no-ulid-${i}`,
    () => `e_${ulid()}`,
    () => `turn_${ulid()}`,
    () => `prefix:${ulid()}:suffix`,
    () => `${ulid()}${ulid()}`, // 52 Crockford characters: no ULID with non-Crockford boundaries
  ];
  const validator = await sk("validator");
  const check = validator("ids.schema.json#/$defs/task_id");
  const seen = new Set<string>();
  const ids: string[] = [];
  for (let i = 0; i < 10_000; i++) {
    const seed = seedKinds[i % seedKinds.length](i);
    const a = deriveId("t", seed, sha256hex);
    expect(a, `seed ${JSON.stringify(seed)}`).toBe(deriveId("t", seed, sha256hex)); // stable
    expect(seen.has(a), `collision on ${a}`).toBe(false);
    seen.add(a);
    expect(a, "agrees with the in-suite independent implementation").toBe(expectedId("t", seed));
    ids.push(a);
  }
  for (const id of ids) {
    const r = check(id);
    expect(r?.ok, `${id}: ${errorText(r)}`).toBe(true);
  }
  console.log(`C3-ID-01a: ${ids.length} random ids; seed stream xorshift32(0x9e3779b9)`);
});
