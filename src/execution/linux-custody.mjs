// Linux /proc identity-verified lineage custody scanner & descendant kill-error classifier
// (R14-02 / A1 C2, A2 #3 / C6-STOP-01/01b, C6-TR-03b/09a/10a, R44b①, R45b).
import fs from "node:fs";
import path from "node:path";

function isValidStartToken(tok) {
  return typeof tok === "string" && (/^\d{1,20}$/.test(tok) || /^\d{1,12}\.\d{6}$/.test(tok));
}

function isTransientProcessGoneErr(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  return code === "ENOENT" || code === "ESRCH";
}

export function isLinuxZombieState(state) {
  return state === "Z" || state === "X" || state === "x";
}

function parseStatLine(raw, pid) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const rp = raw.lastIndexOf(")");
  if (rp === -1) return null;
  const fields = raw.slice(rp + 1).trim().split(/\s+/);
  const state = fields[0] || "";
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const startTicks = fields[19] || "";
  if (!Number.isInteger(ppid) || !Number.isInteger(pgrp) || !isValidStartToken(startTicks)) {
    return null;
  }
  return { pid, ppid, pgid: pgrp, state, start_time: startTicks };
}

/**
 * Scan `<procRoot>` for live descendants of identity-verified `(pid, start_time)` seeds.
 * - Verifies exact `(pid, start_time)` of EVERY seed BEFORE walking its children (blocks recycled-PID misattribution!).
 * - Reads both `/proc/<pid>/stat` (ppid map) AND `/proc/<pid>/task/*\/children` for verified seeds.
 * - Marks `trackErr: true` (`ok: false`) on any non-ENOENT/non-ESRCH `/proc` read error so caller NEVER seals `drained`.
 */
export function scanLinuxDescendantsFromProcRoot(procRoot, seeds, opts) {
  const excludePids = opts && opts.excludePids instanceof Set ? opts.excludePids : new Set();
  const childrenByPpid = new Map();
  const statByPid = new Map();
  let trackErr = false;

  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return { ok: false, trackErr: true, entries: [] };
  }

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try {
      const raw = fs.readFileSync(path.join(procRoot, name, "stat"), "utf8");
      const st = parseStatLine(raw, pid);
      if (!st) continue;
      statByPid.set(pid, st);
      const arr = childrenByPpid.get(st.ppid);
      if (arr) arr.push(pid);
      else childrenByPpid.set(st.ppid, [pid]);
    } catch (err) {
      if (!isTransientProcessGoneErr(err)) {
        trackErr = true;
      }
    }
  }

  const readTaskChildren = (parentPid) => {
    const out = [];
    const taskRoot = path.join(procRoot, String(parentPid), "task");
    let tids;
    try {
      tids = fs.readdirSync(taskRoot);
    } catch (err) {
      if (!isTransientProcessGoneErr(err)) {
        trackErr = true;
      }
      return out;
    }
    for (const tid of tids) {
      if (!/^\d+$/.test(tid)) continue;
      try {
        const raw = fs.readFileSync(path.join(taskRoot, tid, "children"), "utf8").trim();
        if (!raw) continue;
        for (const tok of raw.split(/\s+/)) {
          const cpid = Number(tok);
          if (Number.isInteger(cpid) && cpid > 1) {
            out.push(cpid);
          }
        }
      } catch (err) {
        if (!isTransientProcessGoneErr(err)) {
          trackErr = true;
        }
      }
    }
    return out;
  };

  // Verify exact (pid, start_time) of EVERY seed BEFORE walking its children (R45b / A1 C2)!
  const queue = [];
  const seen = new Set();
  for (const seed of seeds || []) {
    if (!seed || !Number.isInteger(seed.pid) || seed.pid <= 1) continue;
    if (!isValidStartToken(seed.start_time)) continue;
    const liveSeed = statByPid.get(seed.pid);
    if (!liveSeed || liveSeed.start_time !== seed.start_time) {
      // Seed exited or PID was recycled by OS for an unrelated process: NEVER walk its children!
      continue;
    }
    if (!seen.has(seed.pid)) {
      seen.add(seed.pid);
      queue.push(seed.pid);
    }
  }

  const found = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    const kidSet = new Set(childrenByPpid.get(cur) || []);
    for (const tc of readTaskChildren(cur)) {
      kidSet.add(tc);
    }
    for (const k of kidSet) {
      if (seen.has(k)) continue;
      seen.add(k);
      const st = statByPid.get(k);
      if (!st) continue;
      queue.push(k);
      if (!excludePids.has(k)) {
        found.push({ pid: st.pid, pgid: st.pgid, start_time: st.start_time });
      }
    }
  }

  return { ok: !trackErr, trackErr, entries: found };
}

/**
 * Check whether any identity-verified tracked Linux descendant is still genuinely alive (non-zombie)
 * under `<procRoot>` (R16-02 / A2 Imp #1).
 * - Excludes already-exited zombies (`Z`/`X`/`x`) so `kill(pid, 0)` on a zombie never blocks drain.
 * - Excludes recycled PIDs whose `start_time` no longer matches `rec.start_time`.
 * - Fails closed (`true`) on unexpected non-ENOENT/non-ESRCH `/proc/<pid>/stat` read errors.
 */
export function hasAliveLinuxTrackedDescendantFromProcRoot(procRoot, trackedList, opts) {
  const excludePids = opts && opts.excludePids instanceof Set ? opts.excludePids : new Set();
  const isPidAliveKernel = opts && typeof opts.isPidAliveKernel === "function" ? opts.isPidAliveKernel : null;
  const realProc = procRoot === "/proc";

  for (const rec of trackedList || []) {
    if (!rec || !Number.isInteger(rec.pid) || rec.pid <= 1) continue;
    if (excludePids.has(rec.pid)) continue;
    if (realProc && isPidAliveKernel && !isPidAliveKernel(rec.pid)) {
      continue;
    }
    try {
      const raw = fs.readFileSync(path.join(procRoot, String(rec.pid), "stat"), "utf8");
      const st = parseStatLine(raw, rec.pid);
      if (!st) {
        return true;
      }
      if (isLinuxZombieState(st.state)) {
        continue;
      }
      if (st.start_time === rec.start_time) {
        return true;
      }
    } catch (err) {
      if (isTransientProcessGoneErr(err)) {
        continue;
      }
      if (!realProc || !isPidAliveKernel || isPidAliveKernel(rec.pid)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Classify a `process.kill(pid, "SIGKILL")` error on a verified-live descendant (R14-02 / A2 #3).
 * Non-ESRCH errors (e.g. EPERM) MUST return `{ confirmed: false }` whenever the process is still
 * alive with matching (or unverifiable) start_time!
 */
export function classifyDescendantKillError(err, pidStillAlive, liveStartMatchesOrUnknown) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ESRCH") {
    return { confirmed: true };
  }
  if (!pidStillAlive) {
    return { confirmed: true };
  }
  return { confirmed: !liveStartMatchesOrUnknown };
}
