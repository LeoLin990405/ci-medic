#!/usr/bin/env node
// Fixed privilege entry. sudoers may allow only this file. It does not read
// `<runner>/` and it does not decide PASS. This process exits with the
// candidate wait status (128+signal, or 124 on timeout). The handshake is
// bounded output and cleanup proof; a disagreeing exit code is not a result.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, statSync, writeSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { processInspect } from "./proc-identity.mjs";

// libuv reaps a direct child when "exit" fires. `ps` can still print "Z" until
// the kernel drops that row. Wait for exit, then a bounded stdio close, then
// re-check. This file stays pure ESM and identical to the staged entry.

function processState(pid) {
  const info = processInspect(pid);
  if (!info.alive || info.unknown) return "";
  return info.zombie ? "Z" : "S";
}

function waitUntilNotZombie(pid) {
  if (typeof pid !== "number" || pid <= 0) return;
  for (let i = 0; i < 25; i += 1) {
    const state = processState(pid);
    if (state === "" || !state.startsWith("Z")) return;
    spawnSync("/bin/sleep", ["0.02"]);
  }
}

async function awaitNotZombie(pid) {
  if (typeof pid !== "number" || pid <= 0) return;
  for (let i = 0; i < 25; i += 1) {
    const state = processState(pid);
    if (state === "" || !state.startsWith("Z")) return;
    await delay(20);
  }
}

function trackChild(child) {
  let exitSeen = child.exitCode !== null || child.signalCode !== null;
  const exitPromise = new Promise((resolve) => {
    if (exitSeen) {
      resolve();
      return;
    }
    const done = () => {
      exitSeen = true;
      resolve();
    };
    child.once("exit", done);
    child.once("error", done);
  });
  const closePromise = new Promise((resolve) => {
    child.once("close", () => resolve());
  });
  return { exitPromise, closePromise };
}

const LIBPROC = `
import ctypes, os, struct, json, sys
libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
me = os.getuid()
buf = ctypes.create_string_buffer(1024 * 1024)
got = libproc.proc_listpids(1, 0, buf, len(buf))
if got <= 0:
    sys.exit(1)
pids = [p for p in struct.unpack_from("<" + str(got // 4) + "i", buf) if p > 0]
info = ctypes.create_string_buffer(136)
rows = []
for pid in pids:
    n = libproc.proc_pidinfo(pid, 3, 0, info, 136)
    if n < 136:
        continue
    raw = info.raw
    uid = struct.unpack_from("<I", raw, 20)[0]
    ruid = struct.unpack_from("<I", raw, 28)[0]
    command = ""
    if uid == me or ruid == me:
        mib = (ctypes.c_int * 3)(1, 49, pid)
        sz = ctypes.c_size_t(0)
        if libc.sysctl(mib, 3, None, ctypes.byref(sz), None, 0) == 0 and 0 < sz.value < 1000000:
            blob = ctypes.create_string_buffer(sz.value)
            if libc.sysctl(mib, 3, blob, ctypes.byref(sz), None, 0) == 0:
                command = blob.raw[:sz.value].replace(bytes([0]), b" ").decode("utf-8", "replace")
    rows.append({
        "pid": pid,
        "pgid": struct.unpack_from("<I", raw, 100)[0],
        "uid": uid,
        "ruid": ruid,
        "ppid": struct.unpack_from("<I", raw, 16)[0],
        "command": command,
    })
sys.stdout.write(json.dumps(rows))
`;

/**
 * Processes visible to this user. `/bin/ps` is authoritative when it can run.
 * A sandbox that refuses to exec ps is not an empty scope; libproc supplies the
 * same fields. Any other ps failure stays unproven.
 * @returns {{ ok: boolean, rows: Array<{ pid: number, pgid: number, uid: number, ruid: number, ppid: number, command: string }> }}
 */
/** Bound every ps/lsof/python scan. A hung scan is never an empty scope. */
export const PROCESS_SCAN_TIMEOUT_MS = 15_000;

/**
 * @param {{ spawn?: typeof spawnSync, platform?: string }} [deps]
 * @returns {{ ok: boolean, rows: Array<{ pid: number, pgid: number, uid: number, ruid: number, ppid: number, command: string }> }}
 */
export function listProcesses(deps = {}) {
  const spawn = typeof deps.spawn === "function" ? deps.spawn : spawnSync;
  const platform = typeof deps.platform === "string" ? deps.platform : process.platform;
  // A timeout or a permissions refusal is a failed scan, not an empty scope.
  // Retry once, then fall back to the same-kernel libproc view on Darwin.
  let attempt = psAttempt(spawn);
  if (!attempt.ok && attempt.retryable) attempt = psAttempt(spawn);
  if (attempt.ok) return { ok: true, rows: attempt.rows };
  if (attempt.retryable && platform === "darwin") return listViaLibproc(spawn);
  return { ok: false, rows: [] };
}

