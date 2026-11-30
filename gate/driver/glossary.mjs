// C1-GLOS-01. Event names, stop_reason, check_id, guard_detector, and context dirs.
// Every path component under the repo must be a real directory. A symlinked
// ancestor is not opened. Regular files are read through an O_NOFOLLOW fd.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";

const SPEC_BYTES = 2 * 1024 * 1024;
const OPEN_FILE = constants.O_RDONLY | constants.O_NOFOLLOW;
const OPEN_DIR = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0);

function repoRoot(repo) {
  try {
    const listed = lstatSync(repo);
    if (listed.isSymbolicLink() || !listed.isDirectory()) return null;
    const root = realpathSync(repo);
    const again = lstatSync(root);
    if (again.isSymbolicLink() || !again.isDirectory()) return null;
    return root;
  } catch {
    return null;
  }
}

function inside(root, real) {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return real === root || real.startsWith(prefix);
}

/** Walk `rel` from the real repo root. Null when any component is a symlink or escapes. */
function locate(root, rel, kind) {
  const parts = rel.split("/").filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  let current = root;
  let st = null;
  let path = root;
  for (let i = 0; i < parts.length; i += 1) {
    const name = parts[i];
    if (name === "." || name === "..") return null;
    path = join(current, name);
    try { st = lstatSync(path); } catch { return null; }
    if (st.isSymbolicLink()) return null;
    const last = i === parts.length - 1;
    if (!last || kind === "dir") {
      if (!st.isDirectory()) return null;
    } else if (!st.isFile()) return null;
    let real;
    try { real = realpathSync(path); } catch { return null; }
    if (!inside(root, real)) return null;
    current = path;
  }
  return st ? { path, st } : null;
}

function readRegular(root, rel, max = SPEC_BYTES) {
  const located = locate(root, rel, "file");
  if (!located || located.st.size > max) return null;
  let fd;
  try {
    fd = openSync(located.path, OPEN_FILE);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max || st.dev !== located.st.dev || st.ino !== located.st.ino) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function isRealFile(root, rel) {
  const located = locate(root, rel, "file");
  if (!located) return false;
  let fd;
  try {
    fd = openSync(located.path, OPEN_FILE);
    const st = fstatSync(fd);
    return st.isFile() && st.dev === located.st.dev && st.ino === located.st.ino;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function readDirNames(root, rel) {
  const located = locate(root, rel, "dir");
  if (!located) return null;
  let fd;
  try {
    fd = openSync(located.path, OPEN_DIR);
    const st = fstatSync(fd);
    if (!st.isDirectory() || st.dev !== located.st.dev || st.ino !== located.st.ino) return null;
    return readdirSync(located.path);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

export function checkGlossary(repo) {
  const lines = [];
  const root = repoRoot(repo);
  if (!root) return { ok: false, lines: ["GLOSSARY missing"] };
  const glossary = readRegular(root, "docs/GLOSSARY.md");
  if (glossary === null) return { ok: false, lines: ["GLOSSARY missing"] };
  const enumsText = readRegular(root, "contracts/enums.schema.json");
  if (enumsText === null) return { ok: false, lines: ["enums schema unreadable"] };
  const enums = JSON.parse(enumsText);
  const defs = enums.$defs ?? {};

  // envelope.v1.schema.json is the wrapper (C1-CON-03), not one of the 25 event types.
  const eventNames = readDirNames(root, "contracts/events");
  if (!eventNames) return { ok: false, lines: ["contracts/events unreadable"] };
  const events = eventNames
    .filter((name) => name.endsWith(".v1.schema.json") && name !== "envelope.v1.schema.json")
    .map((name) => name.slice(0, -".v1.schema.json".length));
  for (const event of events) {
    if (!glossary.includes(event)) lines.push(`${event} missing from GLOSSARY`);
  }
  for (const listed of backtickOrDotted(section(glossary, /^## 2\./))) {
    if (!eventLike(listed)) continue;
    if (!events.includes(listed)) lines.push(`${listed} not in contracts`);
  }

  for (const key of ["stop_reason", "check_id", "guard_detector"]) {
    const values = defs[key]?.enum ?? [];
    for (const value of values) {
      if (!glossary.includes(value)) lines.push(`${value} missing from GLOSSARY`);
    }
  }
  const stopListed = tableIds(section(glossary, /^## 3\./));
  const stops = new Set(defs.stop_reason?.enum ?? []);
  for (const value of stopListed) {
    if (!stops.has(value)) lines.push(`${value} not in contracts`);
  }
  const checks = new Set(defs.check_id?.enum ?? []);
  for (const value of tableIds(section(glossary, /^## 4\. /))) {
    if (!checks.has(value)) lines.push(`${value} not in contracts`);
  }
  // Section 4b also names stop reasons (`runaway_detected`, `internal_error`).
  // Those are contracts, just not detectors. A token that is none of the three is drift.
  const detectorContext = new Set([
    ...(defs.guard_detector?.enum ?? []),
    ...(defs.stop_reason?.enum ?? []),
    ...(defs.check_id?.enum ?? []),
  ]);
  for (const value of backtickIds(section(glossary, /^## 4b\./))) {
    if (!detectorContext.has(value)) lines.push(`${value} not in contracts`);
  }

  const srcNames = readDirNames(root, "src");
  if (srcNames) {
    for (const name of srcNames) {
      if (name === "." || name === ".." || name.includes("/")) continue;
      if (!readDirNames(root, `src/${name}`)) continue;
      if (!isRealFile(root, `src/${name}/index.ts`)) continue;
      if (!glossary.includes(name)) lines.push(`${name} missing from GLOSSARY`);
    }
  }
  return { ok: lines.length === 0, lines };
}

function section(text, start) {
  const out = [];
  let on = false;
  for (const line of text.split("\n")) {
    if (start.test(line)) {
      on = true;
      continue;
    }
    if (on && /^## /.test(line)) break;
    if (on) out.push(line);
  }
  return out.join("\n");
}

function tableIds(text) {
  const ids = [];
  for (const line of text.split("\n")) {
    const match = /^\|\s*`([^`]+)`\s*\|/.exec(line);
    if (match) ids.push(match[1]);
  }
  return ids;
}

function backtickIds(text) {
  return [...text.matchAll(/`([a-z][a-z0-9_]*)`/g)].map((match) => match[1]);
}

function eventLike(name) {
  if (name.endsWith(".md")) return false;
  return /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(name);
}

function backtickOrDotted(text) {
  const found = new Set(backtickIds(text).filter((value) => value.includes(".")));
  for (const match of text.matchAll(/\b([a-z][a-z0-9]*(?:\.[a-z][a-z0-9_]*)+)\b/g)) found.add(match[1]);
  return [...found];
}
