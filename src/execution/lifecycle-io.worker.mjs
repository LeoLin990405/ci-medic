// R21-01 (A1 Imp #1 / A2 #3) + R22-02: offload the lifecycle log write(2) + fsync(2) off the supervisor
// thread. The kernel-pinned directory walk (mkdir / O_NOFOLLOW chain / identity verify) stays on the main
// thread: worker threads cannot process.chdir() (ERR_WORKER_UNSUPPORTED_OPERATION) and macOS exposes no
// dirfd-relative open (/dev/fd/<dirfd>/<leaf> is ENOTDIR), so re-running pinned-fs.mjs here made EVERY
// R21-01 append fail silently. File descriptors are process-wide, so this worker only writes an fd the main
// thread already opened via openPinnedAppendFile(); the main thread also closes it again after the ack, because
// Node tracks opened descriptors per thread environment (a cross-thread close would warn). Every reply echoes
// the request id so an ack can never settle a stranger.
import fs from "node:fs";
import { parentPort } from "node:worker_threads";

function sleepMs(ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    // busy spin is acceptable inside the dedicated I/O worker only
  }
}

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

function ack(id, ok, error) {
  parentPort.postMessage(error === undefined ? { type: "ack", id, ok } : { type: "ack", id, ok, error });
}

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object" || msg.type !== "append") {
    ack(msg && typeof msg === "object" ? msg.id : null, false, "invalid message");
    return;
  }
  const { id, fd, lines } = msg;
  if (
    !Number.isInteger(fd) ||
    fd < 0 ||
    !Array.isArray(lines) ||
    !lines.every((line) => typeof line === "string")
  ) {
    ack(id, false, "missing append fields");
    return;
  }
  const delayMs =
    typeof msg.delayMs === "number" && Number.isFinite(msg.delayMs) && msg.delayMs > 0
      ? Math.floor(msg.delayMs)
      : 0;
  if (delayMs > 0) sleepMs(delayMs);
  try {
    for (const line of lines) writeAllSync(fd, line);
    if (msg.fsync === true) fs.fsyncSync(fd);
  } catch (err) {
    ack(id, false, err instanceof Error ? err.message : String(err));
    return;
  }
  ack(id, true);
});

parentPort.postMessage({ type: "ready" });