function psAttempt(spawn) {
  let ps;
  try {
    ps = spawn("/bin/ps", [
      "-axeww", "-o", "pid=", "-o", "pgid=", "-o", "uid=", "-o", "ruid=", "-o", "ppid=", "-o", "command=",
    ], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: PROCESS_SCAN_TIMEOUT_MS });
  } catch {
    return { ok: false, rows: [], retryable: false };
  }
  if (!ps?.error && ps?.status === 0 && typeof ps?.stdout === "string") {
    return { ok: true, rows: parsePs(ps.stdout), retryable: false };
  }
  const code = ps?.error?.code;
  const timedOut = code === "ETIMEDOUT" || ps?.signal === "SIGTERM";
  const denied = code === "EPERM" || code === "EACCES";
  return { ok: false, rows: [], retryable: timedOut || denied };
}

function parsePs(stdout) {
  const rows = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*(.*)$/.exec(line);
    if (!match || match[1] === undefined) continue;
    rows.push({
      pid: Number(match[1]),
      pgid: Number(match[2]),
      uid: Number(match[3]),
      ruid: Number(match[4]),
      ppid: Number(match[5]),
      command: match[6] ?? "",
    });
  }
  return rows;
}

function listViaLibproc(spawn = spawnSync) {
  let result;
  try {
    result = spawn("/usr/bin/python3", ["-c", LIBPROC], {
      encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: PROCESS_SCAN_TIMEOUT_MS,
    });
  } catch {
    return { ok: false, rows: [] };
  }
  if (result?.error || result?.status !== 0 || typeof result?.stdout !== "string" || result.stdout.length === 0) {
    return { ok: false, rows: [] };
  }
  try {
    const rows = JSON.parse(result.stdout);
    if (!Array.isArray(rows)) return { ok: false, rows: [] };
    return { ok: true, rows };
  } catch {
    return { ok: false, rows: [] };
  }
}

/**
 * @param {{ argv?: string[], env?: Record<string, string>, cwd?: string, timeoutMs?: number, marker?: string, list?: () => Array<{ pid?: number, marker?: string }> }} payload
 * @param {typeof spawnSync} [spawn]
 * @param {(query: { marker: string, pid: number | undefined }) => { ok?: boolean, rows?: Array<{ pid?: number, marker?: string }> }} [scan]
 */
export function executePayload(payload, spawn, scan) {
  if (spawn !== undefined || scan !== undefined || typeof payload?.list === "function") {
    return executeInjected(payload, spawn ?? spawnSync, scan ?? scanProcesses);
  }
  return executeLive(payload);
}

function executeInjected(payload, spawn, scan) {
  const argv = payload?.argv;
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== "string") {
    return { status: 1, signal: null, timedOut: false, scope_empty: false, groupAlive: true };
  }
  const env = childEnv(payload);
  const marker = typeof payload.marker === "string" ? payload.marker : "";
  const result = spawn(argv[0], argv.slice(1), {
    env,
    cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
    timeout: typeof payload.timeoutMs === "number" ? payload.timeoutMs : undefined,
    stdio: workerStdio(payload),
    encoding: "utf8",
    detached: true,
  });
  const timedOut = Boolean(result?.error && result.error.code === "ETIMEDOUT");
  const signal = result?.signal ?? null;
  const pid = typeof result?.pid === "number" ? result.pid : undefined;
  sweepGroup(pid);
  const proof = proveScope(payload, scan, marker, pid);
  const status = typeof result?.status === "number" ? result.status : null;
  if (!proof.proven) return { status, signal, timedOut, scope_empty: false, groupAlive: true };
  return { status, signal, timedOut, scope_empty: !proof.alive, groupAlive: proof.alive };
}

