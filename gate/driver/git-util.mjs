// Git helpers for the gate driver. Node built-ins only.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const GIT_LOCKDOWN = [
  // A candidate `refs/replace/*` would rewrite the content an approval, a diff,
  // or a checkout sees. Object replacement is off for every trusted call.
  "--no-replace-objects",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.sshCommand=false",
  // `never` blocks http, ssh, and git. A shared checkout clone uses the file transport.
  "-c", "protocol.allow=never",
  "-c", "protocol.file.allow=always",
  "-c", "diff.external=",
  "-c", "extensions.worktreeConfig=false",
];

const FILTER_COMMANDS = new Set([
  "status", "checkout", "add", "diff", "commit", "restore", "switch", "reset", "merge", "rebase", "stash", "grep",
]);

const VIEW_COMMANDS = new Set(["status", "add", "diff", "grep"]);

const SAFE_DRIVER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function gitEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    HOME: "/nonexistent",
    XDG_CONFIG_HOME: "/nonexistent",
    ...extra,
  };
}

function containerSafeDirectory() {
  return process.env.GATE_SAFE_DIRECTORY === "/work" ? ["-c", "safe.directory=/work"] : [];
}

function gitCommandName(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") return args[i + 1] ?? "";
    if (arg === "-c" || arg === "-C" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace") {
      i += 1;
      continue;
    }
    if (typeof arg === "string" && arg.startsWith("-")) continue;
    return arg ?? "";
  }
  return "";
}

function repoFromArgs(cwd, args) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "-C" && typeof args[i + 1] === "string") return resolve(cwd || process.cwd(), args[i + 1]);
  }
  return cwd || "";
}

function gitDirOf(repo) {
  const dot = join(repo, ".git");
  try {
    const info = lstatSync(dot);
    if (info.isDirectory()) return dot;
    if (!info.isFile()) return "";
    const text = readFileSync(dot, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (!match) return "";
    return resolve(repo, match[1].trim());
  } catch {
    return "";
  }
}

function configPathOf(repo) {
  const gitDir = gitDirOf(repo);
  if (!gitDir) return "";
  try {
    const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (common) return join(resolve(gitDir, common), "config");
  } catch { /* a normal git dir keeps config beside HEAD */ }
  return join(gitDir, "config");
}

const filterCache = new Map();
const recordCache = new Map();

function fileStamp(file) {
  try {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile() || info.size > 1024 * 1024) return "unsafe";
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return "missing";
  }
}

const FILTER_LEAVES = new Set(["clean", "smudge", "process", "required"]);
const DIFF_LEAVES = new Set(["command", "textconv", "cachetextconv", "wordregex"]);

/** Records from `git config --file`. Includes are not expanded and filters are not run. */
function listedRecords(file) {
  const stamp = fileStamp(file);
  if (stamp === "missing") return { ok: true, stamp, records: [] };
  if (stamp === "unsafe") return { ok: false, stamp, records: [] };
  // Same bytes were already enumerated. A later read must not spawn git again:
  // a config swap that keeps this stamp stays on the first enumeration.
  const cacheKey = `${file}\0${stamp}`;
  const cached = recordCache.get(cacheKey);
  if (cached) return cached;
  const budget = timeoutBudget({});
  if (budget !== undefined && !(budget > 0)) return { ok: false, stamp, records: [], timedOut: true };
  const options = { encoding: "buffer", env: gitEnv(), killSignal: "SIGKILL" };
  if (budget > 0) options.timeout = budget;
  const ran = spawnSync("git", ["config", "--file", file, "--list", "--null"], options);
  if (ran.error?.code === "ETIMEDOUT" || ran.signal === "SIGKILL") return { ok: false, stamp, records: [], timedOut: true };
  if (ran.status !== 0 || ran.error) return { ok: false, stamp, records: [] };
  const raw = Buffer.isBuffer(ran.stdout) ? ran.stdout : Buffer.from(ran.stdout ?? "");
  const records = [];
  let start = 0;
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] !== 0) continue;
    const record = raw.subarray(start, index).toString("utf8");
    const split = record.indexOf("\n");
    if (split < 0) return { ok: false, stamp, records: [] };
    const key = record.slice(0, split).trim();
    if (key) records.push({ key, value: record.slice(split + 1) });
    start = index + 1;
  }
  const result = { ok: true, stamp, records };
  if (recordCache.size > 128) recordCache.clear();
  recordCache.set(cacheKey, result);
  return result;
}

