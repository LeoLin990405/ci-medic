// Blocks candidate network access inside the red-green permission process.
import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";

const BLOCKED = new Set(["net", "tls", "dns", "http", "https", "dgram"]);
const root = process.env.CIMEDIC_RG_ROOT ?? "";
const modules = process.env.CIMEDIC_RG_MODULES ?? "";
const denied = new URL("./red-green-denied.mjs", import.meta.url).href;

function parentPath(parentURL) {
  if (!parentURL || !parentURL.startsWith("file:")) return "";
  try {
    return fileURLToPath(parentURL);
  } catch {
    return "";
  }
}

function fromCandidate(parentURL) {
  const path = parentPath(parentURL);
  if (!root || path === "") return false;
  const inside = path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
  return inside && !path.includes(`${sep}node_modules${sep}`);
}

registerHooks({
  resolve(specifier, context, next) {
    const name = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
    if (BLOCKED.has(name) && fromCandidate(context.parentURL)) {
      return { url: denied, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const denyFetch = () => Promise.reject(new Error("isolation: fetch disabled"));
globalThis.fetch = denyFetch;

const allowAddon = modules;
const dlopen = process.dlopen.bind(process);
process.dlopen = (module, filename, flags) => {
  let real = filename;
  try {
    real = realpathSync(filename);
  } catch {
    throw new Error("isolation: addon denied");
  }
  const prefix = allowAddon.endsWith(sep) ? allowAddon : `${allowAddon}${sep}`;
  if (!allowAddon || !(real === allowAddon || real.startsWith(prefix))) {
    throw new Error("isolation: addon denied");
  }
  return dlopen(module, filename, flags);
};