async function executeLive(payload) {
  const argv = payload?.argv;
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== "string") {
    return { status: 1, signal: null, timedOut: false, scope_empty: false, groupAlive: true };
  }
  const env = childEnv(payload);
  const marker = typeof payload.marker === "string" ? payload.marker : "";
  const cwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
  const timeoutMs = typeof payload.timeoutMs === "number" ? payload.timeoutMs : 0;
  const scope = openRunScope(payload);
  if (!scope) return { status: 1, signal: null, timedOut: false, scope_empty: false, groupAlive: true };
  const ledger = openLedger(payload);
  if (marker.length > 0 && !ledger) {
    try { closeSync(scope.fd); } catch { /* already closed */ }
    return { status: 1, signal: null, timedOut: false, scope_empty: false, groupAlive: true };
  }
  let scopeFd = scope.fd;
  const candidateFd = candidateScopeFd(scope.path);
  const child = spawn(argv[0], argv.slice(1), {
    env,
    cwd,
    detached: true,
    stdio: candidateStdio(payload, candidateFd),
  });
  if (candidateFd >= 0) {
    try { closeSync(candidateFd); } catch { /* already closed */ }
  }
  const known = knownSecrets(payload);
  const stdout = collectStream(child.stdout, known);
  const stderr = collectStream(child.stderr, known);
  const childPid = typeof child.pid === "number" ? child.pid : 0;
  const tracked = trackChild(child);
  let childBirth = "";
  let poll = null;
  if (ledger && childPid > 0) {
    childBirth = recordLedgerPid(ledger, childPid);
    poll = setInterval(() => sampleLedger(ledger, childPid), 15);
    poll.unref?.();
  }
  let timedOut = false;
  try {
    if (timeoutMs > 0) {
      const which = await Promise.race([
        tracked.exitPromise.then(() => ({ kind: "exit" })),
        delay(timeoutMs).then(() => ({ kind: "timeout" })),
      ]);
      if (which.kind === "timeout") {
        timedOut = true;
        if (ledger) sampleLedger(ledger, childPid);
        // The ledger may be unavailable across sudo. Enumerate the live group,
        // descendants, and marker from this uid before killing it.
        const listed = listProcesses();
        if (listed.ok) {
          for (const pid of scopePids(listed.rows, payload, childPid, marker)) signalPid(pid, "SIGKILL");
        }
        for (const row of ledgerRows(ledger)) signalPid(row.pid, "SIGKILL", row.birth);
        signalPid(childPid, "SIGKILL", childBirth);
        await Promise.race([tracked.exitPromise, delay(300)]);
      }
    } else {
      await tracked.exitPromise;
    }
    await Promise.race([tracked.closePromise, delay(500)]);
    await awaitNotZombie(childPid);
  } finally {
    if (poll) clearInterval(poll);
    if (ledger && childPid > 0) sampleLedger(ledger, childPid);
    if (ledger) { try { closeSync(ledger.fd); } catch { /* already closed */ } }
  }
  const info = {
    status: typeof child.exitCode === "number" ? child.exitCode : null,
    signal: child.signalCode ?? null,
  };
  if (scopeFd >= 0) {
    try { closeSync(scopeFd); } catch { /* already closed */ }
    scopeFd = -1;
  }
  const empty = await proveLive(payload, childPid, marker, cwd);
  return {
    status: info.status,
    signal: info.signal,
    timedOut,
    scope_empty: empty,
    groupAlive: !empty,
    scope: heldScope(scope, payload),
    uid: typeof process.getuid === "function" ? process.getuid() : -1,
    pid: childPid,
    ledger: ledger?.inherited ? "inherited" : undefined,
    stdout: stdout(),
    stderr: stderr(),
  };
}

const STREAM_CAP = 250 * 1024;

function knownSecrets(payload) {
  if (!Array.isArray(payload?.knownSecrets)) return [];
  return payload.knownSecrets.filter((item) => typeof item === "string" && item.length > 0);
}

function isTokenChar(ch) {
  return typeof ch === "string" && ch.length === 1 && /[A-Za-z0-9_-]/.test(ch);
}

/**
 * Stream redactor for external output. A secret that crosses a chunk or the
 * byte cap is replaced before any capped byte is kept. Hold back only a
 * suffix that can still grow into sk-ant- or a known secret.
 */
function byteLen(text) {
  return Buffer.byteLength(text, "utf8");
}

function createOutputRedactor(known) {
  const secrets = known.filter((item) => item.length >= 4).sort((left, right) => right.length - left.length);
  const maxSecretByteLen = secrets.reduce((max, secret) => Math.max(max, byteLen(secret)), 0);
  const holdMax = maxSecretByteLen > 0 ? maxSecretByteLen - 1 : 0;
  let buf = "";
  let closed = false;
  const mark = "sk-ant-";

  function isKnownPrefix(suffix) {
    if (suffix.length === 0 || byteLen(suffix) > holdMax) return false;
    return secrets.some((secret) => suffix.length < secret.length && secret.startsWith(suffix));
  }

  function isPartial(suffix) {
    if (suffix.length === 0) return false;
    if (isKnownPrefix(suffix)) return true;
    if (byteLen(suffix) > 120) return false;
    if (mark.startsWith(suffix)) return true;
    return /^sk-ant-[A-Za-z0-9_-]{0,80}$/.test(suffix);
  }

  function suffixLen(text, pred, limit) {
    const max = Math.min(text.length, limit);
    for (let n = max; n >= 1; n -= 1) {
      if (pred(text.slice(text.length - n))) return n;
    }
    return 0;
  }

  function holdLen(text) {
    return suffixLen(text, isPartial, Math.max(holdMax, 120));
  }

  function withholdLen(text) {
    return suffixLen(text, isKnownPrefix, holdMax);
  }

  function findKnown(text) {
    let best = null;
    for (const secret of secrets) {
      const at = text.indexOf(secret);
      if (at < 0) continue;
      if (best === null || at < best.at || (at === best.at && secret.length > best.len)) {
        best = { at, len: secret.length, token: "[REDACTED:known_secret]" };
      }
    }
    return best;
  }

  function findAnthropic(text, eof) {
    let from = 0;
    while (from < text.length) {
      const at = text.indexOf(mark, from);
      if (at < 0) return null;
      let n = at + mark.length;
      while (n < text.length && isTokenChar(text[n])) n += 1;
      const count = n - (at + mark.length);
      const boundary = n < text.length ? !isTokenChar(text[n]) : eof;
      if (count >= 20 && boundary) return { at, len: n - at, token: "[REDACTED:secret]" };
      if (n === text.length && !eof) return null;
      from = at + 1;
    }
    return null;
  }

  function earliest(text, eof) {
    const knownHit = findKnown(text);
    const anthropic = findAnthropic(text, eof);
    if (!knownHit) return anthropic;
    if (!anthropic) return knownHit;
    if (anthropic.at < knownHit.at) return anthropic;
    if (knownHit.at < anthropic.at) return knownHit;
    return knownHit.len >= anthropic.len ? knownHit : anthropic;
  }

  function drain(eof) {
    let out = "";
    while (buf.length > 0) {
      const match = earliest(buf, eof);
      if (match && match.at === 0) {
        out += match.token;
        buf = buf.slice(match.len);
        continue;
      }
      if (match) {
        out += buf.slice(0, match.at);
        buf = buf.slice(match.at);
        continue;
      }
      const hold = eof ? withholdLen(buf) : holdLen(buf);
      out += buf.slice(0, buf.length - hold);
      buf = eof ? "" : buf.slice(buf.length - hold);
      break;
    }
    return out;
  }

  return {
    push(chunk) {
      if (closed || chunk.length === 0) return "";
      buf += chunk;
      return drain(false);
    },
    end() {
      if (closed) return "";
      closed = true;
      return drain(true);
    },
  };
}

