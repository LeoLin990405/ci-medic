// Git tree hash of a directory's raw bytes. `git add` would apply clean filters
// and `.gitattributes`, so the hash is built with hash-object and mktree instead.
// `.git` is skipped at every level. The result matches `git rev-parse <S>:path`
// when the directory bytes are the committed blobs.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function git(args, env) {
  return spawnSync("git", ["--no-replace-objects", ...args], { encoding: "utf8", env });
}

function cleanEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

function concatBytes(parts) {
  let size = 0;
  for (const part of parts) size += part.length;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function utf8(text) {
  return new TextEncoder().encode(text);
}

function hashStdin(args, input, env) {
  const result = spawnSync("git", ["--no-replace-objects", ...args], { input, env });
  if (result.status !== 0 || !result.stdout || result.stdout.length === 0) return undefined;
  let tree = "";
  for (const byte of result.stdout) {
    if (byte === 10 || byte === 13) break;
    tree += String.fromCharCode(byte);
  }
  return /^[0-9a-f]{40}$/.test(tree) ? tree : undefined;
}

function hashMany(files, env) {
  if (files.length === 0) return [];
  const result = spawnSync("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "hash-object", "-w", "--stdin-paths"], {
    input: utf8(`${files.join("\n")}\n`),
    env,
  });
  if (result.status !== 0 || !result.stdout || result.stdout.length === 0) return undefined;
  const lines = [];
  let current = "";
  for (const byte of result.stdout) {
    if (byte === 10) {
      lines.push(current);
      current = "";
      continue;
    }
    if (byte === 13) continue;
    current += String.fromCharCode(byte);
  }
  if (current) lines.push(current);
  if (lines.length !== files.length || lines.some((line) => !/^[0-9a-f]{40}$/.test(line))) return undefined;
  return lines;
}

function hashEntries(entries, env) {
  const parts = [];
  for (const entry of entries) {
    parts.push(utf8(`${entry.mode} ${entry.type} ${entry.hash}\t`));
    parts.push(utf8(entry.name));
    parts.push(utf8("\n"));
  }
  return hashStdin(["-c", "core.hooksPath=/dev/null", "mktree"], concatBytes(parts), env);
}

function compareNames(left, right) {
  const a = utf8(left.dir ? `${left.name}/` : left.name);
  const b = utf8(right.dir ? `${right.name}/` : right.name);
  const width = Math.min(a.length, b.length);
  for (let i = 0; i < width; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return a.length - b.length;
}

function hashDirectory(dir, env) {
  let names;
  try {
    if (lstatSync(dir).isSymbolicLink()) return undefined;
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const entries = [];
  const pending = [];
  for (const name of names) {
    if (name === ".git") continue;
    const abs = join(dir, name);
    let info;
    try {
      info = lstatSync(abs);
    } catch {
      return undefined;
    }
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) return undefined;
    if (info.isDirectory()) {
      const child = hashDirectory(abs, env);
      if (!child) return undefined;
      if (child.empty) continue;
      entries.push({ name, mode: "040000", type: "tree", hash: child.hash, dir: true });
      continue;
    }
    pending.push({ name, abs, mode: (info.mode & 0o111) !== 0 ? "100755" : "100644" });
  }
  const hashes = hashMany(pending.map((row) => row.abs), env);
  if (!hashes) return undefined;
  for (let i = 0; i < pending.length; i += 1) {
    const row = pending[i];
    entries.push({ name: row.name, mode: row.mode, type: "blob", hash: hashes[i], dir: false });
  }
  entries.sort(compareNames);
  const hash = hashEntries(entries, env);
  if (!hash) return undefined;
  return { hash, empty: entries.length === 0 };
}

let sharedEnv;

function repoEnv() {
  if (sharedEnv) return sharedEnv;
  const gitDir = join(mkdtempSync(join(tmpdir(), "cimedic-tree-")), "git");
  const env = { ...cleanEnv(), GIT_DIR: gitDir };
  const init = git(["-c", "core.hooksPath=/dev/null", "init", "--bare", "--quiet", gitDir], cleanEnv());
  if (init.status !== 0) return undefined;
  sharedEnv = env;
  return sharedEnv;
}

/** @param {string} dir @returns {string | undefined} */
export function treeHashOf(dir) {
  const env = repoEnv();
  if (!env) return undefined;
  return hashDirectory(dir, env)?.hash;
}
