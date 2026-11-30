// C1-GATE-08 secret scan. Prints file, line, rule id and commit SHA. Never prints the secret.
// History and the full worktree are both scanned, including tests/, docs/, backticks, and
// untracked files. node_modules and .git stay excluded. Placeholder passwords, local hosts,
// and unquoted mixed-case identifiers are not credentials. A grep or enumeration failure
// is still "secret scan failed". A history hit is ignored when that commit and path are
// listed beside this module, or when that blob and path are listed. The list is not applied
// to the worktree. Each historical blob is read once. The named commit put that blob on that path.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { git, gitEnv } from "./git-util.mjs";

const LINE_CAP = 1_000_000;
const GENERIC = /(?:^|[^A-Za-z0-9])[A-Za-z0-9_.-]*(?:key|token|secret|password)[A-Za-z0-9_.-]*\s*[:=]\s*(?:(["'])([A-Za-z0-9_-]{20,})\1|([A-Za-z0-9_-]{20,}))/gi;
const PLACEHOLDERS = new Set(["password", "secret", "example", "changeme", "placeholder", "redacted", "p4ssw0rd"]);

export function checkSecrets(repo, opts = {}) {
  const deadlineMs = typeof opts.deadlineMs === "number" ? opts.deadlineMs : 0;
  if (deadlineMs > 0 && Date.now() > deadlineMs) return { ok: false, lines: ["timeout"] };
  const lines = [];
  const listed = git(repo, ["rev-list", "--all"], { timeout: deadlineLeft(deadlineMs) });
  if (listed.status !== 0) return { ok: false, lines: ["secret scan failed"] };
  const commits = (listed.stdout ?? "").split("\n").filter(Boolean);
  if (commits.length > 0 && !scanHistory(repo, commits, lines, deadlineMs)) {
    if (deadlineMs > 0 && Date.now() > deadlineMs) return { ok: false, lines: ["timeout"] };
    return { ok: false, lines: ["secret scan failed"] };
  }
  if (deadlineMs > 0 && Date.now() > deadlineMs) return { ok: false, lines: ["timeout"] };
  const worktree = scanWorktree(repo, lines, opts.includeUntracked !== false, deadlineMs);
  if (worktree === "timeout") return { ok: false, lines: ["timeout"] };
  if (!worktree) return { ok: false, lines: ["secret scan failed"] };
  return { ok: lines.length === 0, lines };
}

let syntheticCache;

/**
 * Reviewed historical fixtures for this delivery repo. Never applied to the worktree.
 * Parts stay under the worktree read cap; one file of every pair would fail that cap closed.
 */
function syntheticPairs() {
  if (syntheticCache) return syntheticCache;
  const root = join(dirname(fileURLToPath(import.meta.url)), "synthetic-history");
  let names;
  try {
    names = readdirSync(root).filter((name) => name.endsWith(".txt")).sort();
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      syntheticCache = { commits: new Set(), blobs: new Set() };
      return syntheticCache;
    }
    return null;
  }
  const commits = new Set();
  const blobs = new Set();
  try {
    for (const name of names) {
      const text = readFileSync(join(root, name), "utf8");
      for (const row of text.split("\n")) {
        const trimmed = row.trim();
        const blob = /^blob ([0-9a-f]{40}) (.+)$/.exec(trimmed);
        if (blob) {
          blobs.add(`${blob[1]} ${blob[2]}`);
          continue;
        }
        const marked = /^([0-9a-f]{40}) (.+)$/.exec(trimmed);
        if (!marked) continue;
        commits.add(`${marked[1]} ${marked[2]}`);
      }
    }
  } catch {
    return null;
  }
  syntheticCache = { commits, blobs };
  return syntheticCache;
}

let historyMemo;

function scanHistory(repo, commits, lines, deadlineMs = 0) {
  const allowed = syntheticPairs();
  if (!allowed) return false;
  const key = `${createHash("sha256").update(commits.join("\n")).digest("hex")}:${allowed.commits.size}:${allowed.blobs.size}`;
  if (historyMemo && historyMemo.key === key) {
    lines.push(...historyMemo.lines);
    return true;
  }
  const entries = historyEntries(repo, commits, deadlineMs);
  if (!entries) return false;
  const byBlob = new Map();
  for (const entry of entries) {
    if (skippedPath(entry.file)) continue;
    if (allowed.commits.has(`${entry.sha} ${entry.file}`)) continue;
    if (allowed.blobs.has(`${entry.blob} ${entry.file}`)) continue;
    let places = byBlob.get(entry.blob);
    if (!places) byBlob.set(entry.blob, places = new Map());
    places.set(`${entry.sha} ${entry.file}`, entry);
  }
  const hits = scanBlobHits(repo, [...byBlob.keys()], deadlineMs);
  if (!hits) return false;
  const seen = new Set();
  const found = [];
  for (const [blob, places] of byBlob) {
    for (const hit of hits.get(blob) ?? []) {
      for (const place of places.values()) {
        const row = `${hit.id} ${place.file}:${hit.lineNo} commit ${place.sha}`;
        if (seen.has(row)) continue;
        seen.add(row);
        found.push(row);
      }
    }
  }
  historyMemo = { key, lines: found };
  lines.push(...found);
  return true;
}

/** One row per blob that a listed commit placed on a path. Deletions are not rows. */
function deadlineLeft(deadlineMs) {
  if (!(deadlineMs > 0)) return undefined;
  return deadlineMs - Date.now();
}

function historyEntries(repo, commits, deadlineMs = 0) {
  const result = git(repo, [
    "-c", "core.quotepath=false",
    "log", "--stdin", "--no-walk", "-m", "--raw", "--no-abbrev", "--pretty=format:%H",
  ], {
    input: `${commits.join("\n")}\n`,
    maxBuffer: 64 * 1024 * 1024,
    timeout: deadlineLeft(deadlineMs),
  });
  if (result.status !== 0 || result.error) return null;
  const text = result.stdout ?? "";
  if (text.length === 0) return null;
  const entries = [];
  let sha = "";
  for (const line of text.split("\n")) {
    if (line === "") continue;
    if (/^[0-9a-f]{40}$/.test(line)) {
      sha = line;
      continue;
    }
    if (!sha || !line.startsWith(":")) return null;
    const tab = line.indexOf("\t");
    if (tab < 0) return null;
    const marked = /^:(\d+) (\d+) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z][0-9]*)$/.exec(line.slice(0, tab));
    if (!marked) return null;
    const file = line.slice(tab + 1).split("\t").pop() ?? "";
    if (!file || file.startsWith('"')) return null;
    const mode = marked[2];
    const blob = marked[4];
    if (mode === "160000" || mode === "000000" || blob === "0".repeat(40)) continue;
    entries.push({ sha, file, blob });
  }
  return entries;
}