function capRedacted(text, known) {
  const redactor = createOutputRedactor(known);
  const out = redactor.push(text) + redactor.end();
  const encoded = Buffer.from(out, "utf8");
  if (encoded.length <= STREAM_CAP) return dropTrailingSecretPrefix(out, known);
  let fit = STREAM_CAP;
  while (fit > 0 && (encoded[fit] & 0xc0) === 0x80) fit -= 1;
  return dropTrailingSecretPrefix(encoded.subarray(0, fit).toString("utf8"), known);
}

function dropTrailingSecretPrefix(text, known) {
  const secrets = known.filter((item) => typeof item === "string" && item.length >= 4);
  const maxSecretByteLen = secrets.reduce((max, secret) => Math.max(max, byteLen(secret)), 0);
  const limit = maxSecretByteLen > 0 ? maxSecretByteLen - 1 : 0;
  const max = Math.min(text.length, limit);
  for (let n = max; n >= 1; n -= 1) {
    const suffix = text.slice(text.length - n);
    if (secrets.some((secret) => suffix.length < secret.length && secret.startsWith(suffix))) {
      return text.slice(0, text.length - n);
    }
  }
  return text;
}

function collectStream(stream, known) {
  const redactor = createOutputRedactor(known);
  const parts = [];
  let bytes = 0;
  let finished = false;
  if (!stream) return () => "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    append(redactor.push(String(chunk)));
  });
  return () => {
    if (!finished) {
      finished = true;
      append(redactor.end());
    }
    return dropTrailingSecretPrefix(parts.join(""), known);
  };
  function append(piece) {
    if (piece.length === 0 || bytes >= STREAM_CAP) return;
    const room = STREAM_CAP - bytes;
    const encoded = Buffer.from(piece, "utf8");
    if (encoded.length <= room) {
      parts.push(piece);
      bytes += encoded.length;
      return;
    }
    let fit = room;
    while (fit > 0 && (encoded[fit] & 0xc0) === 0x80) fit -= 1;
    const fitted = dropTrailingSecretPrefix(encoded.subarray(0, fit).toString("utf8"), known);
    if (fitted.length > 0) parts.push(fitted);
    bytes = STREAM_CAP;
  }
}

