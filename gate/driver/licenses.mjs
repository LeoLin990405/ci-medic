// C1-GATE-08 licence allow-list. Node built-ins only. Missing exceptions file means [].
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ALLOWED = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "0BSD",
  "BlueOak-1.0.0",
  "CC0-1.0",
  "Unlicense",
  "Python-2.0",
  "PostgreSQL",
]);

function licenseTokens(value) {
  if (typeof value === "string") {
    return value.split(/\s+(?:OR|AND)\s+|\s*\/\s*/).map((part) => part.replace(/^\(+|\)+$/g, "").trim()).filter(Boolean);
  }
  if (Array.isArray(value)) return value.flatMap((item) => licenseTokens(item));
  return [];
}

function allowedLicenses(root) {
  const allowed = new Set(ALLOWED);
  if (typeof root === "string") {
    for (const name of exceptionNames(join(root, "gate/license-exceptions.json"))) allowed.add(name);
  }
  return allowed;
}

/**
 * Package ids `name@version` recorded in a lockfile, excluding the root package.
 * Optional packages whose `os` or `cpu` list excludes the current platform are omitted.
 * @param {string} root
 * @param {{ platform?: string, arch?: string }} [platform]
 */
function lockPackageIds(root, platform) {
  const path = join(root, "package-lock.json");
  if (!existsSync(path)) return null;
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  const packages = doc?.packages;
  if (!packages || typeof packages !== "object" || Array.isArray(packages)) return null;
  const ids = [];
  for (const [key, meta] of Object.entries(packages)) {
    if (!key.includes("node_modules/")) continue;
    const version = meta && typeof meta === "object" ? meta.version : undefined;
    if (typeof version !== "string" || version === "") return null;
    if (!appliesOnPlatform(meta, platform)) continue;
    const parts = key.split("node_modules/").filter(Boolean);
    const name = parts[parts.length - 1];
    if (!name) return null;
    ids.push(`${name}@${version}`);
  }
  return ids;
}

/** Optional lock entries filtered by os/cpu are not required on a platform they exclude. */
function appliesOnPlatform(meta, platform) {
  if (!meta || typeof meta !== "object" || meta.optional !== true) return true;
  const osName = platform?.platform ?? process.platform;
  const arch = platform?.arch ?? process.arch;
  if (Array.isArray(meta.os) && meta.os.length > 0 && !meta.os.includes(osName)) return false;
  if (Array.isArray(meta.cpu) && meta.cpu.length > 0 && !meta.cpu.includes(arch)) return false;
  return true;
}

/** Every installed package.json under node_modules, including nested installs. */
function installedPackageIds(root) {
  const dir = join(root, "node_modules");
  if (!existsSync(dir)) return [];
  const ids = [];
  const walk = (current) => {
    let names;
    try { names = readdirSync(current); } catch { return; }
    for (const name of names) {
      if (name === ".bin" || name.startsWith(".")) continue;
      const abs = join(current, name);
      let info;
      try { info = statSync(abs); } catch { continue; }
      if (!info.isDirectory()) continue;
      if (name.startsWith("@")) {
        walk(abs);
        continue;
      }
      const metaPath = join(abs, "package.json");
      if (existsSync(metaPath)) {
        try {
          const meta = JSON.parse(readFileSync(metaPath, "utf8"));
          const pkgName = typeof meta.name === "string" && meta.name ? meta.name : name;
          const version = typeof meta.version === "string" ? meta.version : "";
          if (version) ids.push(`${pkgName}@${version}`);
          else ids.push(pkgName);
        } catch {
          ids.push(`${name}@unreadable`);
        }
      }
      const nested = join(abs, "node_modules");
      if (existsSync(nested)) walk(nested);
    }
  };
  walk(dir);
  return ids;
}

