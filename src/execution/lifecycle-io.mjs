// R21-01 (A1 Imp #1 / A2 #3) + R22-02: durable lifecycle log barrier for the supervisor (launcher.js).
//
// Why the kernel-pinned open lives on the main thread: pinned-fs.mjs resolves every path segment relative to
// a pinned dirfd through process.chdir(), which Node refuses inside worker threads
// (ERR_WORKER_UNSUPPORTED_OPERATION), and macOS offers no dirfd-relative open (/dev/fd/<dirfd>/<leaf> is
// ENOTDIR). R21-01 therefore re-ran the pinned walk inside the worker, where EVERY append failed silently.
// The main thread now performs ONE pinned open per flush, the worker thread only write(2)s + fsync(2)s that
// descriptor (fd numbers are shared by every thread of the process), and the main thread closes it again
// after the ack.
//
// Contract:
//   - enqueue() performs ZERO filesystem I/O, so it never blocks the Group B / escaped-descendant reclaim
//     loop. It only boots the I/O worker in parallel so thread startup never lands inside the flush bound.
//   - flush(maxWaitMs, syncRows) is the durable barrier and MUST only run AFTER Group B and every escaped
//     descendant are confirmed empty (it may delay the final exit frame, never a signal or a reap):
//       1. synchronous rows (R19-02 signal audit rows) are written first through the pinned fd and fsynced;
//       2. queued rows are written by the worker and the promise settles only after its id-matched ack;
//       3. when the worker never accepted the batch (boot failure, not ready within the bound, flush(0)),
//          the rows are written synchronously instead - never both, so no row can ever be duplicated;
//       4. every failure is reported through `ok: false`; rows are never dropped silently.
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { openPinnedAppendFile } from "./pinned-fs.mjs";

const LIFECYCLE_FILE_MODE = 0o600;

function writeAllSync(fd, text) {
  const buf = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) {
      throw new Error(`SHORT_WRITE: lifecycle append wrote zero bytes (fd=${fd}, offset=${offset})`);
    }
    offset += written;
  }
}

function closeQuietly(fd) {
  if (fd === null || fd === undefined) return;
  try {
    fs.closeSync(fd);
  } catch {
    // ignore close error
  }
}

function remainingMs(deadline) {
  return Math.max(0, deadline - performance.now());
}

/** Resolves true when `promise` settles before `deadline`, false when the deadline wins. */
function settledBefore(promise, deadline) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), remainingMs(deadline));
    promise.then(
      () => finish(true),
      () => finish(true),
    );
  });
}

function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

