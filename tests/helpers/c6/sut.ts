// C6 stable entry points (the C6 testers' counterpart of tests/helpers/sut.ts).
// Every module is a public context `index.ts` named by the C6 specs; a missing module or
// export becomes an error inside the test case (`missing module …` / `missing export …`).
import { importOrFail } from "../importOrFail.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** An export of `src/execution/index.ts` (executors, launcher entry points, factories, lifecycle). */
export function execution(name: string): Promise<Any> {
  return importOrFail("src/execution/index.ts", name);
}

/** An export of `src/review/index.ts` (run_review executor, the seven checks). */
export function review(name: string): Promise<Any> {
  return importOrFail("src/review/index.ts", name);
}

/** An export of `src/intake/index.ts` (C7a: applyFixturePatches). */
export function intake(name: string): Promise<Any> {
  return importOrFail("src/intake/index.ts", name);
}

/** An export of `src/shared-kernel/index.ts` (C7a `requiredSandbox`; C1 fixtures) delivered to C6. */
export function sharedKernel(name: string): Promise<Any> {
  return importOrFail("src/shared-kernel/index.ts", name);
}

/** `requiredSandbox(target, flags)` (C7a → shared-kernel), the exact call the C6 specs make. */
export async function requiredSandbox(target: Any, flags: Any): Promise<Any> {
  const fn = await sharedKernel("requiredSandbox");
  return (fn as (t: Any, f: Any) => Any)(target, flags);
}