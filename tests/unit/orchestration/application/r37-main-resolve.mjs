// Test loader for `src/main.ts`. Only the composition root's own imports are redirected.
// `R37_FAULT` selects a startup fault inside the doubles: `prompt`, `subscribe`, or `executor`.
const here = (name) => new URL(name, import.meta.url).href;

const ENTRIES = {
  "./infra/index.js": "r37-main-infra.ts",
  "./orchestration/index.js": "r37-main-domain.ts",
  "./reasoning/index.js": "r37-main-reasoning.ts",
  "./execution/index.js": "r37-main-executors.ts",
  "./review/index.js": "r37-main-review.ts",
};

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL ?? "";
  if (!parent.endsWith("/src/main.ts")) return nextResolve(specifier, context);
  const entry = ENTRIES[specifier];
  if (entry !== undefined) return { url: here(entry), shortCircuit: true };
  return nextResolve(specifier, context);
}