function childEnv(payload) {
  const env = {};
  if (payload?.env && typeof payload.env === "object") {
    for (const [key, value] of Object.entries(payload.env)) {
      if (typeof value === "string") env[key] = value;
    }
  }
  const marker = typeof payload?.marker === "string" ? payload.marker : "";
  if (marker.length > 0) env.CIMEDIC_EXTERNAL_MARKER = marker;
  return env;
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function myUid() {
  return typeof process.getuid === "function" ? process.getuid() : -1;
}

/** True only when `targetUid` is resolved and equals `mine`. */
function isProvenSameUid(targetUid, mine) {
  return Number.isInteger(targetUid) && targetUid >= 0 && targetUid === mine;
}

/**
 * This entry runs AS the target user. Only an explicit, non-matching
 * `externalUid` (-1/NaN included) makes the caller a different user. An absent
 * uid is a direct local invocation and keeps the same-uid fast scans.
 * @param {Record<string, unknown>} [payload]
 */
export function otherUser(payload) {
  if (payload?.externalUid === undefined) return false;
  return !isProvenSameUid(Number(payload.externalUid), myUid());
}

let scopeSerial = 0;

function ledgerPathOf(payload) {
  const marker = typeof payload?.marker === "string" ? payload.marker.replace(/[^A-Za-z0-9._-]/g, "") : "";
  if (marker.length === 0) return "";
  const given = typeof payload?.ledgerRoot === "string" ? payload.ledgerRoot : "";
  const root = given.startsWith("/") && !given.includes("\0") && !given.includes("..")
    ? given
    : join(realpathSync("/tmp"), "cimedic-gate");
  return join(root, "ledgers", `${marker}.pids`);
}

function openLedger(payload) {
  const inherited = Number(payload?.ledgerFd);
  if (Number.isInteger(inherited) && inherited >= 0) {
    try {
      const st = fstatSync(inherited);
      if (st.isFile()) return { path: "", fd: inherited, pids: new Set(), rows: [], inherited: true, unavailable: false };
    } catch { /* a stamped fd that is already closed is not a ledger */ }
  }
  const path = ledgerPathOf(payload);
  if (path.length === 0) return null;
  // Across `sudo`, fd 4 is closed and the runner-private 0700 ledger is not
  // readable by the external uid. That is not a reason to refuse to start: the
  // entry tracks and reaps its own child, and the supervisor keeps the ledger.
  if (otherUser(payload)) {
    return { path, fd: -1, pids: new Set(), rows: [], inherited: false, unavailable: true };
  }
  // A runner-stamped ledgerRoot is opened only when that runner already created
  // the file. The candidate uid does not mkdir and does not O_CREAT. A direct
  // entry invocation (no ledgerRoot) still creates the default ledger so the
  // process-status tests can record descendants.
  const stamped = typeof payload?.ledgerRoot === "string" && payload.ledgerRoot.startsWith("/");
  try {
    if (!stamped) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const flags = constants.O_RDWR | constants.O_APPEND | (stamped ? 0 : constants.O_CREAT);
    const fd = openSync(path, flags, 0o600);
    return { path, fd, pids: new Set(), rows: [], inherited: false, unavailable: false };
  } catch {
    return { path, fd: -1, pids: new Set(), rows: [], inherited: false, unavailable: true };
  }
}

function ledgerRows(ledger) {
  if (!ledger) return [];
  if (Array.isArray(ledger.rows) && ledger.rows.length > 0) return ledger.rows;
  if (ledger.inherited) return Array.isArray(ledger.rows) ? ledger.rows : [];
  return readLedgerFile(ledger.path ?? "");
}

function recordLedgerPid(ledger, pid) {
  if (!ledger || ledger.fd < 0 || !(pid > 1) || pid === process.pid || ledger.pids.has(pid)) return "";
  const info = processInspect(pid);
  if (!info.birth || info.unknown || info.zombie) return "";
  try {
    writeSync(ledger.fd, `${pid} ${info.birth}\n`);
    fsyncSync(ledger.fd);
    ledger.pids.add(pid);
    if (!Array.isArray(ledger.rows)) ledger.rows = [];
    ledger.rows.push({ pid, birth: info.birth });
    return info.birth;
  } catch { /* a later sample retries a pid that was not recorded */ }
  return "";
}

function parseLedgerLine(line) {
  const parts = line.trim().split(/\s+/);
  const pid = Number(parts[0]);
  if (!(pid > 1) || pid === process.pid) return null;
  return { pid, birth: parts.slice(1).join(" ") };
}

function readLedgerFile(path) {
  if (!path) return [];
  try {
    const rows = [];
    const seen = new Set();
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const row = parseLedgerLine(line);
      if (!row || seen.has(row.pid)) continue;
      seen.add(row.pid);
      rows.push(row);
    }
    return rows;
  } catch {
    return [];
  }
}

function sampleLedger(ledger, rootPid) {
  recordLedgerPid(ledger, rootPid);
  const listed = listProcesses();
  if (!listed.ok) return;
  for (const pid of descendantPids(listed.rows, rootPid)) recordLedgerPid(ledger, pid);
}

/**
 * Ledger rows, or a state that says why they are unavailable. A permission
 * denial is never reported as an empty ledger; the caller must supply an
 * independent process-scope proof.
 * @returns {{ rows: Array<{pid:number,birth:string}>, unavailable: boolean, error: boolean }}
 */
function parseLedgerText(text) {
  const rows = [];
  const seen = new Set();
  for (const line of String(text).split("\n")) {
    const row = parseLedgerLine(line);
    if (!row || seen.has(row.pid)) continue;
    seen.add(row.pid);
    rows.push(row);
  }
  return rows;
}

function readLedgerPids(payload) {
  const inherited = Number(payload?.ledgerFd);
  const path = ledgerPathOf(payload);
  try {
    if (path.length > 0) return { rows: parseLedgerText(readFileSync(path, "utf8")), unavailable: false, error: false };
    if (Number.isInteger(inherited) && inherited >= 0) {
      const size = fstatSync(inherited).size;
      const buf = Buffer.alloc(size);
      readSync(inherited, buf, 0, size, 0);
      return { rows: parseLedgerText(buf.toString("utf8")), unavailable: false, error: false };
    }
    return { rows: [], unavailable: true, error: false };
  } catch (error) {
    // Across sudo the path is the runner-private 0700 directory. An inherited
    // fd is still a valid ledger and can be read from offset 0.
    if ((error?.code === "EACCES" || error?.code === "EPERM") && Number.isInteger(inherited) && inherited >= 0) {
      try {
        const size = fstatSync(inherited).size;
        const buf = Buffer.alloc(size);
        readSync(inherited, buf, 0, size, 0);
        return { rows: parseLedgerText(buf.toString("utf8")), unavailable: false, error: false };
      } catch {
        return { rows: [], unavailable: true, error: false };
      }
    }
    if (error?.code === "EACCES" || error?.code === "EPERM" || error?.code === "ENOENT") {
      return { rows: [], unavailable: true, error: false };
    }
    return { rows: [], unavailable: true, error: true };
  }
}

