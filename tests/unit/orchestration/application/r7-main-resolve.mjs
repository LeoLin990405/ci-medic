// Test loader for `src/main.ts`: only the composition root's own imports are redirected, so the
// child runs the real main.ts, the real C4 host and the real registry against upstream doubles.
// `R7_UPSTREAM` selects what the C6 entries publish: `fake` (default), `inert`, or `absent`
// (the real one-line stubs, which export nothing).
const here = (name) => new URL(name, import.meta.url).href;

const ENTRIES = {
  "./infra/index.js": "r7-main-infra.ts",
  "./orchestration/index.js": "r7-main-domain.ts",
  "./reasoning/index.js": "r7-main-reasoning.ts",
};

const EXECUTION = new Set(["./execution/index.js"]);
const REVIEW = new Set(["./review/index.js"]);

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL ?? "";
  if (!parent.endsWith("/src/main.ts")) return nextResolve(specifier, context);
  if (EXECUTION.has(specifier) || REVIEW.has(specifier)) {
    const mode = process.env["R7_UPSTREAM"] ?? "fake";
    if (mode === "absent") return { url: "data:text/javascript,export {};", shortCircuit: true };
    const suffix = REVIEW.has(specifier) ? "review" : "executors";
    return { url: here(mode === "inert" ? `r7-main-inert-${suffix}.ts` : `r7-main-${suffix}.ts`), shortCircuit: true };
  }
  const entry = ENTRIES[specifier];
  if (entry !== undefined) return { url: here(entry), shortCircuit: true };
  return nextResolve(specifier, context);
}