export function createLifecycleIoWriter(opts) {
  const workerScript = opts.workerScript;
  const delayMs = typeof opts.delayMs === "function" ? opts.delayMs : () => 0;
  /** FIFO of queued rows in event order; drained only by flush(). */
  const queue = [];
  let worker = null;
  /** "idle" (never started) -> "starting" -> "ready" | "failed" (terminal; synchronous fallback from then on). */
  let state = "idle";
  const readyWaiters = new Set();
  /** The single request the worker may be executing: { id, finish, settled }. */
  let inFlight = null;
  let nextId = 1;
  // R23-03 (A1 #2 / A2 #3): descriptors handed to the worker, keyed by request id. The worker thread
  // shares these process-wide fd numbers; the main thread MUST close one only after the worker acks
  // (even late) or terminates — never on an ack timeout while the worker may still write/fsync it.
  const pendingWorkerFds = new Map();

  function settleReadyWaiters(ok) {
    for (const waiter of Array.from(readyWaiters)) {
      readyWaiters.delete(waiter);
      waiter(ok);
    }
  }

  function failWorker() {
    if (state === "failed") return;
    state = "failed";
    settleReadyWaiters(false);
    if (inFlight) {
      const current = inFlight;
      inFlight = null;
      current.finish({ ok: false, error: "worker_failed" });
    }
    // R23-03: the worker is gone; release any descriptor it still owned so none leaks open.
    for (const fd of pendingWorkerFds.values()) closeQuietly(fd);
    pendingWorkerFds.clear();
  }

  function onWorkerMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ready") {
      if (state === "starting") state = "ready";
      settleReadyWaiters(true);
      return;
    }
    // R22-02: an ack only ever settles the request whose id it echoes (R21-01's per-request
    // `worker.on("message")` listeners let ANY reply resolve EVERY pending append).
    if (msg.type === "ack") {
      // R23-03: the worker has finished with this descriptor (write+fsync done or failed). Release it
      // now even if the request already timed out on the main thread (late ack) — never before the ack.
      const pendingFd = pendingWorkerFds.get(msg.id);
      if (pendingFd !== undefined) {
        pendingWorkerFds.delete(msg.id);
        closeQuietly(pendingFd);
      }
      if (inFlight !== null && msg.id === inFlight.id) {
        const current = inFlight;
        inFlight = null;
        current.finish({
          ok: msg.ok === true,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
    }
  }

  function ensureWorker() {
    if (state === "idle") {
      state = "starting";
      try {
        worker = new Worker(workerScript);
      } catch (err) {
        worker = null;
        state = "failed";
        return;
      }
      // The worker must never keep the supervisor alive on its own: launcher.js owns its lifetime.
      worker.unref();
      worker.on("message", onWorkerMessage);
      worker.on("error", failWorker);
      worker.on("exit", failWorker);
    }
  }

  function waitWorkerReady(deadline) {
    if (state === "ready") return Promise.resolve(true);
    ensureWorker();
    if (state === "failed") return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiter = (ok) => {
        readyWaiters.delete(waiter);
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => waiter(false), remainingMs(deadline));
      readyWaiters.add(waiter);
    });
  }

  function postToWorker(request, deadline) {
    let markSettled = () => {};
    const settled = new Promise((resolve) => {
      markSettled = resolve;
    });
    return new Promise((resolve) => {
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        // A later request may already own the slot; only release our own.
        if (inFlight !== null && inFlight.finish === finish) inFlight = null;
        markSettled();
        resolve(result);
      };
      const timer = setTimeout(() => finish({ ok: false, error: "ack_timeout" }), remainingMs(deadline));
      inFlight = { id: request.id, finish, settled };
      // R23-03: track the shared fd so it is closed only on the worker's ack/termination, never on timeout.
      pendingWorkerFds.set(request.id, request.fd);
      try {
        worker.postMessage(request);
      } catch (err) {
        pendingWorkerFds.delete(request.id);
        closeQuietly(request.fd);
        finish({ ok: false, error: errorText(err) });
      }
    });
  }

  function enqueue(item) {
    queue.push(item);
    ensureWorker();
  }

  function pending() {
    return queue.length;
  }

  async function flush(maxWaitMs, syncRows) {
    const bound = Number.isFinite(maxWaitMs) ? Math.max(0, maxWaitMs) : 0;
    const deadline = performance.now() + bound;
    const queued = queue.splice(0, queue.length);
    const synchronous = Array.isArray(syncRows) ? syncRows : [];
    let ok = true;
    let written = 0;
    let fallback = false;
    if (queued.length === 0 && synchronous.length === 0) {
      return { ok: true, written: 0, fallback: false };
    }

    // ONE pinned open per target, synchronous rows first, queued rows (event order) after them.
    const groups = new Map();
    const groupFor = (item) => {
      let group = groups.get(item.targetPath);
      if (!group) {
        group = { trustedRoot: item.trustedRoot, targetPath: item.targetPath, sync: [], deferred: [] };
        groups.set(item.targetPath, group);
      }
      return group;
    };
    for (const item of synchronous) groupFor(item).sync.push(item);
    for (const item of queued) groupFor(item).deferred.push(item);

    for (const group of groups.values()) {
      let fd = null;
      try {
        fd = openPinnedAppendFile(group.trustedRoot, group.targetPath, LIFECYCLE_FILE_MODE);
        if (group.sync.length > 0) {
          for (const item of group.sync) writeAllSync(fd, item.line);
          written += group.sync.length;
          // R19-02: signal audit evidence is durable on its own, before the off-thread batch is even posted.
          if (group.sync.some((item) => item.fsync === true)) fs.fsyncSync(fd);
        }
      } catch {
        ok = false;
        closeQuietly(fd);
        continue;
      }
      if (group.deferred.length === 0) {
        closeQuietly(fd);
        continue;
      }

      // Hand the descriptor over only when the worker is ready, idle and still inside the bound.
      const canPost =
        (await waitWorkerReady(deadline)) &&
        (inFlight === null || (await settledBefore(inFlight.settled, deadline))) &&
        performance.now() < deadline;
      if (canPost) {
        const result = await postToWorker(
          {
            type: "append",
            id: nextId,
            fd,
            lines: group.deferred.map((item) => item.line),
            fsync: group.deferred.some((item) => item.fsync === true),
            delayMs: delayMs(),
          },
          deadline,
        );
        nextId += 1;
        // From here the worker only writes + fsyncs the descriptor. R23-03: the fd close is owned by the
        // worker ack/termination path (pendingWorkerFds), so a timed-out batch never yanks the descriptor
        // out from under the still-active worker thread; a late ack (or worker exit) releases it.
        if (result.ok) written += group.deferred.length;
        else ok = false;
        continue;
      }

      // Synchronous durable fallback: the worker never accepted this batch, so no row can be written twice.
      fallback = true;
      try {
        for (const item of group.deferred) writeAllSync(fd, item.line);
        if (group.deferred.some((item) => item.fsync === true)) fs.fsyncSync(fd);
        written += group.deferred.length;
      } catch {
        ok = false;
      } finally {
        closeQuietly(fd);
      }
    }
    return { ok, written, fallback };
  }

  return { enqueue, pending, ensureWorker, flush };
}
