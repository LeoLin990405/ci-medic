// External acceptance. The runner starts the child through the fixed sudo entry
// and signs from its own wait status. An unproven scope quarantines this
// identity until confirmExternalScopeEmpty() sees that scope empty.
// Files written by the external account are not an exit code.
// Drop-directory sha256 stays held (stopwait: unbounded reads).
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { commandBoundPaths } from "./command-bind.mjs";
import { listProcesses, PROCESS_SCAN_TIMEOUT_MS as EXEC_SCAN_TIMEOUT_MS } from "./external-exec.mjs";
import { git, lockRunIdentity } from "./git-util.mjs";
import { processInspect, signalIfMatch } from "./proc-identity.mjs";

/** Bound every supervisor-side ps/lsof subprocess. A hung scan is never empty. */
export const PROCESS_SCAN_TIMEOUT_MS = EXEC_SCAN_TIMEOUT_MS;

const ENTRY = fileURLToPath(new URL("./external-exec.mjs", import.meta.url));
const IDENTITY = fileURLToPath(new URL("./proc-identity.mjs", import.meta.url));

/**
 * @param {{
 *   scenario: string,
 *   modeExternal: boolean,
 *   mainManifest: Array<{ scenario: string, argv?: string[], needs?: string[], timeout_s?: number }>,
 *   candidateManifest: Array<{ scenario: string, argv?: string[] }>,
 *   surfaceApproved: boolean,
 *   dropExitCode: number | null,
 * }} input
 * @returns {{ ok: boolean, lines: string[] }}
 */
export function planExternal(input) {
  if (!input.modeExternal) return { ok: false, lines: ["external mode required"] };
  const inMain = (input.mainManifest ?? []).some((row) => row.scenario === input.scenario);
  const inCandidate = (input.candidateManifest ?? []).some((row) => row.scenario === input.scenario);
  if (!inMain && !(input.surfaceApproved && inCandidate)) {
    return { ok: false, lines: [`external scenario not in manifest: ${input.scenario}`] };
  }
  // Planning does not start a process and does not read a drop-directory exit code.
  return {
    ok: false,
    lines: [
      "external execution account: cimedic-external",
      "external issuance held: exit status is not read from the drop directory",
    ],
  };
}

/**
 * @param {string} entry
 * @param {string} scenario
 */
export function externalPrivilegeArgv(entry, scenario) {
  return ["sudo", "-n", "-u", "cimedic-external", "--", entry, scenario];
}

/**
 * Runs one external scenario and writes the runner's record.
 * `input.dropDir` and `input.hostEnv` are ignored on purpose.
 * `input.keys` supplies `key:<name>` values in-process. This function does not read `.env`.
 *
 * @param {Record<string, unknown>} input
 * @param {{ spawn?: (argv: string[], opts: { input: string, env: Record<string, string>, timeoutMs: number }) => { status: number | null, signal?: string | null, stdout?: string, stderr?: string, timedOut?: boolean, groupAlive?: boolean } }} [deps]
 */
const EXTERNAL_NEED = /^(?:docker|record|key:[A-Za-z0-9._-]{1,64})$/;

export function runExternal(input, deps = {}) {
  const restore = enterStateRoot(input);
  try {
    return runExternalIn(input, deps);
  } finally {
    restore();
  }
}

/** The dedicated external account, or -1 when this host has no such user. */
function externalUidOf() {
  const result = spawnSync("id", ["-u", "cimedic-external"], { encoding: "utf8", timeout: 5_000 });
  const value = Number((result.stdout ?? "").trim());
  return result.status === 0 && Number.isInteger(value) && value >= 0 ? value : -1;
}

/**
 * True only when the target uid is a resolved non-negative value equal to the
 * caller. `-1`, `NaN`, and a different uid are all "not proven same uid".
 * @param {number} targetUid
 * @param {number} mine
 */
export function isProvenSameUid(targetUid, mine) {
  return Number.isInteger(targetUid) && targetUid >= 0 && targetUid === mine;
}

function runExternalIn(input, deps = {}) {
  const scenario = String(input.scenario ?? "");
  if (!input.modeExternal) return { ok: false, lines: ["external mode required"] };
  // A quarantine write that failed is an explicit hold, not a generic lock
  // refusal. Report the cause the caller has to repair.
  if (quarantineLatch) return { ok: false, lines: ["quarantine record failed"] };
  // A formal external run must be launched from an independent runner. The
  // candidate checkout may not audit itself, even when its own `main` is clean.
  if (input.formal === true && sameCheckoutAsDriver(input.repo)) {
    return { ok: false, lines: ["runner refused"] };
  }
  let request = input;
  if (input.formal === true && input.cli === true && !runnerIsCanonical(input.runner)) {
    return { ok: false, lines: ["runner refused"] };
  }
  if (input.formal === true) {
    const loaded = formalBaseline(input);
    if (loaded.error) return { ok: false, lines: [loaded.error] };
    request = { ...input, mainManifest: loaded.manifest };
  }
  const row = approvedRow(request, scenario);
  if (!row) return { ok: false, lines: [`external scenario not in manifest: ${scenario}`] };
  if (input.formal === true) {
    const bound = boundCommand(request, row);
    if (bound.unresolved || (!request.surfaceApproved && bound.drift)) {
      return { ok: false, lines: ["external command unapproved"] };
    }
  }
  const needs = Array.isArray(row.needs) ? row.needs.map(String) : [];
  const unknownNeed = needs.find((need) => !EXTERNAL_NEED.test(need));
  if (unknownNeed) return { ok: false, lines: [`external need: ${unknownNeed}`] };
  const wantsRecord = typeof request.recordPath === "string" && request.recordPath.length > 0;
  // Refuse a recording before the runner opens or copies it. Only a scenario
  // that declares `record` may receive CIMEDIC_EXTERNAL_RECORD.
  if (wantsRecord && !needs.includes("record")) return { ok: false, lines: ["record not declared"] };
  const built = childEnv(needs, request.keys, null);
  if (built.error) return { ok: false, lines: [built.error] };
  if (needs.includes("record") && (typeof request.recordPath !== "string" || request.recordPath.length === 0)) {
    return { ok: false, lines: ["record required"] };
  }

  const repo = String(request.repo ?? "");
  const sha = String(request.sha ?? "");
  const id = typeof request.id === "string" && request.id.length > 0 ? request.id : randomBytes(8).toString("hex");
  const externalUid = externalUidOf();
  // A real sudo run whose target uid cannot be resolved is not a same-uid run.
  // The privileged scan cannot be selected without that uid, so refuse before
  // any lock, record, or child exists. Injected spawns are unit seams and keep
  // their explicit target uid.
  if (externalUid < 0 && deps.spawn === undefined) {
    return { ok: false, lines: ["external uid unresolved"] };
  }
  let recordSha = "";
  let recordTarget = "";
  if (wantsRecord && needs.includes("record")) {
    const copied = copyRecord(repo, id, request.recordPath);
    if (copied.error) {
      releaseDelivery(repo, id);
      return { ok: false, lines: [copied.error] };
    }
    recordSha = copied.sha256;
    recordTarget = copied.path;
  }
  const envResult = childEnv(needs, request.keys, recordTarget || null);
  if (envResult.error) {
    releaseDelivery(repo, id);
    return { ok: false, lines: [envResult.error] };
  }

  const lock = acquireExternalLock();
  if (!lock) {
    releaseDelivery(repo, id);
    return { ok: false, lines: ["external lock refused"] };
  }
  let isolated = /** @type {{ cwd?: string, error?: string, cleanup?: () => void }} */ ({});
  let retain = false;
  try {
    isolated = isolateCheckout(repo, sha, request.formal === true, trustedRev(request));
    if (isolated.error) return { ok: false, lines: [isolated.error] };
    const entry = stagedEntry();
    if (entry.error) return { ok: false, lines: [entry.error] };
    const timeoutS = typeof row.timeout_s === "number" && row.timeout_s > 0 ? row.timeout_s : 60;
    const timeoutMs = timeoutS * 1000;
    const argv = Array.isArray(row.argv) ? row.argv.map(String) : [];
    const marker = `c1ext-${id}-${randomBytes(8).toString("hex")}`;
    const scopePath = externalScopePath(marker);
    const scope = provisionScope(scopePath);
    if (!scope) return { ok: false, lines: ["external scope refused"] };
    const injected = needs
      .filter((need) => need.startsWith("key:"))
      .map((need) => envResult.env[need.slice(4)])
      .filter((value) => typeof value === "string" && value.length > 0);
    const listedSecrets = Array.isArray(request.knownSecrets)
      ? request.knownSecrets.filter((item) => typeof item === "string")
      : [];
    const payload = JSON.stringify({
      scenario,
      argv,
      env: envResult.env,
      cwd: isolated.cwd,
      timeoutMs,
      marker,
      scopePath,
      scopeDev: scope.dev,
      scopeIno: scope.ino,
      externalUid,
      knownSecrets: [...listedSecrets, ...injected],
    });
    // The pending record is durable before the child exists. A kill during
    // spawn must still leave it for the next process. It carries the identity
    // of the scope file this run created, not just its path.
    if (!recordQuarantine({ marker, scopePath, scopeDev: scope.dev, scopeIno: scope.ino, externalUid, pending: true })) {
      quarantineLatch = true;
      return { ok: false, lines: ["quarantine record failed"] };
    }
    if (!scopeInodeMatches(scope)) {
      retain = true;
      return { ok: false, lines: ["external scope refused"] };
    }
    const spawn = deps.spawn ?? defaultExternalSpawn;
    provisionLedger(marker);
    const ran = spawn(externalPrivilegeArgv(entry.path, scenario), {
      input: payload,
      env: { PATH: process.env.PATH ?? "" },
      // The entry needs room for a bounded ps/libproc round trip before it can
      // hand back a scope proof; this is not the scenario timeout itself.
      timeoutMs: timeoutMs + 30_000,
    });
    // The entry proved it opened the file this run created, so the startup
    // handoff happened. A run that died before it stays pending.
    if (ran.scope === true) {
      recordQuarantine({
        marker, scopePath, scopeDev: scope.dev, scopeIno: scope.ino,
        pending: false, handoff: true, externalUid: typeof ran.uid === "number" ? ran.uid : -1,
      });
    }
    const handoffOk = request.formal === true ? ran.scope === true : ran.scope !== false;
    const proven = handoffOk && ran.scope_empty === true && ran.groupAlive !== true && ledgerQuiet(marker);
    if (!proven) {
      retain = true;
      return { ok: false, lines: ["external scope unproven"] };
    }
    if (!clearQuarantineRecord()) {
      quarantineLatch = true;
      retain = true;
      return { ok: false, lines: ["quarantine record failed"] };
    }

    const passed = ran.status === 0 && !ran.signal && !ran.timedOut;
    const knownSecrets = [...listedSecrets, ...injected];
    const stdout = redactExternal(typeof ran.stdout === "string" ? ran.stdout : "", knownSecrets);
    const stderr = redactExternal(typeof ran.stderr === "string" ? ran.stderr : "", knownSecrets);
    const body = recordBody({
      status: passed ? "PASS" : "FAIL",
      sha,
      scenario,
      recordSha,
      argv,
    });
    const lines = [];
    if (ran.timedOut) lines.push("external timed out");
    else if (ran.signal) lines.push(`external signal: ${ran.signal}`);
    // Cleanup of the delivery tree must succeed before attestation. A failed
    // registered cleanup holds the run in quarantine rather than publishing.
    if (wantsRecord && needs.includes("record")) {
      if (!releaseDelivery(repo, id)) {
        retain = true;
        return { ok: false, lines: ["external delivery cleanup failed", ...outputLines(stdout, stderr)] };
      }
    }
    if (typeof request.runner === "string" && request.runner.length > 0) {
      const stored = writeRunner(request.runner, id, body);
      if (stored.error) return { ok: false, lines: [stored.error, ...outputLines(stdout, stderr)] };
    }
    const published = publishExternal(repo, sha, scenario, body);
    if (published.error) return { ok: false, lines: [published.error, ...outputLines(stdout, stderr)] };
    return { ok: passed, lines: [...lines, ...outputLines(stdout, stderr)] };
  } finally {
    lock.release();
    if (!retain && isolated.cleanup) isolated.cleanup();
    // Delivery cleanup runs before attestation on the success path. Retain and
    // early failures still attempt a registered release here.
    if (!retain) releaseDelivery(repo, id);
  }
}

