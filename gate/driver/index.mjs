// Gate driver entry. Node built-ins only.
// Subcommands run on the host. A full `--repo --sha` run refuses until isolation exists.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkGlossary } from "./glossary.mjs";
import { checkLicenses } from "./licenses.mjs";
import { checkRedGreen } from "./red-green.mjs";
import { runGate } from "./run.mjs";
import { runExternal } from "./external.mjs";
import { checkScenarioMap, checkArchive, readIssuedExternal, scenarioIsExternalAt } from "./scenario.mjs";
import { runSchema } from "./schema.mjs";
import { checkSecrets } from "./secrets.mjs";
import { checkClosedSurface, checkCoreTouch } from "./surface.mjs";
import { runnerMainIntact, surfaceDiff } from "./execute.mjs";
import { git, gitText, lockRunIdentity } from "./git-util.mjs";
import { verifyReceipt } from "./verify.mjs";

const EXACT = /^\d+\.\d+\.\d+([-.][0-9A-Za-z.-]+)?$/;

/**
 * @param {string} dir
 * @returns {{ ok: boolean, lines: string[] }}
 */
export function checkPins(dir) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const lines = [];
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const table = pkg[section];
    if (!table || typeof table !== "object") continue;
    for (const [name, version] of Object.entries(table)) {
      if (!EXACT.test(String(version))) lines.push(`${name} unpinned`);
    }
  }
  return { ok: lines.length === 0, lines };
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function emit(result) {
  const text = (result?.lines ?? []).filter((line) => line !== "").join("\n");
  if (text) process.stdout.write(`${text}\n`);
  process.exit(result?.ok ? 0 : 1);
}

function guard(fn) {
  try {
    return fn();
  } catch (error) {
    return { ok: false, lines: [error instanceof Error ? error.message : String(error)] };
  }
}

function repoOf(args, flag = "--repo") {
  const value = flag.startsWith("--") ? option(args, flag) : args[1];
  return value ? resolve(value) : undefined;
}

/** Trusted runner checkout. The driver file lives at `<runner>/gate/driver`. */
function runnerRoot(args) {
  const flagged = option(args, "--runner");
  if (flagged) return resolve(flagged);
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

function canonicalRunner() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

function main() {
  const args = process.argv.slice(2);
  if (process.env.GATE_INTERNAL_TEST_MODE === "1" || args.includes("--test-mode") || args.includes("--test-fault")) {
    fail("test-mode refused");
  }
  const command = args[0];
  if (command === "schema") {
    const repo = option(args, "--repo");
    const sha = option(args, "--sha");
    if (!repo || !sha) fail("schema requires --repo and --sha");
    const result = guard(() => runSchema(repo, sha, option(args, "--base")));
    if (!result?.ok) {
      process.stderr.write(`${(result?.lines ?? []).join("\n")}\n`);
      process.exit(1);
    }
    process.exit(0);
  }
  if (command === "deps") {
    const dir = args[1];
    if (!dir) fail("deps requires a directory");
    const result = guard(() => checkPins(dir));
    if (!result?.ok) {
      process.stderr.write(`${(result?.lines ?? []).join("\n")}\n`);
      process.exit(1);
    }
    process.exit(0);
  }
  if (command === "glossary") {
    const repo = repoOf(args);
    if (!repo) fail("glossary requires --repo");
    emit(guard(() => checkGlossary(repo)));
  }
  if (command === "closed-surface") {
    const repo = repoOf(args);
    const sha = option(args, "--sha");
    if (!repo || !sha) fail("closed-surface requires --repo and --sha");
    emit(guard(() => checkClosedSurface(repo, sha, option(args, "--base"))));
  }
  if (command === "core-touch") {
    const repo = repoOf(args);
    const sha = option(args, "--sha");
    if (!repo || !sha) fail("core-touch requires --repo and --sha");
    emit(guard(() => checkCoreTouch(repo, sha, option(args, "--base"))));
  }
  if (command === "scenario-map") {
    const repo = repoOf(args);
    const report = option(args, "--report");
    if (!repo || !report) fail("scenario-map requires --repo and --report");
    const runner = runnerRoot(args);
    emit(guard(() => checkScenarioMap(repo, resolve(report), {
      sha: option(args, "--sha"),
      issued: readIssuedExternal(runner),
      runner,
    })));
  }
  if (command === "external") {
    const repo = repoOf(args);
    const scenario = option(args, "--scenario");
    const sha = option(args, "--sha");
    if (!repo || !scenario || !sha) fail("external requires --repo, --scenario and --sha");
    const flagged = option(args, "--runner");
    const runner = canonicalRunner();
    if (flagged && !samePath(flagged, runner)) fail("runner refused");
    if (args.includes("--key")) fail("external key requires --keys-file or --keys-fd");
    if (!runnerMainIntact(runner)) fail("runner integrity check failed");
    let approval;
    try {
      approval = externalApproval(repo, sha, runner, option(args, "--approve-surface"));
    } catch {
      fail("external baseline");
    }
    const input = externalInput(repo, scenario, args, runner);
    emit(guard(() => runExternal({
      ...input,
      sha,
      repo,
      runner,
      cli: true,
      recordPath: option(args, "--record"),
      formal: true,
      keys: readExternalKeys(args),
      trustedBaseSha: approval.locked.trustedBaseSha,
      mainSha: approval.locked.mainSha,
      surfaceApproved: approval.surfaceApproved,
    })));
  }
  if (command === "verify-archive") {
    const repo = repoOf(args);
    if (!repo) fail("verify-archive requires --repo");
    emit(guard(() => checkArchive(repo)));
  }
  if (command === "licenses") {
    const dir = args[1];
    if (!dir) fail("licenses requires a directory");
    emit(guard(() => checkLicenses(resolve(dir))));
  }
  if (command === "secrets") {
    const dir = args[1];
    if (!dir) fail("secrets requires a directory");
    emit(guard(() => checkSecrets(resolve(dir), { includeUntracked: true })));
  }
  if (command === "red-green") {
    const repo = repoOf(args);
    const sha = option(args, "--sha");
    if (!repo || !sha) fail("red-green requires --repo and --sha");
    emit(guard(() => checkRedGreen(repo, sha)));
  }
  if (command === "verify-receipt") {
    const repo = repoOf(args);
    const sha = option(args, "--sha");
    if (!repo || !sha) fail("verify-receipt requires --repo and --sha");
    emit(guard(() => verifyReceipt(repo, sha)));
  }
  if (args.includes("--test-mode")) fail("test-mode refused");
  if (option(args, "--repo") && option(args, "--sha")) {
    runGate(resolve(option(args, "--repo")), option(args, "--sha"), args);
  }
  process.stderr.write("gate driver: command not implemented yet\n");
  process.exit(2);
}

/** Repeatable `--key NAME=VALUE`, or a runner-owned `--keys-file` / `--keys-fd`. Never `.env` or `process.env`. */
function readExternalKeys(args) {
  const keys = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--key") {
      fail("external key requires --keys-file or --keys-fd");
    } else if (token === "--keys-file") {
      const path = args[i + 1];
      if (!path || basename(path) === ".env") fail("external keys file refused");
      Object.assign(keys, parseKeyText(readConfined(path)));
      i += 1;
    } else if (token === "--keys-fd") {
      const fd = Number(args[i + 1]);
      if (!Number.isInteger(fd) || fd < 0) fail("external keys fd refused");
      Object.assign(keys, parseKeyText(readConfinedFd(fd)));
      i += 1;
    }
  }
  return keys;
}