function pidAlive(pid, birth = "") {
  const info = processInspect(pid);
  if (info.unknown) return true;
  if (!info.alive || info.zombie) return false;
  if (birth && info.birth !== birth) return false;
  return true;
}

function rowStillOurs(row) {
  if (!row?.birth) return pidAlive(row?.pid);
  return pidAlive(row.pid, row.birth);
}

function scopePathOf(payload) {
  if (typeof payload?.scopePath === "string" && payload.scopePath.startsWith("/") && !payload.scopePath.includes("\0")) {
    return payload.scopePath;
  }
  const marker = typeof payload?.marker === "string" ? payload.marker.replace(/[^A-Za-z0-9._-]/g, "") : "";
  scopeSerial += 1;
  const name = marker.length > 0 ? marker : `anon-${process.pid}-${scopeSerial}`;
  try {
    return join(realpathSync("/tmp"), "cimedic-gate", "scopes", `${name}.scope`);
  } catch {
    return "";
  }
}

function openRunScope(payload) {
  const path = scopePathOf(payload);
  if (path.length === 0) return null;
  let fd;
  try {
    mkdirSync(dirname(path), { recursive: true });
    fd = openSync(path, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
    const st = fstatSync(fd);
    // Verify the open descriptor is the regular file this run created BEFORE
    // the candidate starts. A replaced inode or a non-file is refused here, so
    // the entry never launches against a scope the runner did not provision.
    if (!st.isFile()) { closeSync(fd); return null; }
    const wantDev = Number(payload?.scopeDev);
    const wantIno = Number(payload?.scopeIno);
    if (Number.isInteger(wantDev) && Number.isInteger(wantIno)
      && (st.dev !== wantDev || st.ino !== wantIno)) {
      closeSync(fd);
      return null;
    }
    return { path, fd, dev: st.dev, ino: st.ino };
  } catch {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
    return null;
  }
}

/**
 * The scope file this entry holds, as the runner recorded it. A different inode
 * means the file at that path is not the one the run created.
 */
function heldScope(scope, payload) {
  if (!scope) return null;
  const dev = Number(payload?.scopeDev);
  const ino = Number(payload?.scopeIno);
  if (!Number.isInteger(dev) || !Number.isInteger(ino) || scope.dev !== dev || scope.ino !== ino) return null;
  return { open: true, dev: scope.dev, ino: scope.ino };
}

export function scopeHolders(path, opts = {}) {
  if (typeof path !== "string" || path.length === 0) return { ok: true, pids: [] };
  let st;
  try {
    st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, pids: [] };
  } catch (error) {
    // A vanished scope file cannot be held. Any other lstat failure is unproven.
    if (error?.code === "ENOENT") return { ok: true, pids: [] };
    return { ok: false, pids: [] };
  }
  if (opts.crossUid !== true) {
    const platform = typeof opts.platform === "string" ? opts.platform : process.platform;
    const fast = platform === "darwin" ? darwinFdHolders(st.dev, st.ino) : linuxFdHolders(st.dev, st.ino, opts);
    if (fast) return fast;
  }
  const lsof = typeof opts.lsof === "function" ? opts.lsof : lsofScan;
  const result = lsof("fd", path);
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

export async function proveLive(payload, childPid, marker, cwd, deps = {}) {
  const crossUid = otherUser(payload);
  const list = typeof deps.listProcesses === "function" ? deps.listProcesses : listProcesses;
  const scanCwd = typeof deps.cwdHolders === "function" ? deps.cwdHolders : cwdHolders;
  const scanScope = typeof deps.scopeHolders === "function" ? deps.scopeHolders : scopeHolders;
  if (typeof marker === "string" && marker.length > 0) {
    const recorded = readLedgerPids(payload);
    if (recorded.error) return false;
    for (const row of recorded.rows) signalPid(row.pid, "SIGKILL", row.birth);
    if (recorded.rows.some((row) => rowStillOurs(row))) return false;
  }
  const first = list();
  if (!first.ok) return false;
  const seen = scopePids(first.rows, payload, childPid, marker);
  const extras = seen.filter((pid) => pid !== childPid);
  const held = cwd === undefined ? { ok: true, pids: [] } : scanCwd(cwd, { crossUid });
  if (!held.ok) return false;
  const cwdExtras = held.pids.filter((pid) => pid !== process.pid && pid !== childPid);
  const scope = scanScope(scopePathOf(payload), { crossUid });
  if (!scope.ok) return false;
  const scopeExtras = scope.pids.filter((pid) => pid !== process.pid && pid !== childPid);
  for (const pid of new Set([...seen, ...cwdExtras, ...scopeExtras])) signalPid(pid, "SIGKILL");
  waitUntilNotZombie(childPid);
  await delay(50);
  const second = list();
  if (!second.ok) return false;
  const remain = scopePids(second.rows, payload, childPid, marker).filter((pid) => pid !== process.pid);
  const heldAgain = cwd === undefined ? { ok: true, pids: [] } : scanCwd(cwd, { crossUid });
  if (!heldAgain.ok) return false;
  const cwdRemain = heldAgain.pids.filter((pid) => pid !== process.pid);
  const scopeAgain = scanScope(scopePathOf(payload), { crossUid });
  if (!scopeAgain.ok) return false;
  const scopeRemain = scopeAgain.pids.filter((pid) => pid !== process.pid);
  if (!groupGone(childPid) || remain.length > 0 || cwdRemain.length > 0 || scopeRemain.length > 0) return false;
  if (!otherUser(payload) && (extras.length > 0 || cwdExtras.length > 0 || scopeExtras.length > 0)) return false;
  return true;
}

function scopePids(rows, payload, childPid, marker) {
  // The scope file names this run. Do not signal every process of the external uid.
  void payload;
  const ids = new Set([
    ...descendantPids(rows, childPid),
    ...rows.filter((row) => childPid > 0 && row.pgid === childPid && row.pid !== process.pid).map((row) => row.pid),
    ...markedPids(rows, marker),
  ]);
  if (childPid > 0 && rows.some((row) => row.pid === childPid)) ids.add(childPid);
  ids.delete(process.pid);
  return [...ids];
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

function markedPids(rows, marker) {
  if (marker.length === 0) return [];
  const token = `CIMEDIC_EXTERNAL_MARKER=${marker}`;
  return rows
    .filter((row) => row.pid !== process.pid && typeof row.command === "string" && row.command.includes(token))
    .map((row) => row.pid);
}

/**
 * The runner cwd of one pid via libproc. The path lives in the first
 * proc_vnodepathinfo vnode path, after the 152-byte vnode_info header.
 */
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

/**
 * Open vnode descriptors matching `(dev, ino)`. proc_fdinfo is `<iI`
 * (fd, fdtype); PROX_FDTYPE_VNODE is 1. proc_vnode_fdinfo is 176 bytes and the
 * vinfo_stat at offset 24 starts with st_dev and st_ino.
 */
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
 * `/proc` cwd scan with injectable fs functions. Only ENOENT/ESRCH mean the
 * process exited mid-scan; any other error is unproven and returns null so the
 * caller falls back to lsof.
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
    if (path === real || path.startsWith(`${real}/`)) pids.push(pid);
  }
  return { ok: true, pids };
}