function driverOf(key, prefix, leaves) {
  if (!key.startsWith(prefix)) return "";
  const dot = key.lastIndexOf(".");
  if (dot <= prefix.length) return "";
  const leaf = key.slice(dot + 1);
  if (!leaves.has(leaf)) return "";
  return key.slice(prefix.length, dot);
}

function resolveInclude(fromFile, value) {
  const text = String(value ?? "").trim();
  if (!text || text.includes("\0") || text.startsWith("~")) return "";
  return text.startsWith("/") ? text : resolve(dirname(fromFile), text);
}

function readableFile(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function includeTarget(fromFile, record) {
  const conditional = /^includeif\..+\.path$/i.test(record.key);
  const unconditional = record.key.toLowerCase() === "include.path";
  if (!conditional && !unconditional) return { kind: "none" };
  const next = resolveInclude(fromFile, record.value);
  if (!next) return { kind: "bad" };
  let info;
  try { info = lstatSync(next); } catch { info = null; }
  if (!info) return conditional ? { kind: "skip" } : { kind: "bad" };
  if (info.isSymbolicLink() || !info.isFile() || !readableFile(next)) return { kind: "bad" };
  return { kind: "file", path: next };
}

/** Walk include files ourselves. A missing unconditional include or a cycle is refused. */
function collectConfig(roots) {
  const keys = [];
  const seen = new Set();
  const stamps = [];
  const queue = roots.filter(Boolean);
  while (queue.length > 0) {
    if (seen.size > 16) return null;
    const file = queue.shift();
    const listed = listedRecords(file);
    if (listed.timedOut) return { timedOut: true, keys: [], stamp: "" };
    if (!listed.ok) return null;
    if (listed.stamp === "missing") continue;
    let real;
    try { real = realpathSync(file); } catch { return null; }
    if (seen.has(real)) return null;
    seen.add(real);
    stamps.push(`${real}:${listed.stamp}`);
    for (const record of listed.records) {
      keys.push(record.key);
      const target = includeTarget(file, record);
      if (target.kind === "bad") return null;
      if (target.kind === "file") queue.push(target.path);
    }
  }
  return { keys, stamp: stamps.join("|") };
}

/** -c overrides from git's key listing. Host text parsing is not a config view. */
function filterLockArgs(repo) {
  if (!repo) return [];
  const configPath = configPathOf(repo);
  const gitDir = gitDirOf(repo);
  const worktreePath = gitDir ? join(gitDir, "config.worktree") : "";
  if (!configPath && !worktreePath) return [];
  const cacheKey = `${configPath}|${worktreePath}`;
  const collected = collectConfig([configPath, worktreePath]);
  if (collected?.timedOut) return { timedOut: true };
  if (!collected) return null;
  const hit = filterCache.get(cacheKey);
  if (hit && hit.stamp === collected.stamp) return hit.args;
  const filters = new Map();
  const diffs = new Set();
  for (const key of collected.keys) {
    const filterName = driverOf(key, "filter.", FILTER_LEAVES);
    if (filterName) {
      const info = filters.get(filterName) ?? { process: false };
      if (key === `filter.${filterName}.process`) info.process = true;
      filters.set(filterName, info);
    }
    const diffName = driverOf(key, "diff.", DIFF_LEAVES);
    if (diffName) diffs.add(diffName);
  }
  const args = [];
  for (const [name, info] of filters) {
    if (!SAFE_DRIVER.test(name)) return null;
    args.push("-c", `filter.${name}.clean=/bin/cat`, "-c", `filter.${name}.smudge=/bin/cat`, "-c", `filter.${name}.required=false`);
    if (info.process) args.push("-c", `filter.${name}.process=/bin/cat`);
  }
  for (const name of diffs) {
    if (!SAFE_DRIVER.test(name)) return null;
    args.push("-c", `diff.${name}.command=/bin/cat`, "-c", `diff.${name}.textconv=/bin/cat`);
  }
  filterCache.set(cacheKey, { stamp: collected.stamp, args });
  return args;
}

function commonGitDir(gitDir) {
  try {
    const text = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (text) return resolve(gitDir, text);
  } catch { /* a normal git dir keeps objects beside HEAD */ }
  return gitDir;
}

function copyIfPresent(from, to) {
  if (!existsSync(from)) return;
  cpSync(from, to, { recursive: true, dereference: false });
}

/** Object format only. Filter, include, and diff keys never enter the view. */
function syntheticConfig(repo) {
  const configPath = configPathOf(repo);
  const listed = configPath ? listedRecords(configPath) : { ok: true, records: [] };
  if (listed.timedOut) return { timedOut: true, text: "" };
  if (!listed.ok) return { text: "" };
  let version = "0";
  let objectFormat = "";
  let compat = "";
  for (const record of listed.records) {
    const key = record.key.toLowerCase();
    const value = String(record.value ?? "").trim();
    if (key === "core.repositoryformatversion" && /^[0-9]+$/.test(value)) version = value;
    if (key === "extensions.objectformat" && /^(sha1|sha256)$/.test(value)) objectFormat = value;
    if (key === "extensions.compatobjectformat" && /^(sha1|sha256)$/.test(value)) compat = value;
  }
  const lines = [
    "[core]",
    `\trepositoryformatversion = ${version}`,
    "\tfilemode = true",
    "\tbare = false",
    "[safe]",
    "\tdirectory = *",
  ];
  if (objectFormat || compat) {
    lines.push("[extensions]");
    if (objectFormat) lines.push(`\tobjectFormat = ${objectFormat}`);
    if (compat) lines.push(`\tcompatObjectFormat = ${compat}`);
  }
  return { text: `${lines.join("\n")}\n` };
}

/** A git dir whose config cannot include the candidate's filters or includeIf. */
function makeGitView(repo) {
  const gitDir = gitDirOf(repo);
  if (!gitDir) return { dir: "" };
  const config = syntheticConfig(repo);
  if (config.timedOut) return { timedOut: true, dir: "" };
  if (!config.text) return { dir: "" };
  const common = commonGitDir(gitDir);
  const dir = mkdtempSync(join(tmpdir(), "c1-gitview-"));
  writeFileSync(join(dir, "config"), config.text);
  writeFileSync(join(dir, "HEAD"), readFileSync(join(gitDir, "HEAD")));
  mkdirSync(join(dir, "objects", "info"), { recursive: true });
  writeFileSync(join(dir, "objects", "info", "alternates"), `${join(common, "objects")}\n`);
  copyIfPresent(join(common, "refs"), join(dir, "refs"));
  copyIfPresent(join(common, "packed-refs"), join(dir, "packed-refs"));
  copyIfPresent(join(gitDir, "info"), join(dir, "info"));
  copyIfPresent(join(gitDir, "index"), join(dir, "index"));
  return { dir };
}

function viewEnv(repo, dir, extra) {
  return { ...gitEnv(), ...extra, GIT_DIR: dir, GIT_WORK_TREE: repo };
}

function gitView(repo, args, opts) {
  const filters = filterLockArgs(repo);
  if (filters?.timedOut) return timeoutResult(opts);
  if (!filters) return refusedGit();
  const made = makeGitView(repo);
  if (made.timedOut) return timeoutResult(opts);
  const dir = made.dir;
  if (!dir) return refusedGit();
  const command = gitCommandName(args);
  const argv = [...GIT_LOCKDOWN, ...containerSafeDirectory(), ...(command === "diff" ? withDiffSafety(args) : args)];
  try {
    // The isolated view is prepared (and copied) before git starts. The budget
    // passed on entry is stale by then; recompute it against the same clock,
    // and still leave through the cleanup below when it is already gone.
    const remaining = timeoutBudget(opts);
    if (remaining !== undefined && !(remaining > 0)) return timeoutResult(opts);
    const options = {
      cwd: repo,
      encoding: opts.encoding === undefined ? "utf8" : opts.encoding,
      env: viewEnv(repo, dir, opts.env),
      killSignal: "SIGKILL",
    };
    if (remaining !== undefined && remaining > 0) options.timeout = Math.max(1, Math.floor(remaining));
    if (opts.stdoutFd !== undefined) options.stdio = ["ignore", opts.stdoutFd, "pipe"];
    else if (opts.maxBuffer) options.maxBuffer = opts.maxBuffer;
    if (opts.input !== undefined) options.input = opts.input;
    return spawnSync("git", argv, options);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let hostDeadlineMs = 0;

/** Monotonic milliseconds; a wall-clock change cannot extend a step. */
function nowMs() {
  return performance.now();
}

/** One absolute monotonic deadline for every host git call in this step. */
export function setHostGitDeadlineMono(ms) {
  hostDeadlineMs = typeof ms === "number" && Number.isFinite(ms) ? ms : 0;
}

/**
 * Wall-clock form kept for callers that have not moved to the monotonic clock.
 * The conversion happens once, at the boundary, so the deadline itself stays
 * monotonic and is not affected by a later clock adjustment.
 */
export function setHostGitDeadline(ms) {
  if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) hostDeadlineMs = nowMs() + (ms - Date.now());
  else hostDeadlineMs = 0;
}

function timeoutBudget(opts) {
  const limits = [];
  if (typeof opts.timeout === "number") limits.push(opts.timeout);
  if (hostDeadlineMs > 0) limits.push(hostDeadlineMs - nowMs());
  if (limits.length === 0) return undefined;
  const value = Math.min(...limits);
  // spawnSync requires an integer timeout; a monotonic clock is fractional.
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : value;
}

function timeoutResult(opts) {
  const error = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
  if (opts.encoding === "buffer") {
    return { status: null, stdout: Buffer.alloc(0), stderr: Buffer.from("timeout\n"), error, signal: "SIGKILL" };
  }
  return { status: null, stdout: "", stderr: "timeout\n", error, signal: "SIGKILL" };
}

function withDiffSafety(args) {
  const out = [...args];
  const at = out.indexOf("diff");
  if (at < 0) return out;
  const insert = [];
  if (!out.includes("--no-textconv")) insert.push("--no-textconv");
  if (!out.includes("--no-ext-diff")) insert.push("--no-ext-diff");
  out.splice(at + 1, 0, ...insert);
  return out;
}

function lockedArgv(repo, args) {
  const command = gitCommandName(args);
  const prefix = [...GIT_LOCKDOWN, ...containerSafeDirectory()];
  if (FILTER_COMMANDS.has(command)) {
    const filters = filterLockArgs(repo);
    if (filters?.timedOut) return { timedOut: true };
    if (!Array.isArray(filters)) return null;
    prefix.push(...filters);
  }
  return [...prefix, ...(command === "diff" ? withDiffSafety(args) : args)];
}

function refusedGit() {
  return { status: 1, stdout: "", stderr: "untrusted git filter\n", error: undefined };
}

export function gitArgv(args, repo = "") {
  return lockedArgv(repo, args) ?? [...GIT_LOCKDOWN, ...args];
}

/** Run git with stdout on a caller-owned fd. Resolves when the process exits. */
export function gitToFd(repo, args, fd) {
  return new Promise((resolvePromise) => {
    let stderr = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    const budget = timeoutBudget({});
    if (budget !== undefined && !(budget > 0)) {
      finish({ status: null, stderr: "timeout\n" });
      return;
    }
    if (repo && VIEW_COMMANDS.has(gitCommandName(args))) {
      const viewed = gitView(repo, args, { stdoutFd: fd }, budget);
      finish({ status: viewed.status, stderr: viewed.stderr ?? "", error: viewed.error });
      return;
    }
    const argv = lockedArgv(repo, args);
    if (argv?.timedOut) {
      finish({ status: null, stderr: "timeout\n" });
      return;
    }
    if (!argv) {
      finish({ status: 1, stderr: "untrusted git filter\n" });
      return;
    }
    const child = spawn("git", argv, {
      cwd: repo,
      env: gitEnv(),
      stdio: ["ignore", fd, "pipe"],
    });
    const timer = budget > 0 ? setTimeout(() => child.kill("SIGKILL"), budget) : null;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 2000) stderr += chunk;
    });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      finish({ status: null, error, stderr });
    });
    child.on("close", (status, signal) => {
      if (timer) clearTimeout(timer);
      if (signal === "SIGKILL" && budget > 0) finish({ status: null, stderr: `${stderr}timeout\n` });
      else finish({ status, stderr });
    });
  });
}

