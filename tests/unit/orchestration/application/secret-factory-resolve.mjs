// Redirect only the composition root's store import so a NotImplemented message can carry a secret.
const WRAPPER = new URL("./infra-with-leaking-factory.ts", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL ?? "";
  const fromMain = parent.endsWith("/src/main.ts");
  const store = specifier === "./infra/index.js" || specifier === "./infra/index.ts";
  if (fromMain && store) return { url: WRAPPER, shortCircuit: true };
  return nextResolve(specifier, context);
}