/** Rule hits for each blob. The helper keeps the blob bytes off this result. */
function scanBlobHits(repo, blobs, deadlineMs = 0) {
  if (deadlineMs > 0 && Date.now() > deadlineMs) return null;
  if (blobs.length === 0) return new Map();
  const dir = mkdtempSync(join(tmpdir(), "c1-secret-grep-"));
  let failed = false;
  let map = new Map();
  try {
    const jobsPath = join(dir, "jobs.json");
    const statusPath = join(dir, "status.json");
    writeFileSync(jobsPath, JSON.stringify({ repo, blobs, statusPath }));
    const helper = fileURLToPath(new URL("./secret-grep.mjs", import.meta.url));
    const left = deadlineLeft(deadlineMs);
    if (deadlineMs > 0 && !(left > 0)) return null;
    const timeout = left;
    const ran = spawnSync(process.execPath, [helper, jobsPath], { encoding: "utf8", env: gitEnv(), timeout });
    if (ran.error || ran.status !== 0) return null;
    const payload = JSON.parse(readFileSync(statusPath, "utf8"));
    if (!payload || payload.ok !== true || !Array.isArray(payload.hits)) return null;
    for (const hit of payload.hits) {
      if (!hit || typeof hit.blob !== "string" || typeof hit.id !== "string" || typeof hit.lineNo !== "string") {
        return null;
      }
      if (!/^[0-9a-f]{40}$/.test(hit.blob) || !/^\d+$/.test(hit.lineNo) || !/^[a-z0-9-]+$/.test(hit.id)) {
        return null;
      }
      let list = map.get(hit.blob);
      if (!list) map.set(hit.blob, list = []);
      list.push(hit);
    }
  } catch {
    failed = true;
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      failed = true;
    }
  }
  return failed ? null : map;
}

/**
 * Every tracked worktree file and, unless explicitly disabled, untracked files.
 * Enumeration failure is not an empty clean scan.
 * @param {string} repo
 * @param {string[]} lines
 * @param {boolean} includeUntracked
 */
