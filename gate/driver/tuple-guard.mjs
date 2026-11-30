// Redirects a test file's `vitest` import to the runner-owned wrapper.
// The wrapper lives outside this directory so the bootstrap driver does not
// import the vitest package. Vitest's own modules are left on the real package.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

function wrapHref() {
  const fromEnv = process.env.GATE_TUPLE_WRAP;
  if (typeof fromEnv === "string" && fromEnv.startsWith("/")) return pathToFileURL(fromEnv).href;
  return new URL("../tools/tuple-vitest-wrap.mjs", import.meta.url).href;
}

const wrapUrl = wrapHref();

if (!globalThis.__c1TupleGuard) {
  globalThis.__c1TupleGuard = true;
  registerHooks({
    resolve(specifier, context, next) {
      const parent = context.parentURL ?? "";
      if (specifier === "vitest"
        && !parent.includes("tuple-vitest-wrap.mjs")
        && !parent.includes("/node_modules/vitest/")) {
        return { url: wrapUrl, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
}