/**
 * @param {string[]} needs
 * @param {unknown} keys
 * @param {string | null} recordTarget
 */
function childEnv(needs, keys, recordTarget) {
  const env = {};
  const provided = keys && typeof keys === "object" ? /** @type {Record<string, unknown>} */ (keys) : {};
  for (const need of needs) {
    if (need === "record" || need === "docker") continue;
    if (need.startsWith("key:")) {
      const name = need.slice(4);
      const value = provided[name];
      if (typeof value !== "string" || value.length === 0) return { error: `external key missing: ${name}` };
      env[name] = value;
    }
  }
  if (recordTarget) env.CIMEDIC_EXTERNAL_RECORD = recordTarget;
  return { env };
}

/**
 * Delivery directories this process created, keyed by `(repo, id)`. Cleanup is
 * allowed only against the recorded identity; a path is never trusted on its
 * own, because the delivery root is outside the git checkout.
 */
const deliveryLedger = new Map();

function deliveryKey(repo, id) {
  return `${resolve(String(repo ?? ""))}\0${id}`;
}

function identityOf(path) {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return null;
    return { dev: info.dev, ino: info.ino, dir: info.isDirectory(), file: info.isFile() };
  } catch {
    return null;
  }
}

export function copyRecord(repo, id, source) {
  const bytes = readPublished(source);
  if (!bytes) return { error: "record unreadable" };
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return { error: "record unreadable" };
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const root = `${repo}.gate-external`;
  const idDir = join(root, id);
  const dir = join(idDir, "in");
  // The delivery root may already exist across runs; the per-id directory must
  // be created exclusively so a pre-existing sibling tree is never adopted.
  if (!ancestorsReal(root) || !ensureRealDir(root) || !mkdirExclusive(idDir) || !mkdirExclusive(dir)) {
    return { error: "record unreadable" };
  }
  const rootId = identityOf(root);
  const idId = identityOf(idDir);
  const inId = identityOf(dir);
  if (!rootId?.dir || !idId?.dir || !inId?.dir) return { error: "record unreadable" };
  const name = basename(source);
  const dest = join(dir, name);
  let fd;
  try {
    fd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o444);
    writeSync(fd, bytes);
    fchmodSync(fd, 0o444);
  } catch {
    return { error: "record unreadable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const fileId = identityOf(dest);
  if (!fileId?.file) return { error: "record unreadable" };
  if (!fchmodPath(dir, 0o555) || !fchmodPath(idDir, 0o555)) return { error: "record unreadable" };
  deliveryLedger.set(deliveryKey(repo, id), {
    root: { path: root, dev: rootId.dev, ino: rootId.ino },
    idDir: { path: idDir, dev: idId.dev, ino: idId.ino },
    inDir: { path: dir, dev: inId.dev, ino: inId.ino },
    file: { path: dest, dev: fileId.dev, ino: fileId.ino },
    inventory: [name],
    created: [dest, dir, idDir],
  });
  return { path: dest, sha256 };
}

function sameIdentity(pinned, expected) {
  if (!pinned || !expected) return false;
  return pinned.dev === expected.dev && pinned.ino === expected.ino;
}

/** Create one real directory. A symlink, including an intermediate one, is refused. */
function ensureRealDir(path) {
  try {
    const info = lstatSync(path);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch (error) {
    if (error?.code !== "ENOENT") return false;
  }
  try { mkdirSync(path); } catch { return false; }
  try {
    const info = lstatSync(path);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

/** Create a directory that must not already exist. Pre-existing paths are refused. */
function mkdirExclusive(path) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if (error?.code !== "ENOENT") return false;
  }
  try { mkdirSync(path); } catch { return false; }
  try {
    const info = lstatSync(path);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

function fchmodPath(path, mode) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0));
    fchmodSync(fd, mode);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/**
 * One staged entry for every run. Replace it only when the bytes differ.
 * Callers hold `external.lock`, so the temp file and the rename do not race.
 */
function stagedEntry() {
  const root = gateRoot();
  const dir = join(root, "bin");
  const dest = join(dir, "external-exec.mjs");
  if (!ancestorsReal(root) || !ensureRealDir(root) || !ensureRealDir(dir)) return { error: "external entry refused" };
  if (!fchmodPath(root, 0o755) || !fchmodPath(dir, 0o755)) return { error: "external entry refused" };
  let bytes;
  let identity;
  try {
    bytes = readFileSync(ENTRY);
    identity = readFileSync(IDENTITY);
  } catch { return { error: "external entry refused" }; }
  // The staged entry imports proc-identity by a relative path, so the sibling
  // has to land before the entry that loads it.
  const identityDest = join(dir, "proc-identity.mjs");
  if (!sameEntry(identityDest, identity) && !installStaged(dir, identityDest, identity)) return { error: "external entry refused" };
  if (!sameEntry(dest, bytes) && !installStaged(dir, dest, bytes)) return { error: "external entry refused" };
  if (!chmodFile(identityDest, 0o755) || !chmodFile(dest, 0o755)) return { error: "external entry refused" };
  return { path: dest };
}

function sameEntry(dest, bytes) {
  try {
    const info = lstatSync(dest);
    if (info.isSymbolicLink() || !info.isFile()) return false;
    const have = createHash("sha256").update(readFileSync(dest)).digest("hex");
    const want = createHash("sha256").update(bytes).digest("hex");
    return have === want;
  } catch {
    return false;
  }
}

function installStaged(dir, dest, bytes) {
  const tmp = join(dir, `.external-exec.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  let fd;
  try {
    fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o755);
    writeSync(fd, bytes);
    fchmodSync(fd, 0o755);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
  try {
    renameSync(tmp, dest);
    return true;
  } catch {
    try { unlinkSync(tmp); } catch { /* the temp file is already gone */ }
    return false;
  }
}

function chmodFile(path, mode) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    fchmodSync(fd, mode);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/**
 * The gate state root. A formal external run always uses the shared root; a
 * non-formal caller (a unit double) may redirect it, so parallel test files
 * never share a live run's stop-wait state or its quarantine record.
 */
let stateRootDir = "";
let formalStateRoot = false;

function provisionLedger(marker) {
  const safe = String(marker ?? "").replace(/[^A-Za-z0-9._-]/g, "");
  if (!safe) return false;
  const dir = join(gateRoot(), "ledgers");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const path = join(dir, `${safe}.pids`);
    if (!existsSync(path)) {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      closeSync(fd);
    }
    chmodSync(path, 0o600);
    return true;
  } catch {
    return false;
  }
}

function openLedgerFd(marker) {
  if (!provisionLedger(marker)) return -1;
  const safe = String(marker ?? "").replace(/[^A-Za-z0-9._-]/g, "");
  const path = join(gateRoot(), "ledgers", `${safe}.pids`);
  const low = [];
  let fd = -1;
  try {
    // Keep the ledger fd above the three stdio slots and the custody pipe, so
    // an `ignore` entry can never close the descriptor a later slot reuses.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      fd = openSync(path, constants.O_RDWR | constants.O_APPEND);
      if (fd >= 5) break;
      low.push(fd);
      fd = -1;
    }
  } catch {
    fd = -1;
  }
  for (const item of low) {
    try { closeSync(item); } catch { /* already closed */ }
  }
  return fd;
}

function markerOf(raw) {
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed.marker === "string" ? parsed.marker : "";
  } catch {
    return "";
  }
}

function ledgerQuiet(marker) {
  const safe = String(marker ?? "").replace(/[^A-Za-z0-9._-]/g, "");
  if (!safe) return false;
  const path = join(gateRoot(), "ledgers", `${safe}.pids`);
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { return false; }
  for (const line of text.split("\n")) {
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (!(pid > 1)) continue;
    const info = processInspect(pid);
    if (info.unknown || (info.alive && !info.zombie)) return false;
  }
  return true;
}

function gateRoot() {
  if (stateRootDir) return stateRootDir;
  if (!formalStateRoot) {
    const fromEnv = typeof process.env.CIMEDIC_GATE_STATE_ROOT === "string"
      ? process.env.CIMEDIC_GATE_STATE_ROOT.trim()
      : "";
    if (fromEnv.length > 0) return fromEnv;
  }
  return join(realpathSync("/tmp"), "cimedic-gate");
}

/** Enter one state root for the duration of a call. Returns the restore hook. */
function enterStateRoot(input) {
  const previous = { root: stateRootDir, formal: formalStateRoot };
  stateRootDir = typeof input?.stateRoot === "string" && input.stateRoot.length > 0 ? input.stateRoot : "";
  formalStateRoot = input?.formal === true;
  return () => {
    stateRootDir = previous.root;
    formalStateRoot = previous.formal;
  };
}

/** Set when a quarantine write or clear fails. A missing file does not clear it. */
let quarantineLatch = false;

/**
 * The scope file has to exist before the external user starts. The runner
 * creates it and leaves it writable across uids; the child must not be the
 * one to mkdir under a 0755 gate root.
 */
function provisionScope(scopePath) {
  if (typeof scopePath !== "string" || !scopePath.startsWith("/")) return false;
  const root = gateRoot();
  const dir = join(root, "scopes");
  if (dirname(scopePath) !== dir) return false;
  if (!ancestorsReal(root) || !ensureRealDir(root) || !ensureRealDir(dir)) return false;
  if (!fchmodPath(dir, 0o777)) return false;
  let fd;
  try {
    fd = openSync(scopePath, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o666);
    fchmodSync(fd, 0o666);
    const st = fstatSync(fd);
    return { path: scopePath, dev: st.dev, ino: st.ino };
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function quarantinePath() {
  return join(gateRoot(), "external.quarantine");
}

function externalScopePath(marker) {
  const name = String(marker).replace(/[^A-Za-z0-9._-]/g, "");
  return join(gateRoot(), "scopes", `${name}.scope`);
}

function recordQuarantine(info) {
  const root = gateRoot();
  if (!ancestorsReal(root) || !ensureRealDir(root)) return false;
  const body = `${JSON.stringify(info)}\n`;

  let fd;
  try {
    fd = openSync(quarantinePath(), constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    writeSync(fd, body);
    fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function clearQuarantineRecord() {
  let dirFd;
  try {
    unlinkSync(quarantinePath());
    dirFd = openSync(gateRoot(), constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
    fsyncSync(dirFd);
    return true;
  } catch {
    return false;
  } finally {
    if (dirFd !== undefined) {
      try { closeSync(dirFd); } catch { /* already closed */ }
    }
  }
}

const LIBPROC_CWD = `
import ctypes, json, os, struct, sys
libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
real = sys.argv[1]
me = os.getuid()
me_pid = os.getpid()
buf = ctypes.create_string_buffer(1024 * 1024)
got = libproc.proc_listpids(1, 0, buf, len(buf))
if got <= 0:
    sys.exit(1)
vinfo = ctypes.create_string_buffer(2352)
bsd = ctypes.create_string_buffer(136)
def live(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
out = []
for pid in struct.unpack_from("<" + str(got // 4) + "i", buf):
    if pid <= 0 or pid == me_pid:
        continue
    b = libproc.proc_pidinfo(pid, 3, 0, bsd, 136)
    if b == 136:
        uid = struct.unpack_from("<I", bsd.raw, 20)[0]
        ruid = struct.unpack_from("<I", bsd.raw, 28)[0]
        if uid != me and ruid != me:
            continue
    elif live(pid):
        # A live process whose uid could not be read is unproven, not empty.
        sys.exit(2)
    else:
        continue
    n = libproc.proc_pidinfo(pid, 9, 0, vinfo, 2352)
    if n < 2352:
        if live(pid):
            sys.exit(2)
        continue
    raw = vinfo.raw[152:1176]
    path = raw.split(bytes([0]), 1)[0].decode("utf-8", "replace")
    if path == real or path.startswith(real + "/"):
        out.append(pid)
sys.stdout.write(json.dumps(out))
`;

const LIBPROC_FD = `
import ctypes, json, os, struct, sys
libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
dev = int(sys.argv[1])
ino = int(sys.argv[2])
me = os.getuid()
me_pid = os.getpid()
buf = ctypes.create_string_buffer(1024 * 1024)
got = libproc.proc_listpids(1, 0, buf, len(buf))
if got <= 0:
    sys.exit(1)
fd_buf = ctypes.create_string_buffer(65536)
fd_vinfo = ctypes.create_string_buffer(176)
bsd = ctypes.create_string_buffer(136)
def live(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
out = []
for pid in struct.unpack_from("<" + str(got // 4) + "i", buf):
    if pid <= 0 or pid == me_pid:
        continue
    b = libproc.proc_pidinfo(pid, 3, 0, bsd, 136)
    if b == 136:
        uid = struct.unpack_from("<I", bsd.raw, 20)[0]
        ruid = struct.unpack_from("<I", bsd.raw, 28)[0]
        if uid != me and ruid != me:
            continue
    elif live(pid):
        sys.exit(2)
    else:
        continue
    n = libproc.proc_pidinfo(pid, 1, 0, fd_buf, 65536)
    if n <= 0:
        if live(pid):
            sys.exit(2)
        continue
    hit = False
    for off in range(0, n - 7, 8):
        fd, fdtype = struct.unpack_from("<iI", fd_buf.raw, off)
        if fd < 0 or fdtype != 1:
            continue
        m = libproc.proc_pidfdinfo(pid, fd, 1, fd_vinfo, 176)
        if m < 176:
            continue
        raw = fd_vinfo.raw
        if struct.unpack_from("<i", raw, 24)[0] == dev and struct.unpack_from("<Q", raw, 32)[0] == ino:
            hit = True
            break
    if hit:
        out.append(pid)
sys.stdout.write(json.dumps(out))
`;

function parsePidList(result) {
  if (result?.error || result?.status !== 0 || typeof result?.stdout !== "string") return null;
  try {
    const pids = JSON.parse(result.stdout);
    if (!Array.isArray(pids)) return null;
    return {
      ok: true,
      pids: pids.filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid),
    };
  } catch {
    return null;
  }
}

function pythonScan(script, args) {
  try {
    return spawnSync("/usr/bin/python3", ["-c", script, ...args], {
      encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: PROCESS_SCAN_TIMEOUT_MS,
    });
  } catch {
    return null;
  }
}

function darwinCwdHolders(real) {
  return parsePidList(pythonScan(LIBPROC_CWD, [real]));
}

/**
 * `/proc` cwd scan with injectable fs functions. Only ENOENT/ESRCH are a
 * process that genuinely exited mid-scan; every other error is unproven and
 * returns null so the caller falls back to the privileged lsof scan.
 */
function linuxCwdHolders(real, deps = {}) {
  const readdir = typeof deps.readdirSync === "function" ? deps.readdirSync : readdirSync;
  const readlink = typeof deps.readlinkSync === "function" ? deps.readlinkSync : readlinkSync;
  let entries;
  try { entries = readdir("/proc"); } catch { return null; }
  const pids = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    let path;
    try {
      path = readlink(`/proc/${pid}/cwd`);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") continue;
      return null;
    }
    if (path === real || path.startsWith(`${real}${sep}`)) pids.push(pid);
  }
  return { ok: true, pids };
}

function darwinFdHolders(dev, ino) {
  return parsePidList(pythonScan(LIBPROC_FD, [String(dev), String(ino)]));
}

/**
 * `/proc/<pid>/fd` scan with injectable fs functions. A permission/io error on
 * one pid is not "that pid holds nothing": return null and let lsof decide.
 */
function linuxFdHolders(dev, ino, deps = {}) {
  const readdir = typeof deps.readdirSync === "function" ? deps.readdirSync : readdirSync;
  const stat = typeof deps.statSync === "function" ? deps.statSync : statSync;
  let entries;
  try { entries = readdir("/proc"); } catch { return null; }
  const pids = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    let fds;
    try {
      fds = readdir(`/proc/${pid}/fd`);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") continue;
      return null;
    }
    for (const fd of fds) {
      let info;
      try {
        info = stat(`/proc/${pid}/fd/${fd}`);
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ESRCH") continue;
        return null;
      }
      if (info.dev === dev && info.ino === ino) { pids.push(pid); break; }
    }
  }
  return { ok: true, pids };
}

function lsofScan(mode, target) {
  const bin = existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "/usr/bin/lsof";
  const args = mode === "cwd" ? ["-nP", "-d", "cwd", "-F", "pn"] : ["-nP", "-F", "p", target];
  const maxBuffer = mode === "cwd" ? 32 * 1024 * 1024 : 8 * 1024 * 1024;
  const run = () => spawnSync(bin, args, {
    encoding: "utf8", maxBuffer, timeout: PROCESS_SCAN_TIMEOUT_MS,
  });
  let result = run();
  if (result?.error?.code === "ETIMEDOUT" || result?.signal === "SIGTERM") result = run();
  return result;
}

/** Processes whose cwd is inside `dir`. A failed scan is not an empty set. */
export function cwdHolders(dir, opts = {}) {
  let real;
  try { real = realpathSync(dir); } catch { return { ok: false, pids: [] }; }
  if (opts.crossUid !== true) {
    const platform = typeof opts.platform === "string" ? opts.platform : process.platform;
    const fast = platform === "darwin" ? darwinCwdHolders(real) : linuxCwdHolders(real, opts);
    if (fast) return fast;
  }
  const lsof = typeof opts.lsof === "function" ? opts.lsof : lsofScan;
  const result = lsof("cwd", real);
  if (result?.error || typeof result?.stdout !== "string" || (result.status !== 0 && result.stdout.length === 0)) {
    return { ok: false, pids: [] };
  }
  const pids = [];
  let current = 0;
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("p")) current = Number(line.slice(1));
    else if (line.startsWith("n") && current > 0) {
      const path = line.slice(1);
      if (path === real || path.startsWith(`${real}${sep}`)) pids.push(current);
      current = 0;
    }
  }
  return { ok: true, pids };
}

export function scopeFileHolders(scopePath, opts = {}) {
  if (typeof scopePath !== "string" || scopePath.length === 0) return { ok: false, pids: [] };
  let st;
  try {
    st = lstatSync(scopePath);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, pids: [] };
  } catch {
    return { ok: false, pids: [] };
  }
  if (opts.crossUid !== true) {
    const platform = typeof opts.platform === "string" ? opts.platform : process.platform;
    const fast = platform === "darwin" ? darwinFdHolders(st.dev, st.ino) : linuxFdHolders(st.dev, st.ino, opts);
    if (fast) return fast;
  }
  const lsof = typeof opts.lsof === "function" ? opts.lsof : lsofScan;
  const result = lsof("fd", scopePath);
  if (result?.error || typeof result?.stdout !== "string") return { ok: false, pids: [] };
  if (result.status !== 0 && result.status !== 1) return { ok: false, pids: [] };
  const pids = [];
  for (const line of result.stdout.split("\n")) {
    if (!line.startsWith("p")) continue;
    const pid = Number(line.slice(1));
    if (pid > 0 && pid !== process.pid) pids.push(pid);
  }
  return { ok: true, pids };
}

function ledgerRow(line) {
  const parts = line.trim().split(/\s+/);
  const pid = Number(parts[0]);
  if (!(pid > 1)) return null;
  return { pid, birth: parts.slice(1).join(" ") };
}

/** A missing ledger is empty. A world-writable file or a live recorded pid is not. */
function ledgerAllowsRelease(marker) {
  const safe = String(marker ?? "").replace(/[^A-Za-z0-9._-]/g, "");
  if (!safe) return true;
  const path = join(gateRoot(), "ledgers", `${safe}.pids`);
  let st;
  try { st = lstatSync(path); } catch (error) {
    return error?.code === "ENOENT";
  }
  if (st.isSymbolicLink() || !st.isFile()) return false;
  if ((st.mode & 0o077) !== 0) return false;
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  if (uid >= 0 && typeof st.uid === "number" && st.uid !== uid) return false;
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { return false; }
  for (const line of text.split("\n")) {
    const row = ledgerRow(line);
    if (!row) continue;
    const info = processInspect(row.pid);
    if (info.unknown) return false;
    if (!info.alive || info.zombie) continue;
    if (!row.birth || info.birth === row.birth) return false;
  }
  return true;
}

/**
 * True only when a quarantined scope is provably empty. Runs under the external
 * lock, and fails closed on every doubt: a record the child never confirmed, a
 * path whose inode is no longer the file the runner created, a scope another
 * account's process may still hold, or a holder `lsof` can see.
 * @param {string} [root] state root to inspect; defaults to the caller's own.
 */
/**
 * One clean-scope proof for startup, timeout, and interrupted recovery. It runs
 * under the external lock. A record is recoverable whether it is `pending` (the
 * runner died before the entry confirmed the handoff) or `handoff` (the entry
 * opened the scope). The scope inode, the external account's descriptors, and
 * the ledger must all agree that nothing is left.
 */
function reviewQuarantine(deps = {}) {
  let info = {};
  try {
    const st = lstatSync(quarantinePath());
    if (st.isSymbolicLink()) return false;
    // A directory is not a recovery record. Treat it like an absent record so
    // the run reaches the durable write and reports that concrete failure.
    if (!st.isFile()) return !quarantineLatch;
    info = JSON.parse(readFileSync(quarantinePath(), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return !quarantineLatch;
    return false;
  }
  if (info.handoff !== true && info.pending !== true) return false;
  const scopePath = typeof info.scopePath === "string" ? info.scopePath : "";
  const dev = Number(info.scopeDev);
  const ino = Number(info.scopeIno);
  if (!scopePath || !Number.isInteger(dev) || !Number.isInteger(ino)) return false;
  // The scope file lives in a 0777 directory, so its path is not its identity.
  let st;
  try { st = lstatSync(scopePath); } catch { return false; }
  if (st.isSymbolicLink() || !st.isFile() || st.dev !== dev || st.ino !== ino) return false;
  const uid = Number(info.externalUid);
  const mine = typeof process.getuid === "function" ? process.getuid() : -1;
  if (Number.isInteger(uid) && uid >= 0 && uid !== mine) {
    // A dedicated external account cannot be escaped by setsid, a cwd change,
    // or closing inherited descriptors. No process of that uid is a stronger
    // proof than a descriptor scan this (non-owner) runner may not be able to
    // perform.
    const listed = supervisorProcesses();
    if (!listed.ok) return false;
    if (listed.rows.some((row) => row.uid === uid || row.ruid === uid)) return false;
  } else {
    // Only a proven same-uid target may use the fast descriptor scan. An
    // unresolved uid (-1/NaN) must go through the privileged lsof proof, and a
    // failed lsof is a refusal, never a release.
    const holders = typeof deps.scopeFileHolders === "function" ? deps.scopeFileHolders : scopeFileHolders;
    const held = holders(scopePath, { crossUid: !isProvenSameUid(uid, mine) });
    if (!held.ok || held.pids.length > 0) return false;
  }
  if (!ledgerAllowsRelease(typeof info.marker === "string" ? info.marker : "")) return false;
  try { unlinkSync(quarantinePath()); } catch { return false; }
  quarantineLatch = false;
  try {
    return !lstatSync(quarantinePath()).isFile();
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

export function confirmExternalScopeEmpty(root, deps = {}) {
  const previous = stateRootDir;
  if (typeof root === "string" && root.length > 0) stateRootDir = root;
  const lock = acquireRawLock();
  if (!lock) {
    stateRootDir = previous;
    return false;
  }
  try {
    return reviewQuarantine(deps);
  } finally {
    lock.release();
    stateRootDir = previous;
  }
}

/**
 * Exclusive directory lock, published atomically. Reclaim and publish share one
 * flock held by a helper process for the whole critical section, so a recoverer
 * that already observed a stale token cannot unlink a lock published by someone
 * else after that observation. The flock drops when the helper exits, including
 * when this process dies.
 */
let afterStaleObserve = null;
let whileHeld = null;
let observeGuard = false;
let mutexDepth = 0;
let criticalDepth = 0;
let maxCriticalDepth = 0;

export function setExternalLockScheduler(fn) {
  afterStaleObserve = typeof fn === "function" ? fn : null;
}

/** Runs inside the mutex, after the parent-death helper is holding it. */
export function setExternalLockHeld(fn) {
  whileHeld = typeof fn === "function" ? fn : null;
}

export function resetExternalLockCritical() {
  maxCriticalDepth = 0;
  criticalDepth = 0;
}

export function externalLockMaxCritical() {
  return maxCriticalDepth;
}

function enterCritical() {
  criticalDepth += 1;
  if (criticalDepth > maxCriticalDepth) maxCriticalDepth = criticalDepth;
}

function leaveCritical() {
  criticalDepth = Math.max(0, criticalDepth - 1);
}

function lockPathOf(root) {
  return join(root, "external.lock.d");
}

function readLockToken(path) {
  try {
    const info = lstatSync(join(path, "holder"));
    if (info.isSymbolicLink() || !info.isFile()) return null;
    return readFileSync(join(path, "holder"), "utf8");
  } catch {
    return null;
  }
}

function holderState(token) {
  const pid = Number(String(token ?? "").split(" ")[0]);
  if (!(pid > 1)) return "invalid";
  try {
    process.kill(pid, 0);
    return "live";
  } catch (error) {
    return error?.code === "ESRCH" ? "dead" : "live";
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withOsMutexSync(mutexPath, fn) {
  if (mutexDepth > 0) return fn();
  mutexDepth += 1;
  const nonce = randomBytes(6).toString("hex");
  const ready = `${mutexPath}.${nonce}.ready`;
  const helper = fileURLToPath(new URL("./lock-helper.mjs", import.meta.url));
  const child = spawn(process.execPath, [helper, mutexPath, ready], { stdio: ["pipe", "ignore", "ignore"] });
  const deadline = Date.now() + 60_000;
  try {
    while (!existsSync(ready)) {
      if (!child.pid || Date.now() > deadline) {
        if (child.pid) { try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ } }
        return null;
      }
      try { process.kill(child.pid, 0); } catch { return null; }
      sleepSync(5);
    }
    return fn();
  } finally {
    // Closing the pipe is the unlock. SIGKILL of this process does the same.
    if (child.stdin) {
      try { child.stdin.destroy(); } catch { /* already closed */ }
    }
    const released = Date.now() + 2_000;
    while (existsSync(mutexPath) && Date.now() < released) sleepSync(5);
    child.unref?.();
    try { rmSync(ready, { force: true }); } catch { /* signal file only */ }
    mutexDepth -= 1;
  }
}

/**
 * Delete the lock only when the token still on disk, re-read under the flock,
 * is the dead one. A live token published after the caller first looked is kept.
 * @returns {boolean | null} false when a live lock remains, null when the mutex failed
 */
function takeDeadLock(path) {
  let info;
  try { info = lstatSync(path); } catch (error) {
    return error?.code === "ENOENT";
  }
  if (!info.isDirectory()) {
    try { rmSync(path, { recursive: true, force: true }); } catch { return false; }
    return true;
  }
  const token = readLockToken(path);
  if (token === null) {
    if (Date.now() - info.mtimeMs < LOCK_GRACE_MS) return false;
    try { rmSync(path, { recursive: true, force: true }); } catch { return false; }
    return true;
  }
  const state = holderState(token);
  if (state === "live") return false;
  if (state === "invalid" && Date.now() - info.mtimeMs < LOCK_GRACE_MS) return false;
  try { rmSync(path, { recursive: true, force: true }); } catch { return false; }
  return true;
}

function stageLock(root, token) {
  const tmp = mkdtempSync(join(root, "external.lock.tmp-"));
  const holderPath = join(tmp, "holder");
  const fd = openSync(holderPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { writeSync(fd, token); fsyncSync(fd); } finally { closeSync(fd); }
  const dirFd = openSync(tmp, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  return tmp;
}

function observeStale(path) {
  const token = readLockToken(path);
  if (!token || holderState(token) !== "dead") return;
  if (!afterStaleObserve || observeGuard) return;
  observeGuard = true;
  try { afterStaleObserve(token); } finally { observeGuard = false; }
}

function publishUnderMutex(root, path, token) {
  let tmp = "";
  try {
    tmp = stageLock(root, token);
    const mutex = join(root, "external.lock.mutex");
    return withOsMutexSync(mutex, () => {
      enterCritical();
      try {
        if (whileHeld) whileHeld();
        const open = takeDeadLock(path);
        if (open !== true) return false;
        renameSync(tmp, path);
        tmp = "";
        return true;
      } finally {
        leaveCritical();
      }
    });
  } catch {
    return false;
  } finally {
    if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* orphan temp only */ } }
  }
}

/** One production publish. Tests use this as recoverer B inside the scheduler. */
export function publishExternalLock(root) {
  if (!root || !ensureRealDir(root)) return "";
  const path = lockPathOf(root);
  const token = `${process.pid} ${randomBytes(8).toString("hex")}\n`;
  return publishUnderMutex(root, path, token) ? token : "";
}

/**
 * Re-read under the flock and delete only a still-dead lock.
 * @returns {{ removed: boolean, token: string | null }}
 */
export function recoverExternalLock(root) {
  const path = lockPathOf(root);
  const result = withOsMutexSync(join(root, "external.lock.mutex"), () => {
    enterCritical();
    try {
      const token = readLockToken(path);
      if (token && holderState(token) === "live") return { removed: false, token };
      const open = takeDeadLock(path);
      return { removed: open === true, token: readLockToken(path) };
    } finally {
      leaveCritical();
    }
  });
  return result ?? { removed: false, token: readLockToken(path) };
}

export function observeExternalLock(root) {
  observeStale(lockPathOf(root));
  return readLockToken(lockPathOf(root));
}

function releaseHeldLock(root, path, token) {
  withOsMutexSync(join(root, "external.lock.mutex"), () => {
    enterCritical();
    try {
      if (readLockToken(path) !== token) return;
      try { rmSync(path, { recursive: true, force: true }); } catch { /* the owner already released it */ }
    } finally {
      leaveCritical();
    }
  });
}

function acquireRawLock() {
  const root = gateRoot();
  if (!ancestorsReal(root) || !ensureRealDir(root)) return null;
  const path = lockPathOf(root);
  const token = `${process.pid} ${randomBytes(8).toString("hex")}\n`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    observeStale(path);
    const published = publishUnderMutex(root, path, token);
    if (published) {
      return { release() { releaseHeldLock(root, path, token); } };
    }
    spawnSync("/bin/sleep", ["0.02"]);
  }
  return null;
}

/**
 * Lock, then recover a stale quarantine under the same proof a timeout uses.
 * A record that cannot be proved empty still refuses the run.
 */
function acquireExternalLock() {
  const lock = acquireRawLock();
  if (!lock) return null;
  if (!reviewQuarantine()) {
    lock.release();
    return null;
  }
  return lock;
}

/** A holder-less or invalid lock dir is only reclaimed after this grace window. */
const LOCK_GRACE_MS = 5_000;

function scopeInodeMatches(scope) {
  if (!scope || typeof scope.path !== "string") return false;
  try {
    const st = lstatSync(scope.path);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    return st.dev === scope.dev && st.ino === scope.ino;
  } catch {
    return false;
  }
}

/**
 * Bytes of one regular file, read from the descriptor that was opened with
 * O_NOFOLLOW. Ancestors must not be symlinks. The hash is over these bytes.
 * @param {string} source
 * @returns {Buffer | null}
 */
function readPublished(source) {
  if (!ancestorsReal(source)) return null;
  let fd;
  try {
    const info = lstatSync(source);
    if (info.isSymbolicLink() || !info.isFile() || info.size > 32 * 1024 * 1024) return null;
    fd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 32 * 1024 * 1024) return null;
    return readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function ancestorsReal(path) {
  let current = dirname(path);
  const seen = new Set();
  while (current && !seen.has(current)) {
    seen.add(current);
    try {
      if (lstatSync(current).isSymbolicLink() && !platformAlias(current)) return false;
    } catch {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
  return false;
}

/** macOS keeps /var, /tmp, and /etc as symlinks to /private. Any other ancestor symlink is a swap. */
function platformAlias(path) {
  if (path !== "/var" && path !== "/tmp" && path !== "/etc") return false;
  try {
    return realpathSync(path) === `/private${path}`;
  } catch {
    return false;
  }
}

function recordBody({ status, sha, scenario, recordSha, argv }) {
  const lines = [status, sha, scenario, "source: wait"];
  if (recordSha) lines.push(`record_sha256: ${recordSha}`);
  if (Array.isArray(argv) && argv.length > 0) lines.push(`command: ${JSON.stringify(argv)}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Runner evidence is written before the candidate-visible copy.
 * @param {string} runner
 * @param {string} id
 * @param {string} body
 */
function writeRunner(runner, id, body) {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return { error: "external evidence refused: id" };
  let current;
  try {
    const rootInfo = lstatSync(runner);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return { error: "external evidence refused: symlink" };
    current = runner;
  } catch {
    return { error: "external evidence refused" };
  }
  const dir = join(current, "runs");
  let info;
  try {
    info = lstatSync(dir);
  } catch (error) {
    if (error?.code !== "ENOENT") return { error: "external evidence refused" };
    try { mkdirSync(dir); } catch { return { error: "external evidence refused" }; }
    try { info = lstatSync(dir); } catch { return { error: "external evidence refused" }; }
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return { error: "external evidence refused: symlink" };
  const bytes = Buffer.from(body);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const textPath = join(dir, `${id}.external.txt`);
  const donePath = join(dir, `${id}.done`);
  if (!writeExclusive(textPath, bytes)) return { error: "external evidence refused: symlink" };
  if (!writeExclusive(donePath, Buffer.from(`${id}\n${hash}\n`))) return { error: "external evidence refused: symlink" };
  return { hash };
}

/**
 * Publish `reports/external/<sha>/<scenario>.txt` without following a symlink.
 * @param {string} repo
 * @param {string} sha
 * @param {string} scenario
 * @param {string} body
 */
export function publishExternal(repo, sha, scenario, body) {
  if (!/^[0-9a-f]{40}$/.test(sha)) return { error: "external publish refused: sha" };
  if (!scenario || scenario.includes("/") || scenario.includes("\\") || scenario.includes("\0")) {
    return { error: "external publish refused: scenario" };
  }
  let current;
  try {
    const rootInfo = lstatSync(repo);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return { error: "external publish refused: symlink" };
    current = repo;
  } catch {
    return { error: "external publish refused" };
  }
  for (const part of ["reports", "external", sha]) {
    const next = join(current, part);
    let info;
    try {
      info = lstatSync(next);
    } catch (error) {
      if (error?.code !== "ENOENT") return { error: "external publish refused" };
      try { mkdirSync(next); } catch { return { error: "external publish refused" }; }
      try { info = lstatSync(next); } catch { return { error: "external publish refused" }; }
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return { error: "external publish refused: symlink" };
    current = next;
  }
  let rootReal;
  let dirReal;
  try {
    rootReal = realpathSync(repo);
    dirReal = realpathSync(current);
  } catch {
    return { error: "external publish refused" };
  }
  if (dirReal !== rootReal && !dirReal.startsWith(`${rootReal}${sep}`)) return { error: "external publish refused: symlink" };
  const dest = join(current, `${scenario}.txt`);
  try {
    const info = lstatSync(dest);
    if (info.isSymbolicLink() || !info.isFile()) return { error: "external publish refused: symlink" };
    unlinkSync(dest);
  } catch (error) {
    if (error?.code !== "ENOENT") return { error: "external publish refused" };
  }
  if (!writeExclusive(dest, Buffer.from(body))) return { error: "external publish refused: symlink" };
  return { path: dest };
}

/**
 * @param {string} path
 * @param {Buffer} bytes
 */
function writeExclusive(path, bytes) {
  let fd;
  try {
    fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o644);
    writeSync(fd, bytes);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function outputLines(stdout, stderr) {
  const lines = [];
  if (stdout.length > 0) lines.push(stdout.replace(/\n$/, ""));
  if (stderr.length > 0) lines.push(stderr.replace(/\n$/, ""));
  return lines;
}

function redactExternal(text, knownSecrets = []) {
  let out = text;
  const secrets = knownSecrets
    .filter((secret) => typeof secret === "string" && secret.length > 0)
    .sort((left, right) => right.length - left.length);
  for (const secret of secrets) out = out.split(secret).join("[REDACTED:known_secret]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:secret]");
  out = out.replace(/postgres(?:ql)?:\/\/[^\s:@/]+:[^\s@/]+@/gi, (match) => match.replace(/:\/\/([^:]+):[^@]+@/, "://$1:[REDACTED:url_credential]@"));
  out = out.replace(/sentinel-[A-Za-z0-9_-]+/gi, "[REDACTED:secret]");
  return out;
}

/**
 * Use an isolated checkout when `sha` is a real commit. A non-repository
 * (unit doubles) keeps the given directory so the injected spawn still runs.
 * @param {string} repo
 * @param {string} sha
 */
function parseManifest(text) {
  const parsed = JSON.parse(text);
  if (Array.isArray(parsed.commands)) return parsed.commands;
  if (Array.isArray(parsed.scenarios)) return parsed.scenarios;
  return [];
}

function trustedRev(input) {
  const given = typeof input?.trustedBaseSha === "string" ? input.trustedBaseSha.trim() : "";
  if (/^[0-9a-f]{40}$/.test(given)) return given;
  try {
    return lockRunIdentity(String(input?.runner ?? ""), String(input?.sha ?? "")).trustedBaseSha;
  } catch {
    return "";
  }
}

function pinnedMainSha(runner) {
  const main = git(runner, ["rev-parse", "--verify", "main^{commit}"]);
  const sha = main.status === 0 ? (main.stdout ?? "").trim() : "";
  return /^[0-9a-f]{40}$/.test(sha) ? sha : "";
}

function runnerIsCanonical(runner) {
  if (typeof runner !== "string" || runner.length === 0) return false;
  const canonical = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  try {
    return realpathSync(runner) === realpathSync(canonical);
  } catch {
    return false;
  }
}

function sameCheckoutAsDriver(repo) {
  if (typeof repo !== "string" || repo.length === 0) return false;
  const canonical = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  try {
    return realpathSync(repo) === realpathSync(canonical);
  } catch {
    return false;
  }
}

function blobText(repo, rev, path) {
  if (!repo || !rev) return null;
  const type = git(repo, ["cat-file", "-t", `${rev}:${path}`]);
  if (type.status !== 0 || (type.stdout ?? "").trim() !== "blob") return null;
  const result = git(repo, ["show", `${rev}:${path}`]);
  return result.status === 0 ? (result.stdout ?? "") : null;
}

/** Git object id and tree mode. A symlink or submodule is not a bound regular file. */
function treeEntry(repo, rev, path) {
  if (!repo || !rev) return null;
  const listed = git(repo, ["ls-tree", "-z", rev, "--", path]);
  if (listed.status !== 0) return null;
  const row = (listed.stdout ?? "").split("\0").find((line) => line.endsWith(`\t${path}`));
  if (!row) return null;
  const tab = row.indexOf("\t");
  const [mode, type, oid] = (tab >= 0 ? row.slice(0, tab) : "").split(" ");
  if (type !== "blob" || (mode !== "100644" && mode !== "100755") || !/^[0-9a-f]{40}$/.test(oid ?? "")) {
    return { mode: mode ?? "", oid: oid ?? "", regular: false };
  }
  return { mode, oid, regular: true };
}

/**
 * Bind an external command at `(candidate, approved main)`. A path that only
 * exists on the candidate side is admitted only when the surface is explicitly
 * double-approved; its complete candidate-side entry set must still resolve and
 * be regular. Everything else must exist, match mode, and match bytes on both
 * sides.
 * Exported so the candidate-only entry rule is unit-testable.
 * @param {Record<string, unknown>} request
 * @param {{ argv?: string[] } | undefined} row
 */
export function boundCommand(request, row) {
  const argv = Array.isArray(row?.argv) ? row.argv.map(String) : [];
  const repo = String(request.repo ?? "");
  const runner = String(request.runner ?? repo);
  const sha = String(request.sha ?? "");
  const mainSha = typeof request.mainSha === "string" && request.mainSha.length > 0 ? request.mainSha : "main";
  const approved = request.surfaceApproved === true;
  const readSha = (path) => blobText(repo, sha, path);
  const readMain = (path) => blobText(runner, mainSha, path);
  const candidate = commandBoundPaths(argv, readSha);
  const main = commandBoundPaths(argv, readMain);
  if (candidate.unparsed || main.unparsed) return { unresolved: true, drift: true };
  let drift = false;
  let unresolved = candidate.unresolved || (!approved && main.unresolved);
  for (const path of new Set([...candidate.paths, ...main.paths])) {
    const leftText = readMain(path);
    const rightText = readSha(path);
    const left = treeEntry(runner, mainSha, path);
    const right = treeEntry(repo, sha, path);
    if (path === ".npmrc") {
      // npm reads this before the entry file. Any change, including adding or
      // deleting it, is drift that needs the approved surface.
      if (leftText !== rightText) drift = true;
      continue;
    }
    if (leftText === null && rightText === null) continue;
    if (rightText === null) {
      // A candidate-side file must exist for the approved candidate set. A
      // main-side-only file is a deletion unless the candidate still resolves.
      unresolved = true;
      continue;
    }
    if (!approved && leftText === null) unresolved = true;
    if (rightText !== null && leftText !== null && leftText !== rightText) drift = true;
    // A mode-only edit changes what the runner executes even when the bytes
    // are identical. A symlink or gitlink cannot be bound to one blob.
    if (!right?.regular || (!approved && !left?.regular)) unresolved = true;
    if (left && right && (left.oid !== right.oid || left.mode !== right.mode)) drift = true;
  }
  return { unresolved, drift };
}

function formalBaseline(input) {
  const repo = String(input.repo ?? "");
  const runner = String(input.runner ?? "");
  const sha = String(input.sha ?? "");
  const inside = git(repo, ["rev-parse", "--is-inside-work-tree"]);
  const isGit = inside.status === 0 && (inside.stdout ?? "").trim() === "true";
  if (!isGit) return { error: "external baseline: not a git repository" };
  if (!/^[0-9a-f]{40}$/.test(sha)) return { error: "external sha unresolved" };
  const probe = git(repo, ["cat-file", "-e", `${sha}^{commit}`]);
  if (probe.status !== 0) return { error: "external sha unresolved" };
  const lockedMain = typeof input.mainSha === "string" ? input.mainSha.trim() : pinnedMainSha(runner);
  if (!/^[0-9a-f]{40}$/.test(lockedMain)) return { error: "external diff failed" };
  const loaded = readCommittedManifest(runner, lockedMain);
  if (loaded.error) return loaded;
  const forkOpts = runner.length > 0 && runner !== repo
    ? { env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: join(runner, ".git", "objects") } }
    : {};
  const diff = git(repo, ["diff", "--name-only", lockedMain, sha], forkOpts);
  if (diff.status !== 0) return { error: "external diff failed" };
  const baseText = git(runner, ["show", `${lockedMain}:gate/external.json`]);
  const shaText = git(repo, ["show", `${sha}:gate/external.json`], forkOpts);
  const baseBody = baseText.status === 0 ? (baseText.stdout ?? "") : "";
  const shaBody = shaText.status === 0 ? (shaText.stdout ?? "") : "";
  if (baseBody !== shaBody) {
    const names = (diff.stdout ?? "").split("\n").filter(Boolean);
    if (!names.includes("gate/external.json")) return { error: "external manifest unapproved" };
  }
  return { manifest: loaded.manifest };
}

/** A missing `gate/external.json` on `main` is an empty manifest. Any other git failure is not. */
function readCommittedManifest(repo, rev) {
  const result = git(repo, ["show", `${rev}:gate/external.json`]);
  if (result.status === 0) {
    try {
      return { manifest: parseManifest(result.stdout ?? "") };
    } catch {
      return { error: "external baseline" };
    }
  }
  const detail = `${result.stderr ?? ""}\n${result.stdout ?? ""}`;
  if (detail.includes("does not exist in '") || detail.includes("exists on disk, but not in '")) {
    return { manifest: [] };
  }
  return { error: "external baseline" };
}

/**
 * Remove only the delivery directory this process created and still owns.
 * The pinned root/id/in identities and the exact file inventory are re-checked
 * before any permission change or unlink. A failed creation, a replaced inode,
 * or an unexpected file refuses path cleanup.
 * @returns {boolean}
 */
export function releaseDelivery(repo, id) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(id ?? ""))) return false;
  const ledger = deliveryLedger.get(deliveryKey(repo, id));
  if (!ledger) return false;
  const root = identityOf(ledger.root.path);
  const idDir = identityOf(ledger.idDir.path);
  const inDir = identityOf(ledger.inDir.path);
  if (!root?.dir || !sameIdentity(root, ledger.root)) return false;
  if (!idDir?.dir || !sameIdentity(idDir, ledger.idDir)) return false;
  if (!inDir?.dir || !sameIdentity(inDir, ledger.inDir)) return false;
  const file = identityOf(ledger.file.path);
  if (!file?.file || !sameIdentity(file, ledger.file)) return false;
  let names;
  try {
    names = readdirSync(ledger.inDir.path);
  } catch {
    return false;
  }
  if (names.length !== ledger.inventory.length) return false;
  if ([...names].sort().join("\0") !== [...ledger.inventory].sort().join("\0")) return false;
  // Refuse when the id directory gained an unregistered sibling. Never use a
  // broad recursive delete that would remove pre-existing neighbours.
  let idNames;
  try {
    idNames = readdirSync(ledger.idDir.path);
  } catch {
    return false;
  }
  if (idNames.length !== 1 || idNames[0] !== "in") return false;
  // 0555 protected the recording during the run. The owner can now unlock the
  // exact directories it pinned above, then unlink/rmdir only registered entries.
  try { chmodSync(ledger.idDir.path, 0o755); } catch { return false; }
  try { chmodSync(ledger.inDir.path, 0o755); } catch { return false; }
  try { chmodSync(ledger.file.path, 0o644); } catch { return false; }
  try { unlinkSync(ledger.file.path); } catch { return false; }
  try { rmdirSync(ledger.inDir.path); } catch { return false; }
  try { rmdirSync(ledger.idDir.path); } catch { return false; }
  deliveryLedger.delete(deliveryKey(repo, id));
  return true;
}

function isolateCheckout(repo, sha, formal = false, base = "") {
  const inside = git(repo, ["rev-parse", "--is-inside-work-tree"]);
  const isGit = inside.status === 0 && (inside.stdout ?? "").trim() === "true";
  // Unit doubles are plain directories. Formal CLI never uses that fallback.
  if (!isGit) return formal ? { error: "external baseline: not a git repository" } : { cwd: repo };
  if (!/^[0-9a-f]{40}$/.test(sha)) return { error: "external sha unresolved" };
  const probe = git(repo, ["cat-file", "-e", `${sha}^{commit}`]);
  if (probe.status !== 0) return { error: "external sha unresolved" };
  const rev = /^[0-9a-f]{40}$/.test(base) ? base : "main";
  const diff = git(repo, ["diff", "--name-only", rev, sha]);
  if (diff.status !== 0) return { error: "external diff failed" };
  const dest = mkdtempSync(join(tmpdir(), "c1-ext-"));
  const cloned = git(repo, ["clone", "--shared", "--no-checkout", repo, dest]);
  if (cloned.status !== 0) {
    rmSync(dest, { recursive: true, force: true });
    return { error: "external checkout failed" };
  }
  const checked = git(dest, ["checkout", "--detach", sha]);
  if (checked.status !== 0) {
    rmSync(dest, { recursive: true, force: true });
    return { error: "external checkout failed" };
  }
  // cimedic-external must be able to traverse the checkout. 0700 from mkdtemp cannot.
  chmodSync(dest, 0o755);
  return {
    cwd: dest,
    cleanup() {
      try {
        chmodSync(dest, 0o755);
        rmSync(dest, { recursive: true, force: true });
      } catch { /* the checkout outlived the run */ }
    },
  };
}

/**
 * @param {Record<string, unknown>} input
 * @param {string} scenario
 */
function approvedRow(input, scenario) {
  if (Boolean(input.surfaceApproved)) return findRow(input.candidateManifest, scenario);
  return findRow(input.mainManifest, scenario);
}

function findRow(rows, scenario) {
  if (!Array.isArray(rows)) return undefined;
  return rows.find((row) => row && row.scenario === scenario);
}

/**
 * @param {string[]} argv
 * @param {{ input: string, env: Record<string, string>, timeoutMs: number }} opts
 */
/**
 * A named fifo the child inherits on fd 3. The runner keeps the read end and
 * drops its write end after the entry exits. EOF means no descendant still
 * holds the write end. A missing pipe is not an empty scope.
 */
function custodyPipe() {
  const dir = gateRoot();
  try {
    if (!ancestorsReal(dir) || !ensureRealDir(dir)) return null;
    const path = join(dir, `custody-${randomBytes(8).toString("hex")}.fifo`);
    const made = spawnSync("/usr/bin/mkfifo", ["-m", "0600", path], { encoding: "utf8" });
    if (made.status !== 0) return null;
    const readFd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const writeFd = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
    return { path, readFd, writeFd };
  } catch {
    return null;
  }
}

/** True only when a non-blocking read sees EOF. EAGAIN means a holder remains. */
function holdersGone(readFd) {
  const buf = Buffer.alloc(1);
  try {
    return readSync(readFd, buf, 0, 1, null) === 0;
  } catch {
    return false;
  }
}

function fixedEntry(argv) {
  return Array.isArray(argv) && argv.some((arg) => typeof arg === "string" && arg.endsWith(`${sep}external-exec.mjs`));
}

function stampPayload(input) {
  let payload = {};
  try {
    const parsed = JSON.parse(input);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
  } catch { /* the entry rejects a payload that is not an object */ }
  const nonce = randomBytes(16).toString("hex");
  payload.nonce = nonce;
  payload.ledgerRoot = gateRoot();
  provisionLedger(payload.marker);
  if (typeof payload.callerUid !== "number") {
    payload.callerUid = typeof process.getuid === "function" ? process.getuid() : -1;
  }
  return { input: JSON.stringify(payload), nonce };
}

function parseHandshake(stdout, nonce) {
  if (typeof stdout !== "string" || nonce.length === 0) return null;
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || parsed.nonce !== nonce || typeof parsed.scope_empty !== "boolean") continue;
      return parsed;
    } catch { /* candidate text is not a handshake */ }
  }
  return null;
}

function unproven(result) {
  return {
    status: typeof result?.status === "number" ? result.status : null,
    signal: result?.signal ?? null,
    stdout: "",
    stderr: typeof result?.stderr === "string" ? result.stderr : "",
    timedOut: Boolean(result?.error && result.error.code === "ETIMEDOUT"),
    groupAlive: true,
    scope_empty: false,
    scope: false,
    pid: result?.pid,
  };
}

export function defaultExternalSpawn(argv, opts) {
  if (fixedEntry(argv)) return spawnEntry(argv, opts);
  return spawnRaw(argv, opts);
}

/**
 * Supervisor-side process scan. A failed scan is never an empty scope. The
 * parent and uid columns let the supervisor walk the run's subtree instead of
 * depending on the candidate's inherited marker.
 */
function supervisorProcesses() {
  // `listProcesses` retries a timed-out/denied ps once and then falls back to
  // libproc on Darwin. A failed scan is still no scope.
  const listed = listProcesses();
  if (!listed.ok) return { ok: false, rows: [] };
  return {
    ok: true,
    rows: listed.rows.map((row) => ({
      pid: row.pid,
      ppid: row.ppid,
      pgid: row.pgid,
      uid: row.uid,
      ruid: row.ruid,
      command: row.command,
    })),
  };
}

function descendantPids(rows, root) {
  if (!(root > 0)) return [];
  const kids = new Map();
  for (const row of rows) {
    const list = kids.get(row.ppid) ?? [];
    list.push(row.pid);
    kids.set(row.ppid, list);
  }
  const out = [];
  const stack = [...(kids.get(root) ?? [])];
  const seen = new Set();
  while (stack.length > 0) {
    const pid = stack.pop();
    if (pid === undefined || seen.has(pid) || pid === process.pid) continue;
    seen.add(pid);
    out.push(pid);
    for (const kid of kids.get(pid) ?? []) stack.push(kid);
  }
  return out;
}

/**
 * Signal one supervisor-visible pid only after its start_time/birth matches.
 * A mismatched or missing birth refuses the signal so a reused pid is never hit.
 * @param {number} pid
 * @param {string} signal
 * @param {string} [birth]
 * @returns {boolean}
 */
export function signalSupervisorPid(pid, signal, birth) {
  if (typeof birth === "string" && birth.length > 0) {
    return signalIfMatch(pid, birth, signal);
  }
  // Without a recorded birth the supervisor must not signal: PID reuse is open.
  return false;
}

function liveNonZombie(pid) {
  if (!(pid > 1)) return false;
  const info = processInspect(pid);
  return info.alive && !info.zombie;
}

/**
 * Supervisor-owned reap across the whole execution subtree. It walks the
 * parent chain from the reported roots, the marker argv, holders of the run
 * cwd, and holders of the scope inode. A scan or proof failure is `ok: false`;
 * the caller holds isolation and refuses the receipt. This runs on normal exit,
 * timeout, and cleanup, so all three use one boundary.
 * @param {{ marker?: string, cwd?: string, scopePath?: string, pids?: number[], deadlineMs?: number }} [input]
 * @returns {{ ok: boolean, remaining: number }}
 */
export function reapExternalRun(input = {}) {
  const marker = typeof input.marker === "string" ? input.marker : "";
  const cwd = typeof input.cwd === "string" && input.cwd.length > 0 ? input.cwd : undefined;
  const scopePath = typeof input.scopePath === "string" ? input.scopePath : "";
  const roots = (Array.isArray(input.pids) ? input.pids : []).filter((pid) => Number.isInteger(pid) && pid > 1);
  const token = marker.length > 0 ? `CIMEDIC_EXTERNAL_MARKER=${marker}` : "";
  const deadline = performance.now() + (typeof input.deadlineMs === "number" ? input.deadlineMs : 10_000);
  const startTimes = input.startTimes && typeof input.startTimes === "object" ? input.startTimes : {};
  const forceCross = new Set(
    (Array.isArray(input.forceCrossUidPids) ? input.forceCrossUidPids : [])
      .filter((pid) => Number.isInteger(pid) && pid > 1),
  );
  const signalHook = typeof input.signalHook === "function" ? input.signalHook : null;
  const cleanupHook = typeof input.privilegedCleanup === "function" ? input.privilegedCleanup : null;
  const mine = typeof process.getuid === "function" ? process.getuid() : -1;
  const targetUid = Number(input.targetUid);
  const crossUid = !isProvenSameUid(targetUid, mine);
  const cwdScan = typeof input.cwdHolders === "function" ? input.cwdHolders : cwdHolders;
  const scopeScan = typeof input.scopeFileHolders === "function" ? input.scopeFileHolders : scopeFileHolders;
  const births = new Map();
  for (const [key, value] of Object.entries(startTimes)) {
    const pid = Number(key);
    if (Number.isInteger(pid) && typeof value === "string" && value.length > 0) births.set(pid, value);
  }
  let needsPrivileged = false;
  const collect = (rows) => {
    const sameUid = new Set();
    const foreignUid = new Set(forceCross);
    for (const pid of roots) {
      if (pid !== process.pid && liveNonZombie(pid)) sameUid.add(pid);
      for (const child of descendantPids(rows, pid)) {
        if (liveNonZombie(child)) sameUid.add(child);
      }
    }
    if (token.length > 0) {
      for (const row of rows) {
        if (row.pid !== process.pid && row.command.includes(token) && liveNonZombie(row.pid)) {
          sameUid.add(row.pid);
        }
      }
    }
    if (cwd !== undefined) {
      const held = cwdScan(cwd, { crossUid });
      if (!held.ok) return { ok: false, sameUid, foreignUid };
      for (const pid of held.pids) if (pid !== process.pid && liveNonZombie(pid)) sameUid.add(pid);
    }
    if (scopePath.length > 0) {
      const held = scopeScan(scopePath, { crossUid });
      if (!held.ok) return { ok: false, sameUid, foreignUid };
      for (const pid of held.pids) if (pid !== process.pid && liveNonZombie(pid)) sameUid.add(pid);
    }
    if (Number.isInteger(targetUid) && targetUid >= 0 && targetUid !== mine) {
      // Cross-UID processes must be stopped by the privileged entry, never by
      // an unprivileged PM SIGKILL that returns EPERM and looks like success.
      for (const row of rows) {
        if (row.pid !== process.pid && (row.uid === targetUid || row.ruid === targetUid) && liveNonZombie(row.pid)) {
          foreignUid.add(row.pid);
        }
      }
    }
    return { ok: true, sameUid, foreignUid };
  };
  for (let pass = 0; pass < 8; pass += 1) {
    const listed = supervisorProcesses();
    if (!listed.ok) return { ok: false, remaining: -1 };
    const found = collect(listed.rows);
    if (!found.ok) return { ok: false, remaining: -1 };
    const { sameUid, foreignUid } = found;
    // Empty on the first complete scan: no signal round-trip needed.
    if (sameUid.size === 0 && foreignUid.size === 0) return { ok: true, remaining: 0 };
    for (const pid of sameUid) {
      if (foreignUid.has(pid)) continue;
      if (!births.has(pid)) {
        const info = processInspect(pid);
        if (info.birth) births.set(pid, info.birth);
      }
      const birth = births.get(pid);
      // A live process with no readable birth cannot be signaled safely; keep
      // isolation rather than guessing. A already-dead pid needs no signal.
      if (!birth) {
        needsPrivileged = true;
        continue;
      }
      try {
        if (signalHook) signalHook(pid, "SIGKILL", birth);
        else signalSupervisorPid(pid, "SIGKILL", birth);
      } catch (error) {
        if (error && typeof error === "object" && error.code === "EPERM") needsPrivileged = true;
      }
    }
    if (foreignUid.size > 0) needsPrivileged = true;
    if (needsPrivileged) {
      const cleaned = cleanupHook ? cleanupHook() : false;
      if (!cleaned) return { ok: false, remaining: foreignUid.size || sameUid.size || 1 };
      needsPrivileged = false;
    }
    // Re-enumerate the full scope. Vanishing of the first PID batch is not proof.
    const again = supervisorProcesses();
    if (!again.ok) return { ok: false, remaining: -1 };
    const verified = collect(again.rows);
    if (!verified.ok) return { ok: false, remaining: -1 };
    if (verified.sameUid.size === 0 && verified.foreignUid.size === 0) return { ok: true, remaining: 0 };
    if (performance.now() >= deadline) {
      return { ok: false, remaining: verified.sameUid.size + verified.foreignUid.size || 1 };
    }
    spawnSync("/bin/sleep", ["0.05"], { timeout: PROCESS_SCAN_TIMEOUT_MS });
  }
  return { ok: false, remaining: 1 };
}

/**
 * The supervisor's own fallback proof, used when fd 3 was stripped so the
 * custody pipe saw EOF from the supervisor rather than from the child. It looks
 * for the run marker, the reported child/pgid, and holders of the scope file.
 */
function supervisorScopeEmpty(marker, handshake, scopePath, targetUid) {
  const listed = supervisorProcesses();
  if (!listed.ok) return false;
  const token = marker.length > 0 ? `CIMEDIC_EXTERNAL_MARKER=${marker}` : "";
  if (token && listed.rows.some((row) => row.command.includes(token))) return false;
  for (const pid of [Number(handshake?.pid), Number(handshake?.pgid)]) {
    if (!(pid > 1)) continue;
    const info = processInspect(pid);
    if (info.unknown || (info.alive && !info.zombie)) return false;
  }
  const mine = typeof process.getuid === "function" ? process.getuid() : -1;
  const crossUid = !isProvenSameUid(targetUid, mine);
  const held = scopeFileHolders(scopePath, { crossUid });
  if (!held.ok || held.pids.length > 0) return false;
  return true;
}

function spawnEntry(argv, opts) {
  const stamped = stampPayload(typeof opts.input === "string" ? opts.input : "");
  let payload = {};
  try { payload = JSON.parse(stamped.input); } catch { payload = {}; }
  // A direct local entry invocation (no sudo and no explicit -u) runs as this
  // process, so an absent externalUid is proven same-uid. Any other shape
  // keeps the numeric target: -1/NaN stay unresolved and force the lsof proof.
  const mine = typeof process.getuid === "function" ? process.getuid() : -1;
  const directLocal = payload.externalUid === undefined && argv[0] !== "sudo" && !argv.includes("-u");
  const targetUid = directLocal ? mine : Number(payload.externalUid);
  const ledgerFd = openLedgerFd(payload.marker);
  if (ledgerFd >= 0) {
    payload.ledgerFd = 4;
    stamped.input = JSON.stringify(payload);
  }
  const pipe = custodyPipe();
  if (pipe) {
    payload.custody = true;
    stamped.input = JSON.stringify(payload);
  }
  let result;
  try {
    result = spawnSync(argv[0], argv.slice(1), {
      input: stamped.input,
      env: opts.env,
      encoding: "utf8",
      timeout: opts.timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe", pipe ? pipe.writeFd : "ignore", ledgerFd >= 0 ? ledgerFd : "ignore"],
    });
  } catch (error) {
    result = { status: null, signal: null, stdout: "", stderr: "", error };
  } finally {
    if (ledgerFd >= 0) {
      try { closeSync(ledgerFd); } catch { /* already closed */ }
    }
  }
  if (pipe) {
    try { closeSync(pipe.writeFd); } catch { /* already closed */ }
  }
  const pipeEmpty = pipe ? holdersGone(pipe.readFd) : false;
  if (pipe) {
    try { closeSync(pipe.readFd); } catch { /* already closed */ }
    try { unlinkSync(pipe.path); } catch { /* the name is only a rendezvous */ }
  }
  const killed = Boolean(result?.signal) || Boolean(result?.error && result.error.code === "ETIMEDOUT");
  const handshake = parseHandshake(result?.stdout, stamped.nonce);
  if (killed || !handshake) {
    // The entry-side cleanup and the supervisor scan are independent proofs.
    // A failed cleanup must not skip the supervisor reap: under load the first
    // scan can lose a descendant that detached after it looked.
    const cleanedByEntry = invokeCleanup(argv, stamped.input);
    const reaped = reapExternalRun({
      marker: payload.marker,
      cwd: payload.cwd,
      scopePath: payload.scopePath,
      targetUid,
      pids: [result?.pid],
    });
    const cleaned = cleanedByEntry && reaped.ok;
    const failed = unproven(result);
    if (!cleaned) {
      failed.scope_empty = false;
      failed.groupAlive = true;
    }
    if (ledgerFd >= 0) {
      failed.ledger = "inherited";
      failed.uid = typeof process.getuid === "function" ? process.getuid() : -1;
    }
    return failed;
  }
  // Wait status is the only exit evidence. A handshake exit that disagrees is
  // not a pass, a fail, or a clean scope.
  const status = typeof result?.status === "number" ? result.status : null;
  const agreed = typeof handshake.exitCode === "number" && handshake.exitCode === status;
  const marker = markerOf(stamped.input);
  const scopePath = typeof payload.scopePath === "string" ? payload.scopePath : "";
  // A child that never held fd 3 cannot prove the scope by pipe EOF: the EOF is
  // the supervisor closing its own write end. The supervisor then scans the
  // process table and the scope file itself.
  const custodyProof = handshake.custody === true
    ? pipeEmpty
    : supervisorScopeEmpty(marker, handshake, scopePath, targetUid);
  // The supervisor keeps its own boundary: even a well-formed handshake is
  // accepted only after the run subtree, cwd, and scope inode are empty.
  const supervisorEmpty = reapExternalRun({
    marker,
    cwd: payload.cwd,
    scopePath,
    targetUid,
    pids: [Number(handshake.pid), Number(result?.pid)],
    // The entry already waited; allow one bounded retry/fallback scan round
    // before treating the supervisor proof as failed.
    deadlineMs: 15_000,
  }).ok;
  const empty = agreed && custodyProof && supervisorEmpty && handshake.scope_empty === true && handshake.groupAlive !== true && ledgerQuiet(marker);
  return {
    status,
    signal: result?.signal ?? null,
    stdout: agreed ? redactExternal(typeof handshake.stdout === "string" ? handshake.stdout : "") : "",
    stderr: agreed ? redactExternal(typeof handshake.stderr === "string" ? handshake.stderr : "") : "",
    timedOut: status === 124,
    groupAlive: !empty,
    scope_empty: empty,
    // The entry confirmed it holds the scope file this run created.
    scope: holdsRecordedScope(handshake.scope, stamped.input),
    uid: typeof handshake.uid === "number" ? handshake.uid : -1,
    ledger: ledgerFd >= 0 || handshake.ledger === "inherited" ? "inherited" : undefined,
    pid: result?.pid,
  };
}

/**
 * True when the entry reported the same inode the runner recorded for this run.
 * A path match alone is not a handoff: the file could have been replaced.
 */
function holdsRecordedScope(reported, rawInput) {
  if (!reported || reported.open !== true) return false;
  const dev = Number(reported.dev);
  const ino = Number(reported.ino);
  if (!Number.isInteger(dev) || !Number.isInteger(ino)) return false;
  let payload = {};
  try { payload = JSON.parse(rawInput); } catch { return false; }
  const wantDev = Number(payload?.scopeDev);
  const wantIno = Number(payload?.scopeIno);
  if (!Number.isInteger(wantDev) || !Number.isInteger(wantIno)) return false;
  return dev === wantDev && ino === wantIno;
}

function cleanupArgv(argv) {
  const entry = argv.find((arg) => typeof arg === "string" && arg.endsWith(`${sep}external-exec.mjs`));
  if (typeof entry !== "string") return null;
  return [...argv.slice(0, argv.indexOf(entry)), entry, "--cleanup"];
}

function invokeCleanup(argv, rawInput) {
  const cleanup = cleanupArgv(argv);
  if (!cleanup) return false;
  let marker = "";
  let cwd;
  let scopePath = "";
  let ledgerRoot = "";
  try {
    const parsed = JSON.parse(rawInput);
    if (typeof parsed.marker === "string") marker = parsed.marker;
    if (typeof parsed.cwd === "string") cwd = parsed.cwd;
    if (typeof parsed.scopePath === "string") scopePath = parsed.scopePath;
    if (typeof parsed.ledgerRoot === "string") ledgerRoot = parsed.ledgerRoot;
  } catch { /* a killed entry may still have left a cwd full of children */ }
  const payload = { marker, cwd, scopePath, ledgerRoot };
  const ledgerFd = openLedgerFd(marker);
  if (ledgerFd >= 0) payload.ledgerFd = 4;
  let ran;
  try {
    ran = spawnSync(cleanup[0], cleanup.slice(1), {
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 8_000,
      maxBuffer: 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe", "ignore", ledgerFd >= 0 ? ledgerFd : "ignore"],
    });
  } finally {
    if (ledgerFd >= 0) {
      try { closeSync(ledgerFd); } catch { /* already closed */ }
    }
  }
  return ran.status === 0;
}

function spawnRaw(argv, opts) {
  const pipe = custodyPipe();
  let result;
  try {
    result = spawnSync(argv[0], argv.slice(1), {
      input: opts.input,
      env: opts.env,
      encoding: "utf8",
      timeout: opts.timeoutMs,
      detached: true,
      killSignal: "SIGKILL",
      stdio: pipe ? ["pipe", "pipe", "pipe", pipe.writeFd] : "pipe",
    });
  } catch (error) {
    result = { status: null, signal: null, stdout: "", stderr: "", error };
  } finally {
    if (pipe) {
      try { closeSync(pipe.writeFd); } catch { /* already closed */ }
    }
  }
  const empty = pipe ? holdersGone(pipe.readFd) : false;
  if (pipe) {
    try { closeSync(pipe.readFd); } catch { /* already closed */ }
    try { unlinkSync(pipe.path); } catch { /* the name is only a rendezvous */ }
  }
  const gone = reapGroup(result?.pid);
  const proven = empty && gone;
  return {
    status: typeof result?.status === "number" ? result.status : null,
    signal: result?.signal ?? null,
    stdout: result?.stdout ?? "",
    stderr: result?.stderr ?? "",
    timedOut: Boolean(result?.error && result.error.code === "ETIMEDOUT"),
    groupAlive: !proven,
    scope_empty: proven,
    pid: result?.pid,
  };
}

function groupGone(pid) {
  if (!pid) return true;
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return Boolean(error && error.code === "ESRCH");
  }
}

function reapGroup(pid) {
  if (!pid) return true;
  try { process.kill(-pid, "SIGKILL"); } catch { /* the group is already gone */ }
  const started = Date.now();
  while (!groupGone(pid) && Date.now() - started < 2000) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  return groupGone(pid);
}