function darwinFdHolders(dev, ino) {
  return parsePidList(pythonScan(LIBPROC_FD, [String(dev), String(ino)]));
}

/**
 * `/proc/<pid>/fd` scan with injectable fs functions. An unreadable pid or fd
 * is not an empty scope: return null and let the privileged scan decide.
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
      if (path === real || path.startsWith(`${real}/`)) pids.push(current);
      current = 0;
    }
  }
  return { ok: true, pids };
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

function signalPid(pid, signal, expectedBirth) {
  const info = processInspect(pid);
  if (info.unknown || !info.alive || info.zombie || !info.birth) return false;
  if (expectedBirth !== undefined && info.birth !== expectedBirth) return false;
  try { process.kill(pid, signal); return true; } catch { return false; }
}

/**
 * List processes that expose `CIMEDIC_EXTERNAL_MARKER`. A failed `ps` is not an empty scope.
 * Kept for the injected scanner seam.
 * @returns {{ ok: boolean, rows?: Array<{ pid: number, marker: string }> }}
 */
export function scanProcesses() {
  const listed = listProcesses();
  if (!listed.ok) return { ok: false };
  const rows = [];
  for (const row of listed.rows) {
    const found = /(?:^|\s)CIMEDIC_EXTERNAL_MARKER=(\S+)/.exec(row.command);
    rows.push({ pid: row.pid, marker: found?.[1] ?? "" });
  }
  return { ok: true, rows };
}

function proveScope(payload, scan, marker, pid) {
  if (typeof payload.list === "function") {
    const listed = payload.list();
    if (!Array.isArray(listed)) return { proven: false, alive: true };
    return { proven: true, alive: markedAlive(listed, marker) };
  }
  if (typeof scan !== "function") return { proven: false, alive: true };
  const first = scan({ marker, pid });
  if (!first || first.ok !== true || !Array.isArray(first.rows)) return { proven: false, alive: true };
  for (const row of first.rows) {
    if (row && marker.length > 0 && row.marker === marker && typeof row.pid === "number") sweepGroup(row.pid);
  }
  const second = scan({ marker, pid });
  if (!second || second.ok !== true || !Array.isArray(second.rows)) return { proven: false, alive: true };
  return { proven: true, alive: markedAlive(second.rows, marker) };
}

function hasCustodyFd(payload) {
  if (payload?.custody !== true) return false;
  try { return fstatSync(3).isFIFO(); } catch { return false; }
}

function candidateScopeFd(path) {
  let fd = -1;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let next;
    try { next = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch { return -1; }
    if (fd >= 0) { try { closeSync(fd); } catch { /* already closed */ } }
    fd = next;
    if (fd >= 4) return fd;
  }
  if (fd >= 0) { try { closeSync(fd); } catch { /* already closed */ } }
  return -1;
}