function parseKeyText(text) {
  const keys = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) fail("external keys file refused");
    keys[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return keys;
}

function readConfined(path) {
  if (!keyAncestorsReal(path)) fail("external keys file refused");
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    return readConfinedFd(fd, true);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("external keys")) throw error;
    fail("external keys file refused");
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
  return "";
}

function readConfinedFd(fd, openedHere = false) {
  let st;
  try {
    st = fstatSync(fd);
  } catch {
    fail("external keys fd refused");
  }
  if (!st.isFile() || st.size > 1024 * 1024) fail("external keys fd refused");
  try {
    return readFileSync(fd, "utf8");
  } catch {
    fail(openedHere ? "external keys file refused" : "external keys fd refused");
  }
  return "";
}

function keyAncestorsReal(path) {
  let current = dirname(path);
  const seen = new Set();
  while (current && !seen.has(current)) {
    seen.add(current);
    try {
      if (lstatSync(current).isSymbolicLink() && !keyPlatformAlias(current)) return false;
    } catch {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
  return false;
}

function keyPlatformAlias(path) {
  if (path !== "/var" && path !== "/tmp" && path !== "/etc") return false;
  try {
    return realpathSync(path) === `/private${path}`;
  } catch {
    return false;
  }
}

function externalInput(repo, scenario, args, runner) {
  const sha = option(args, "--sha") ?? "";
  const mainManifest = readManifestAt(runner, "main");
  const candidateManifest = readManifestAt(repo, sha);
  let modeExternal = false;
  try {
    modeExternal = scenarioIsExternalAt(repo, sha, scenario);
  } catch {
    modeExternal = false;
  }
  const approved = option(args, "--approve-surface");
  return {
    scenario,
    modeExternal,
    mainManifest,
    candidateManifest,
    surfaceApproved: surfaceMatches(repo, sha, approved),
    dropExitCode: null,
    sha,
    repo,
    runner,
  };
}

/** `--approve-surface` must be the gate-surface diff sha256 against trusted main. Any other token is refused. */
export function surfaceMatches(repo, sha, token, base, opts = {}) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return false;
  try {
    const locked = typeof base === "string" && /^[0-9a-f]{40}$/.test(base)
      ? base
      : lockRunIdentity(repo, sha).trustedBaseSha;
    return surfaceDiff(repo, sha, locked, opts).hash === token;
  } catch {
    return false;
  }
}

/**
 * Lock one `(S, trustedMain)` pair for the external command and decide whether
 * the candidate manifest is approved. The approval must cover the surface diff
 * against the locked `main` itself, not the older merge-base: otherwise a command
 * that `main` revoked after the fork could still run from the candidate's stale
 * manifest under an approval that only covered unrelated gate changes. The runner
 * object directory is a read-only alternate so a candidate-only S still resolves.
 * @returns {{ locked: { commitSha: string, trustedBaseSha: string, mainSha: string }, surfaceApproved: boolean }}
 */
export function externalApproval(repo, sha, runner, token) {
  const locked = lockRunIdentity(repo, sha, runner);
  const opts = runner && runner !== repo
    ? { env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: join(runner, ".git", "objects") } }
    : {};
  return { locked, surfaceApproved: surfaceMatches(repo, sha, token, locked.mainSha, opts) };
}

function readManifestAt(repo, rev) {
  if (!rev) return [];
  const text = gitText(repo, rev, "gate/external.json");
  if (text === null) return [];
  return parseManifest(text);
}

function parseManifest(text) {
  const parsed = JSON.parse(text);
  if (Array.isArray(parsed.commands)) return parsed.commands;
  if (Array.isArray(parsed.scenarios)) return parsed.scenarios;
  return [];
}

function samePath(left, right) {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

// argv and import.meta can disagree on /var versus /private/var. Compare real paths.
const invoked = process.argv[1] ? samePath(fileURLToPath(import.meta.url), process.argv[1]) : false;
if (invoked) main();