export function git(repo, args, opts = {}) {
  const budget = timeoutBudget(opts);
  if (budget !== undefined && !(budget > 0)) return timeoutResult(opts);
  if (repo && VIEW_COMMANDS.has(gitCommandName(args))) return gitView(repo, args, opts, budget);
  const argv = lockedArgv(repo, args);
  if (argv?.timedOut) return timeoutResult(opts);
  if (!argv) return refusedGit();
  const options = {
    cwd: repo,
    encoding: opts.encoding === undefined ? "utf8" : opts.encoding,
    env: { ...gitEnv(), ...opts.env },
    killSignal: "SIGKILL",
  };
  if (budget > 0) options.timeout = budget;
  // A caller-owned fd keeps a large `git grep` off the pipe. Stdout is not returned.
  if (opts.stdoutFd !== undefined) options.stdio = ["ignore", opts.stdoutFd, "pipe"];
  else if (opts.maxBuffer) options.maxBuffer = opts.maxBuffer;
  if (opts.input !== undefined) options.input = opts.input;
  return spawnSync("git", argv, options);
}

/** Host-side git. Same lockdown and env as `git`, with no candidate repository cwd. */
export function gitHost(args) {
  const budget = timeoutBudget({});
  if (budget !== undefined && !(budget > 0)) return timeoutResult({});
  const repo = repoFromArgs("", args);
  if (repo && VIEW_COMMANDS.has(gitCommandName(args))) return gitView(repo, args, {}, budget);
  const argv = lockedArgv(repo, args);
  if (argv?.timedOut) return timeoutResult({});
  if (!argv) return refusedGit();
  const options = { encoding: "utf8", env: gitEnv(), killSignal: "SIGKILL" };
  if (budget > 0) options.timeout = budget;
  return spawnSync("git", argv, options);
}