function declaredDependencies(dir) {
  const path = join(dir, "package.json");
  if (!existsSync(path)) return [];
  try {
    const doc = JSON.parse(readFileSync(path, "utf8"));
    const names = [
      ...Object.keys(doc.dependencies ?? {}),
      ...Object.keys(doc.devDependencies ?? {}),
      ...Object.keys(doc.optionalDependencies ?? {}),
    ];
    return [...new Set(names)];
  } catch {
    return null;
  }
}

/**
 * SPDX ids from a license-checker JSON document.
 * An empty object, a missing document, or a document that skips a lockfile package fails closed.
 * `root`, when set, also applies `gate/license-exceptions.json`.
 */
/**
 * @param {string} text
 * @param {string} [root]
 * @param {{ platform?: string, arch?: string }} [platform]
 */
export function licenseReportProblems(text, root, platform) {
  if (typeof text !== "string" || text.trim() === "") return ["licence report empty"];
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return ["licence report unreadable"];
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return ["licence report unreadable"];
  if (Object.keys(doc).length === 0) return ["licence report empty"];
  const allowed = allowedLicenses(root);
  const lines = [];
  for (const [name, meta] of Object.entries(doc)) {
    const licenses = licenseTokens(meta && typeof meta === "object" ? (meta.licenses ?? meta.license) : "");
    if (licenses.length === 0 || licenses.some((id) => !allowed.has(id))) {
      lines.push(`${name} ${licenses.join(" OR ") || "UNLICENSED"}`);
    }
  }
  if (typeof root === "string") {
    const ids = lockPackageIds(root, platform);
    if (!ids) lines.push("licence report incomplete");
    else {
      const required = new Set(ids);
      for (const id of installedPackageIds(root)) required.add(id);
      for (const id of required) {
        if (!Object.prototype.hasOwnProperty.call(doc, id)) lines.push(`licence report incomplete: ${id}`);
      }
    }
  }
  return lines;
}

export function checkLicenses(dir) {
  const allowed = allowedLicenses(dir);
  const lines = [];
  const declared = declaredDependencies(dir);
  if (declared === null) return { ok: false, lines: ["licence report unreadable"] };
  const root = join(dir, "node_modules");
  if (!existsSync(root)) {
    if (declared.length === 0) return { ok: true, lines };
    return { ok: false, lines: declared.map((name) => `licence report incomplete: ${name}`) };
  }
  for (const name of declared) {
    const parts = name.split("/");
    if (!existsSync(join(root, ...parts, "package.json"))) lines.push(`licence report incomplete: ${name}`);
  }
  for (const pkgDir of topLevelPackages(root)) {
    const metaPath = join(pkgDir, "package.json");
    if (!existsSync(metaPath)) continue;
    let meta;
    try {
      meta = JSON.parse(readFileSync(metaPath, "utf8"));
    } catch {
      lines.push(`${pkgDir.slice(root.length + 1)} UNLICENSED`);
      continue;
    }
    const name = String(meta.name ?? pkgDir.slice(root.length + 1));
    const license = licenseOf(meta);
    if (!license || !allowed.has(license)) lines.push(`${name} ${license || "UNLICENSED"}`);
  }
  return { ok: lines.length === 0, lines };
}

function exceptionNames(path) {
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(data)) return [];
    return data.map((entry) => (typeof entry === "string" ? entry : String(entry?.name ?? ""))).filter(Boolean);
  } catch {
    return [];
  }
}

function topLevelPackages(root) {
  const out = [];
  for (const name of readdirSync(root)) {
    if (name === ".bin" || name.startsWith(".")) continue;
    const abs = join(root, name);
    if (!statSync(abs).isDirectory()) continue;
    if (name.startsWith("@")) {
      for (const sub of readdirSync(abs)) {
        const nested = join(abs, sub);
        if (statSync(nested).isDirectory()) out.push(nested);
      }
      continue;
    }
    out.push(abs);
  }
  return out;
}

function licenseOf(meta) {
  const license = meta.license;
  if (typeof license === "string") return license.trim();
  if (license && typeof license === "object" && typeof license.type === "string") return license.type.trim();
  return "";
}