function candidateStdio(payload, scopeFd) {
  // The candidate receives its own scope descriptor on fd 4 so a detached
  // descendant that leaves the cwd is still visible through the scope inode.
  const keep = typeof scopeFd === "number" && scopeFd >= 4;
  if (hasCustodyFd(payload)) return keep ? ["ignore", "pipe", "pipe", 3, scopeFd] : ["ignore", "pipe", "pipe", 3];
  return keep ? ["ignore", "pipe", "pipe", "ignore", scopeFd] : ["ignore", "pipe", "pipe"];
}

function workerStdio(payload) {
  if (hasCustodyFd(payload)) return ["inherit", "inherit", "inherit", 3];
  return "inherit";
}

function markedAlive(rows, marker) {
  return marker.length > 0 && rows.some((row) => row && row.marker === marker);
}

function sweepGroup(pid) {
  signalPid(pid ?? 0, "SIGTERM");
  signalPid(pid ?? 0, "SIGKILL");
  if (typeof pid === "number") waitUntilNotZombie(pid);
}

function nativeStatus(result) {
  if (result?.timedOut === true) return 124;
  if (typeof result?.signal === "string" && result.signal.length > 0) {
    const signum = osConstants.signals[result.signal];
    if (typeof signum === "number" && signum > 0) return 128 + signum;
  }
  if (typeof result?.status === "number") return result.status;
  return 1;
}

function handshake(payload, result) {
  const scope = result.scope && typeof result.scope === "object" ? result.scope : null;
  return {
    nonce: typeof payload.nonce === "string" ? payload.nonce : "",
    exitCode: result.status,
    signal: result.signal,
    timedOut: result.timedOut === true,
    scope_empty: result.scope_empty === true,
    groupAlive: result.groupAlive === true,
    scope: scope ? { open: scope.open === true, dev: Number(scope.dev), ino: Number(scope.ino) } : null,
    uid: typeof result.uid === "number" ? result.uid : -1,
    custody: hasCustodyFd(payload),
    pid: typeof result.pid === "number" ? result.pid : -1,
    pgid: typeof result.pid === "number" ? result.pid : -1,
    ...(result.ledger === "inherited" ? { ledger: "inherited" } : {}),
    stdout: capRedacted(typeof result.stdout === "string" ? result.stdout : "", knownSecrets(payload)),
    stderr: capRedacted(typeof result.stderr === "string" ? result.stderr : "", knownSecrets(payload)),
  };
}

function cleanupPids(marker, cwd, scopePath, crossUid) {
  const pids = new Set();
  const listed = listProcesses();
  if (!listed.ok) return { ok: false, pids };
  for (const pid of markedPids(listed.rows, marker)) pids.add(pid);
  if (cwd !== undefined) {
    const held = cwdHolders(cwd, { crossUid });
    if (!held.ok) return { ok: false, pids };
    for (const pid of held.pids) {
      if (pid !== process.pid) pids.add(pid);
    }
  }
  const scope = scopeHolders(scopePath, { crossUid });
  if (!scope.ok) return { ok: false, pids };
  for (const pid of scope.pids) {
    if (pid !== process.pid) pids.add(pid);
  }
  return { ok: true, pids };
}

async function cleanupPayload(payload) {
  const marker = typeof payload?.marker === "string" ? payload.marker : "";
  const cwd = typeof payload?.cwd === "string" ? payload.cwd : undefined;
  const scopePath = scopePathOf(payload);
  const crossUid = otherUser(payload);
  const ledgerPids = readLedgerPids(payload);
  if (ledgerPids.error) return false;
  for (const row of ledgerPids.rows) signalPid(row.pid, "SIGKILL", row.birth);
  if (ledgerPids.rows.length > 0) await delay(150);
  if (ledgerPids.rows.some((row) => rowStillOurs(row))) return false;
  for (let pass = 0; pass < 3; pass += 1) {
    const found = cleanupPids(marker, cwd, scopePath, crossUid);
    if (!found.ok) return false;
    if (found.pids.size === 0) return true;
    for (const pid of found.pids) signalPid(pid, "SIGKILL");
    await delay(100);
  }
  const again = cleanupPids(marker, cwd, scopePath, crossUid);
  return again.ok && again.pids.size === 0;
}

async function main() {
  if (process.argv.includes("--cleanup")) {
    let payload = {};
    try {
      payload = JSON.parse(readFileSync(0, "utf8"));
    } catch {
      process.exit(1);
    }
    const cleaned = await cleanupPayload(payload);
    process.exit(cleaned ? 0 : 1);
  }
  let payload = {};
  try {
    payload = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    process.exit(1);
  }
  const result = await executePayload(payload);
  const status = nativeStatus(result);
  writeSync(1, `${JSON.stringify(handshake(payload, { ...result, status }))}\n`);
  process.exit(status);
}

const entry = process.argv[1];
if (entry && isThisModule(entry)) {
  main().catch(() => process.exit(1));
}

function isThisModule(argvPath) {
  const loaded = import.meta.url;
  if (loaded === pathToFileURL(argvPath).href) return true;
  try { return loaded === pathToFileURL(realpathSync(argvPath)).href; } catch { return false; }
}
