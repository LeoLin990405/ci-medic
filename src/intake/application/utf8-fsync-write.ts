import { fstatSync, writeSync } from "node:fs";

export type WriteBufferSyncFn = (
  fd: number,
  buffer: Buffer,
  offset?: number,
  length?: number,
  position?: number | null,
) => number;

/** R23-03: strict UTF-8 byte loop before fsync/rename; optional hook for deterministic short-write injection. */
export function writeUtf8BufferFully(
  fd: number,
  content: string,
  doWrite: WriteBufferSyncFn = writeSync,
): void {
  const buf = Buffer.from(content, "utf8");
  let off = 0;
  while (off < buf.byteLength) {
    const n = doWrite(fd, buf, off, buf.byteLength - off, off);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error("short/zero write");
    }
    off += n;
  }
  const st = fstatSync(fd);
  if (st.size !== buf.byteLength) {
    throw new Error("short/zero write");
  }
}