export function gitOk(repo, args) {
  const result = git(repo, args);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "git failed").trim();
    throw new Error(detail);
  }
  return (result.stdout ?? "").replace(/\n$/, "");
}

export function gitText(repo, commit, path, opts = {}) {
  const result = git(repo, ["show", `${commit}:${path}`], opts);
  if (result.status !== 0) return null;
  return result.stdout ?? "";
}

export function existsAt(repo, commit, path, opts = {}) {
  return git(repo, ["cat-file", "-e", `${commit}:${path}`], opts).status === 0;
}

/** First parent when S is a merge; otherwise merge-base with main. */
export function resolveBase(repo, sha) {
  const listed = gitOk(repo, ["rev-list", "--parents", "-n", "1", sha]).split(/\s+/).filter(Boolean);
  if (listed.length > 2) return listed[1] ?? sha;
  const base = git(repo, ["merge-base", sha, "main"]);
  if (base.status === 0 && base.stdout.trim()) return base.stdout.trim();
  return listed[1] ?? sha;
}

/**
 * Lock the candidate against trusted `main`.
 * When `mainRepo` is passed, `main` comes only from that repository.
 * The fork is `merge-base` in the candidate, with the runner object directory
 * as a read-only alternate. A missing ancestor fails closed. A merge receipt
 * uses `mergeReceiptBase` (S^1) instead.
 * @param {string} repo
 * @param {string} sha
 * @param {string} [mainRepo]
 * @returns {{ commitSha: string, trustedBaseSha: string, mainSha: string }}
 */