function scanWorktree(repo, lines, includeUntracked, deadlineMs = 0) {
  const budget = { timeout: deadlineLeft(deadlineMs) };
  const tracked = git(repo, ["ls-files", "-z"], budget);
  if (tracked.status !== 0) return false;
  const files = splitNul(tracked.stdout);
  if (includeUntracked) {
    const extra = git(repo, ["ls-files", "-z", "--others", "--exclude-standard"], budget);
    if (extra.status !== 0) return false;
    files.push(...splitNul(extra.stdout));
    const ignored = git(repo, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"], budget);
    if (ignored.status !== 0) return false;
    files.push(...splitNul(ignored.stdout));
  }
  const seen = new Set();
  for (const rel of files) {
    if (deadlineMs > 0 && Date.now() > deadlineMs) return "timeout";
    if (!rel || seen.has(rel) || skippedPath(rel)) continue;
    seen.add(rel);
    const text = readWorktreeFile(join(repo, rel));
    if (text === null) return false;
    if (text.includes("\0")) continue;
    const rows = text.split("\n");
    for (let i = 0; i < rows.length; i += 1) {
      for (const id of ruleIds(rows[i] ?? "")) lines.push(`${id} ${rel}:${i + 1}`);
    }
  }
  return true;
}

function splitNul(text) {
  const parts = (text ?? "").split("\0");
  if (parts.at(-1) === "") parts.pop();
  return parts.filter(Boolean);
}

function skippedPath(file) {
  const parts = file.replaceAll("\\", "/").replace(/^\.\//, "").split("/");
  return parts.some((part) => part === "node_modules" || part === ".git");
}

/** Regular-file text, or null for a symlink, a directory, or an unreadable path. Never follows a link. */
function readWorktreeFile(path) {
  let fd;
  try {
    const listed = lstatSync(path);
    if (listed.isSymbolicLink() || !listed.isFile()) return null;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > LINE_CAP || st.dev !== listed.dev || st.ino !== listed.ino) return null;
    return readFileSync(fd, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return "";
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

export function ruleIds(line) {
  const ids = [];
  if (/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/.test(line)) ids.push("private-key");
  if (/sk-ant-[A-Za-z0-9_-]{20,}/.test(line) || /sk-[A-Za-z0-9]{20,}/.test(line)) ids.push("api-secret-key");
  if (/gh[pousr]_[A-Za-z0-9]{36,}/.test(line) || /github_pat_[A-Za-z0-9_]{22,}/.test(line)) ids.push("github-pat-token");
  if (/xox[baprs]-[A-Za-z0-9-]{10,}/.test(line)) ids.push("slack-access-token");
  if (/(?:AKIA|ASIA)[A-Z0-9]{16}/.test(line)) ids.push("aws-access-key");
  if (/AIza[0-9A-Za-z_-]{35}/.test(line)) ids.push("gcp-api-key");
  if (/Bearer\s+[A-Za-z0-9._~+/=-]{20,}/.test(line)) ids.push("bearer-auth-token");
  if (urlHit(line)) ids.push("url-credential-secret");
  if (genericHit(line)) ids.push("generic-api-key");
  return ids;
}

function urlHit(line) {
  const re = /:\/\/([^/\s:@]+):([^/\s@]{12,})@([^/\s@]+)/g;
  for (const match of line.matchAll(re)) {
    const user = match[1] ?? "";
    const pass = match[2] ?? "";
    const host = match[3] ?? "";
    if (/[[\]{}$\\]/.test(`${user}${pass}${host}`)) continue;
    if (localHost(host) || PLACEHOLDERS.has(pass.toLowerCase())) continue;
    return true;
  }
  return false;
}

function localHost(host) {
  let bare = host.toLowerCase();
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(bare);
  if (bracket) bare = bracket[1] ?? bare;
  else bare = bare.replace(/:\d+$/, "");
  if (bare === "localhost" || bare === "127.0.0.1" || bare === "0.0.0.0" || bare === "::1" || bare === "host") return true;
  if (/(?:^|\.)example\.(?:com|org|net)$/.test(bare)) return true;
  if (/(?:^|\.)(?:invalid|test)$/.test(bare)) return true;
  return false;
}

function genericHit(line) {
  GENERIC.lastIndex = 0;
  let match = GENERIC.exec(line);
  while (match) {
    const quoted = match[2];
    const bare = match[3];
    if (quoted) return true;
    if (bare && !unquotedIdentifier(bare)) return true;
    match = GENERIC.exec(line);
  }
  return false;
}

/** Unquoted `token: MixedCaseName` is an identifier. A lowercase assignment is not. */
function unquotedIdentifier(value) {
  return /^[A-Za-z][A-Za-z0-9]*$/.test(value)
    && /[A-Z]/.test(value)
    && /[a-z]/.test(value)
    && !/\d/.test(value);
}


