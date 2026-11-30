const DOMAIN = new URL("./r5-main-domain.ts", import.meta.url).href;
const INFRA = new URL("./r5-infra-shim.ts", import.meta.url).href;
const REASONING = new URL("./r5-reasoning-shim.ts", import.meta.url).href;
const EXECUTION = new URL("./r5-executors.ts", import.meta.url).href;
const REVIEW = new URL("./r5-review.ts", import.meta.url).href;

// The composition root (src/main.ts) is the only module that imports the upstream public entries;
// its specifiers are relative to src/, e.g. `./infra/index.js`.
export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL ?? "";
  const fromMain = parent.endsWith("/src/main.ts");
  const domain = specifier === "./orchestration/index.js" || specifier === "./orchestration/index.ts";
  const infra = specifier === "./infra/index.js" || specifier === "./infra/index.ts";
  const reasoning = specifier === "./reasoning/index.js" || specifier === "./reasoning/index.ts";
  if (fromMain && specifier === "./execution/index.js") return { url: EXECUTION, shortCircuit: true };
  if (fromMain && specifier === "./review/index.js") return { url: REVIEW, shortCircuit: true };
  if (fromMain && domain) return { url: DOMAIN, shortCircuit: true };
  if (fromMain && infra) return { url: INFRA, shortCircuit: true };
  if (fromMain && reasoning) return { url: REASONING, shortCircuit: true };
  return nextResolve(specifier, context);
}