export function lockRunIdentity(repo, sha, mainRepo) {
  const commit = git(repo, ["rev-parse", "--verify", `${sha}^{commit}`]);
  const commitSha = commit.status === 0 ? (commit.stdout ?? "").trim() : "";
  if (!commitSha) throw new Error("commit unresolved");
  // The object exists, but only a 40-hex id can be locked. SHA-256 is not a base.
  if (!/^[0-9a-f]{40}$/.test(commitSha)) throw new Error("base unresolved");
  const where = typeof mainRepo === "string" && mainRepo.length > 0 ? mainRepo : repo;
  const main = git(where, ["rev-parse", "--verify", "main^{commit}"]);
  const mainSha = main.status === 0 ? (main.stdout ?? "").trim() : "";
  if (!/^[0-9a-f]{40}$/.test(mainSha)) throw new Error("base unresolved");
  const forkOpts = where === repo ? {} : {
    env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: join(where, ".git", "objects") },
  };
  const fork = git(repo, ["merge-base", commitSha, mainSha], forkOpts);
  const forkSha = fork.status === 0 ? (fork.stdout ?? "").trim() : "";
  if (fork.status !== 0 || !/^[0-9a-f]{40}$/.test(forkSha)) {
    throw new Error("base unresolved");
  }
  return { commitSha, trustedBaseSha: forkSha, mainSha };
}

/**
 * C1-GATE-06: the one spec baseline of a run. A merge S uses its first parent.
 * Otherwise `base = merge-base(S, main)`. Nothing here reads the candidate worktree HEAD.
 */
export function mergeReceiptBase(repo, sha, trustedBaseSha) {
  const listed = gitOk(repo, ["rev-list", "--parents", "-n", "1", sha]).split(/\s+/).filter(Boolean);
  const first = listed.length > 1 ? (listed[1] ?? "") : "";
  if (listed.length > 2) {
    if (!/^[0-9a-f]{40}$/.test(first)) throw new Error("base unresolved");
    return first;
  }
  if (!/^[0-9a-f]{40}$/.test(trustedBaseSha)) throw new Error("base unresolved");
  return trustedBaseSha;
}

