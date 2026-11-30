// Files an external command can read. The runner binds these before any key
// is placed in the child environment. A missing script is not an empty bind.
// Package `imports`/`exports` mappings are bound to their resolved targets, so
// a direct Node entrypoint cannot load an unbound module through them.
import { builtinModules } from "node:module";

const FILE_TOKEN = /^(?:\.\/)?[\w./-]+\.(?:mjs|cjs|js|sh|ts)$/;
const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
]);

function normalizeRelative(from, spec) {
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const parts = [];
  for (const part of `${dir}/${spec}`.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return "";
      parts.pop();
      continue;
    }
    if (part.includes("\0")) return "";
    parts.push(part);
  }
  return parts.join("/");
}

/**
 * Conditions Node v26 applies for an ESM import vs a CJS require call site.
 * `module` is not a Node condition; an unrecognized key must never win just
 * because the package declares it first. `module-sync` is the Node >=22.10
 * require-only condition.
 */
const IMPORT_CONDITIONS = ["node-addons", "node", "import", "default"];
const REQUIRE_CONDITIONS = ["node-addons", "node", "require", "module-sync", "default"];

function moduleSpecifiers(text) {
  const found = [];
  const pattern = /(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match = pattern.exec(text);
  while (match) {
    if (match[1]) found.push({ spec: match[1], conditions: IMPORT_CONDITIONS });
    else if (match[2]) found.push({ spec: match[2], conditions: REQUIRE_CONDITIONS });
    match = pattern.exec(text);
  }
  return found;
}

function closedText(text) {
  return !/['"`$]/.test(text);
}

const MODULE_SUFFIXES = [".js", ".mjs", ".cjs", ".json", ".node", "/index.js", "/index.mjs", "/index.cjs", "/index.json"];

function scriptTokens(body) {
  if (typeof body !== "string" || !closedText(body)) return null;
  const files = [];
  for (const token of body.split(/\s+/)) {
    if (FILE_TOKEN.test(token)) files.push(token.replace(/^\.\//, ""));
  }
  return files;
}

function resolveRelative(spec, from, readText) {
  const exact = spec.startsWith(".") ? normalizeRelative(from, spec) : spec;
  if (!exact) return "";
  // Node checks the exact path before appending suffixes. A regular file named
  // `helper` wins over `helper.js`.
  if (readText(exact) !== null) return exact;
  if (/\.(?:mjs|cjs|js|json|node|ts|sh)$/.test(exact)) return "";
  for (const suffix of MODULE_SUFFIXES) {
    const candidate = `${exact}${suffix}`;
    if (readText(candidate) !== null) return candidate;
  }
  return "";
}

const NODE_EVAL_FLAGS = new Set([
  "-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--loader", "--experimental-loader",
  "--input-type", "--experimental-default-type", "--experimental-network-imports", "--experimental-policy",
  "--conditions", "-c", "--check",
]);

function nodeFlag(arg) {
  const name = arg.startsWith("--") ? arg.slice(0, arg.indexOf("=") >= 0 ? arg.indexOf("=") : undefined) : arg;
  return NODE_EVAL_FLAGS.has(name);
}

function entryFiles(argv, readText) {
  const args = argv.map(String);
  // An environment assignment such as NODE_OPTIONS can load arbitrary code
  // before the entry file, and cannot be statically bounded here.
  if (args.some((arg) => /^(?:NODE_OPTIONS|NODE_PATH)=/.test(arg))) return null;
  const npmAt = args.findIndex((arg, index) => (arg === "npm" || arg.endsWith("/npm")) && args[index + 1] === "run");
  if (npmAt >= 0) {
    const scriptName = args[npmAt + 2] ?? "";
    const pkg = readText("package.json");
    if (pkg === null || !scriptName || scriptName.startsWith("-")) return null;
    // `npm run <script> -- <args>` and extra positional arguments can change
    // the executed file; only the declared lifecycle is statically bound.
    if (args.slice(npmAt + 3).some((arg) => arg !== "--")) return null;
    let scripts;
    try { scripts = JSON.parse(pkg).scripts ?? {}; } catch { return null; }
    const files = ["package.json"];
    for (const name of [scriptName, `pre${scriptName}`, `post${scriptName}`]) {
      if (name !== scriptName && !Object.hasOwn(scripts, name)) continue;
      const tokens = scriptTokens(scripts[name]);
      if (tokens === null) return null;
      files.push(...tokens);
    }
    return files;
  }
  const nodeAt = args.findIndex((arg) => arg === "node" || arg.endsWith("/node"));
  if (nodeAt >= 0) {
    for (let index = nodeAt + 1; index < args.length; index += 1) {
      const arg = args[index] ?? "";
      if (nodeFlag(arg)) return null;
      if (arg.startsWith("-")) continue;
      if (!closedText(arg)) return null;
      return [arg.replace(/^\.\//, "")];
    }
    return null;
  }
  return null;
}

function parsePackage(text) {
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function wildcardLookup(map, key) {
  for (const candidate of Object.keys(map)) {
    if (!candidate.includes("*")) continue;
    const [prefix = "", suffix = ""] = candidate.split("*");
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    const middle = key.slice(prefix.length, suffix.length === 0 ? undefined : -suffix.length);
    return { value: map[candidate], star: middle };
  }
  return null;
}

/**
 * Resolve a conditional or plain target into one relative/bare specifier.
 * Conditions are matched in object declaration order against the active set
 * for the call site (ESM `import` vs CJS `require`), matching Node.
 */
function targetSpec(target, star = "", conditions = IMPORT_CONDITIONS) {
  if (typeof target === "string") return target.replaceAll("*", star);
  if (Array.isArray(target)) {
    for (const item of target) {
      const found = targetSpec(item, star, conditions);
      if (found) return found;
    }
    return null;
  }
  if (target && typeof target === "object") {
    const active = new Set(conditions);
    for (const [key, value] of Object.entries(target)) {
      if (!active.has(key)) continue;
      const found = targetSpec(value, star, conditions);
      if (found) return found;
    }
  }
  return null;
}

/** The package-relative file a subpath export names, or null. */
function exportTarget(pkg, subpath, conditions = IMPORT_CONDITIONS) {
  const exp = pkg.exports;
  if (exp === undefined) {
    // Node's legacy resolver treats `main` as package-relative even without a
    // leading "./", and falls back to index.js (never the non-Node `module`).
    const main = typeof pkg.main === "string" ? pkg.main : "index.js";
    if (subpath !== ".") return null;
    return main.startsWith(".") ? main : `./${main}`;
  }
  if (typeof exp === "string" || Array.isArray(exp)) return subpath === "." ? targetSpec(exp, "", conditions) : null;
  if (!exp || typeof exp !== "object") return null;
  const keys = Object.keys(exp);
  const subpathMap = keys.some((key) => key.startsWith("."));
  if (!subpathMap) return subpath === "." ? targetSpec(exp, "", conditions) : null;
  if (Object.hasOwn(exp, subpath)) return targetSpec(exp[subpath], "", conditions);
  const wildcard = wildcardLookup(exp, subpath);
  return wildcard ? targetSpec(wildcard.value, wildcard.star, conditions) : null;
}

/** The target an `imports` mapping names, or null. */
function importsTarget(pkg, spec, conditions = IMPORT_CONDITIONS) {
  const map = pkg.imports;
  if (!map || typeof map !== "object") return null;
  if (Object.hasOwn(map, spec)) return targetSpec(map[spec], "", conditions);
  const wildcard = wildcardLookup(map, spec);
  return wildcard ? targetSpec(wildcard.value, wildcard.star, conditions) : null;
}

/**
 * Paths a command argv can reach, including `.npmrc`, relative imports,
 * `package.json`, and the resolved targets of `imports`/`exports` and bare
 * package imports. `readText` returns the file text or null when that revision
 * has no such file. A missing `.npmrc` is an empty bind, not an unresolved
 * command. Anything not statically resolvable is `unresolved: true`.
 * @param {string[]} argv
 * @param {(path: string) => string | null} readText
 */
export function commandBoundPaths(argv, readText) {
  const paths = new Set([".npmrc"]);
  let unresolved = false;
  const rootPackage = parsePackage(readText("package.json"));
  if (rootPackage) paths.add("package.json");
  const roots = entryFiles(argv, readText);
  if (roots === null) return { paths, unresolved: true, unparsed: true };

  const packageCache = new Map();
  const packageOf = (rel) => {
    if (packageCache.has(rel)) return packageCache.get(rel);
    const parsed = parsePackage(readText(rel));
    packageCache.set(rel, parsed);
    return parsed;
  };
  const scopeOf = (rel) => {
    let dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    for (;;) {
      const candidate = dir.length > 0 ? `${dir}/package.json` : "package.json";
      const pkg = packageOf(candidate);
      if (pkg) {
        // Every package.json that shaped resolution belongs in the bound set.
        paths.add(candidate);
        return { dir, pkg };
      }
      if (dir.length === 0) return { dir: "", pkg: rootPackage };
      const at = dir.lastIndexOf("/");
      dir = at >= 0 ? dir.slice(0, at) : "";
    }
  };
  const staticTargets = (map, conditions = IMPORT_CONDITIONS) => {
    const out = [];
    if (!map || typeof map !== "object" || Array.isArray(map)) return out;
    for (const [key, value] of Object.entries(map)) {
      if (key.includes("*")) continue;
      const target = targetSpec(value, "", conditions);
      if (target) out.push(target);
    }
    return out;
  };
  const pushBare = (queue, spec, depth, conditions = IMPORT_CONDITIONS) => {
    if (BUILTINS.has(spec)) return true;
    const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (spec.split("/")[0] ?? "");
    const subpath = spec.slice(name.length) || ".";
    const pkgRel = `node_modules/${name}/package.json`;
    const pkg = packageOf(pkgRel);
    if (!pkg) return false;
    paths.add(pkgRel);
    const target = exportTarget(pkg, subpath, conditions);
    if (!target) return false;
    if (target.startsWith(".")) {
      const resolved = resolveRelative(target, pkgRel, readText);
      if (!resolved) return false;
      queue.push({ rel: resolved, depth });
      return true;
    }
    if (target.startsWith("#")) return false;
    return pushBare(queue, target, depth, conditions);
  };
  const addTarget = (queue, fromDir, spec, depth, conditions = IMPORT_CONDITIONS) => {
    if (spec.startsWith(".")) {
      const base = fromDir.length > 0 ? `${fromDir}/package.json` : "package.json";
      const resolved = resolveRelative(spec, base, readText);
      if (!resolved) return false;
      queue.push({ rel: resolved, depth });
      return true;
    }
    if (spec.startsWith("#")) return false;
    return pushBare(queue, spec, depth, conditions);
  };

  const queue = roots.map((rel) => ({ rel, depth: 0 }));
  for (const target of [
    ...staticTargets(rootPackage?.imports, IMPORT_CONDITIONS),
    ...staticTargets(rootPackage?.imports, REQUIRE_CONDITIONS),
    ...staticTargets(rootPackage?.exports, IMPORT_CONDITIONS),
    ...staticTargets(rootPackage?.exports, REQUIRE_CONDITIONS),
  ]) {
    if (!addTarget(queue, "", target, 0)) unresolved = true;
  }
  const seen = new Set();
  while (queue.length > 0) {
    const item = queue.shift();
    if (!item || seen.has(item.rel)) continue;
    seen.add(item.rel);
    paths.add(item.rel);
    const text = readText(item.rel);
    if (text === null) continue;
    // A dynamic import or a computed require is not statically bounded. A
    // string-literal require is still resolved above via moduleSpecifiers.
    // createRequire/require.resolve build loaders or probe files that the
    // literal-only bind pass cannot follow, so they are unbounded too.
    if (/\bimport\s*\(/.test(text)
      || /\brequire\s*\(\s*(?!['"])/.test(text)
      || /\bcreateRequire\s*\(/.test(text)
      || /\brequire\.resolve\s*\(/.test(text)) unresolved = true;
    const nexts = moduleSpecifiers(text);
    if (item.depth >= 4) {
      if (nexts.length > 0) unresolved = true;
      continue;
    }
    const scope = scopeOf(item.rel);
    for (const next of nexts) {
      const spec = next.spec;
      const conditions = next.conditions;
      if (spec.startsWith(".")) {
        const resolved = resolveRelative(spec, item.rel, readText);
        if (!resolved) {
          unresolved = true;
          continue;
        }
        queue.push({ rel: resolved, depth: item.depth + 1 });
        continue;
      }
      if (spec.startsWith("#")) {
        const target = importsTarget(scope.pkg ?? {}, spec, conditions);
        if (!target) {
          unresolved = true;
          continue;
        }
        const added = addTarget(queue, scope.dir, target, item.depth + 1, conditions);
        if (added !== true) unresolved = true;
        continue;
      }
      if (BUILTINS.has(spec)) continue;
      if (pushBare(queue, spec, item.depth + 1, conditions) !== true) unresolved = true;
    }
  }
  return { paths, unresolved, unparsed: false };
}