/**
 * An explicit 40-hex base is used as locked. Omitted base keeps `resolveBase`.
 * A present but unusable base fails closed.
 * @param {string} repo
 * @param {string} sha
 * @param {string | undefined | null} [base]
 */
export function baselineOf(repo, sha, base, opts = {}) {
  if (base !== undefined && base !== null) {
    const trusted = typeof base === "string" ? base.trim() : "";
    if (!/^[0-9a-f]{40}$/.test(trusted)) throw new Error("base unresolved");
    if (git(repo, ["cat-file", "-e", `${trusted}^{commit}`], opts).status !== 0) throw new Error("base unresolved");
    return trusted;
  }
  return resolveBase(repo, sha);
}

/**
 * R = base, except during bootstrap: the oldest commit in
 * `git rev-list --topo-order --reverse <base>..<S>` that adds package.json
 * and does not touch src/. Topo order still finds B0 after a --no-ff merge.
 */
export function resolveRunBaseline(repo, sha, base) {
  if (existsAt(repo, base, "package.json")) return base;
  const range = git(repo, ["rev-list", "--topo-order", "--reverse", `${base}..${sha}`]);
  if (range.status !== 0) return base;
  for (const commit of (range.stdout ?? "").split("\n").filter(Boolean)) {
    const parent = git(repo, ["rev-parse", `${commit}^`]);
    const parentSha = parent.status === 0 ? parent.stdout.trim() : base;
    const names = git(repo, ["diff", "--name-only", parentSha, commit]);
    const files = (names.stdout ?? "").split("\n").filter(Boolean);
    const addsPackage = files.includes("package.json") && !existsAt(repo, parentSha, "package.json");
    const touchesSrc = files.some((file) => file === "src" || file.startsWith("src/"));
    if (addsPackage && !touchesSrc) return commit;
  }
  return base;
}

/**
 * Detached checkout of `sha` with its own `.git`. An empty `paths` list clones
 * the repo. A non-empty list overlays those paths onto an existing checkout
 * and leaves HEAD where it is.
 * @param {string} repo
 * @param {string} sha
 * @param {string} dest
 * @param {string[]} [paths]
 * @returns {boolean}
 */
export function checkoutDetached(repo, sha, dest, paths = []) {
  if (paths.length > 0) {
    const overlaid = git(dest, ["checkout", "--force", sha, "--", ...paths]);
    if (overlaid.status !== 0) return false;
    return spawnSync("chmod", ["-R", "a+rX", dest], { encoding: "utf8" }).status === 0;
  }
  if (existsSync(dest)) {
    let info;
    try { info = lstatSync(dest); } catch { return false; }
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    if (readdirSync(dest).length > 0) return false;
    // rmdir, not fs.rmSync: verify-receipt loads this module under a node:fs
    // wrapper that does not export rmSync. The directory is already empty.
    if (spawnSync("rmdir", [dest], { encoding: "utf8" }).status !== 0) return false;
  }
  if (!existsSync(dirname(dest))) return false;
  const cloned = gitHost([
    "clone", "--no-hardlinks", "--quiet", "--config", "core.hooksPath=/dev/null", repo, dest,
  ]);
  if (cloned.status !== 0) return false;
  const checked = git(dest, ["checkout", "--detach", "--force", sha]);
  if (checked.status !== 0) return false;
  const hooks = git(dest, ["config", "core.hooksPath", "/dev/null"]);
  if (hooks.status !== 0) return false;
  if (spawnSync("chmod", ["-R", "a+rX", dest], { encoding: "utf8" }).status !== 0) return false;
  try {
    return lstatSync(join(dest, ".git")).isDirectory();
  } catch {
    return false;
  }
}

export function nameStatus(repo, base, sha, opts = {}) {
  const diff = git(repo, ["diff", "--name-status", "-z", base, sha], opts);
  if (diff.status !== 0) {
    const detail = (diff.stderr || diff.stdout || "git failed").trim();
    throw new Error(detail);
  }
  const parts = (diff.stdout ?? "").split("\0");
  if (parts.at(-1) === "") parts.pop();
  const rows = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      rows.push({ status: "D", path: parts[i + 1] ?? "" });
      rows.push({ status: "A", path: parts[i + 2] ?? "" });
      i += 3;
      continue;
    }
    rows.push({ status: status.slice(0, 1), path: parts[i + 1] ?? "" });
    i += 2;
  }
  return rows;
}
