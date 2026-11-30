// Delay injected into off-loop filesystem and lock work. Read at send time so a
// long-lived worker or child sees the value for this call, not the value at
// spawn. This is not a CIMEDIC_* key: config rejects unknown ones (R21-01).

/** Milliseconds to busy-wait inside the off-loop helper. Zero when unset or outside tests. */
export function offloopStallMs(): number {
  // Test stall channel, read per call. Not a CIMEDIC_* key: config rejects those.
  // Production ignores the switch so a deployed process cannot be stalled by it (R22-07).
  // eslint-disable-next-line no-restricted-properties
  if (process.env["NODE_ENV"] !== "test") return 0;
  // eslint-disable-next-line no-restricted-properties
  const raw = Number(process.env["C2_OFFLOOP_STALL_MS"]);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(raw, 10_000);
}

/** When set, the off-loop temp write reports a short write and the caller cleans up. Ignored outside tests. */
export function offloopShortWrite(): boolean {
  // Test short-write channel, read per call. Not a CIMEDIC_* key.
  // The temp bytes are written in the helper, so a parent binding hook never sees them (R8-04, R22-01).
  // eslint-disable-next-line no-restricted-properties
  if (process.env["NODE_ENV"] !== "test") return false;
  // eslint-disable-next-line no-restricted-properties
  return process.env["C2_OFFLOOP_SHORT"] === "1";
}

/** Milliseconds the unlink helper busy-waits after it has matched the leaf. Zero outside tests. */
export function offloopUnlinkStallMs(): number {
  // Test-only unlink overlap. Not a CIMEDIC_* key, and not the general stall:
  // the lock helper must stay responsive while GC is deleting (R23-05).
  // eslint-disable-next-line no-restricted-properties
  if (process.env["NODE_ENV"] !== "test") return 0;
  // eslint-disable-next-line no-restricted-properties
  const raw = Number(process.env["C2_OFFLOOP_UNLINK_STALL_MS"]);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(raw, 10_000);
}

/** When set, the lock helper accepts the request and never replies. Ignored outside tests. */
export function offloopHang(): boolean {
  // Test hang channel, read per call. Not a CIMEDIC_* key.
  // eslint-disable-next-line no-restricted-properties
  if (process.env["NODE_ENV"] !== "test") return false;
  // eslint-disable-next-line no-restricted-properties
  return process.env["C2_OFFLOOP_HANG"] === "1";
}

/** Milliseconds the anchored read helper busy-waits after reading and before it replies (R29-03). */
export function offloopReadStallMs(): number {
  // Test-only, so a read cleanup/ack can be parked while the deadline fires.
  // eslint-disable-next-line no-restricted-properties
  if (process.env["NODE_ENV"] !== "test") return 0;
  // eslint-disable-next-line no-restricted-properties
  const raw = Number(process.env["C2_OFFLOOP_READ_STALL_MS"]);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(raw, 10_000);
}

/** Milliseconds the anchored sweep helper busy-waits around its recursive remove (R29-02). */
export function offloopSweepStallMs(): number {
  // Test-only, injected into the sweep syscall so the host loop can be observed.
  // eslint-disable-next-line no-restricted-properties
  if (process.env["NODE_ENV"] !== "test") return 0;
  // eslint-disable-next-line no-restricted-properties
  const raw = Number(process.env["C2_OFFLOOP_SWEEP_STALL_MS"]);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(raw, 10_000);
}

/** Fixed `.rd-*` name for the creation-collision regression (R29-01). Test-only. */
export function offloopRdFixed(): string | undefined {
  // eslint-disable-next-line no-restricted-properties
  if (process.env["NODE_ENV"] !== "test") return undefined;
  // eslint-disable-next-line no-restricted-properties
  const raw = process.env["C2_OFFLOOP_RD_FIXED"];
  if (typeof raw !== "string" || !/^\.rd-[A-Za-z0-9_-]+$/.test(raw)) return undefined;
  return raw;
}

/** Fault channels for the shared stat probe used by generation checks (R29-01). */
export function offloopStatFaults(): { fstat: boolean; lstat: boolean } {
  // eslint-disable-next-line no-restricted-properties
  if (process.env["NODE_ENV"] !== "test") return { fstat: false, lstat: false };
  return {
    // eslint-disable-next-line no-restricted-properties
    fstat: process.env["C2_OFFLOOP_READ_FSTAT_FAIL"] === "1",
    // eslint-disable-next-line no-restricted-properties
    lstat: process.env["C2_OFFLOOP_READ_LSTAT_FAIL"] === "1",
  };
}

/**
 * Read/sweep fault channels. They are read only in explicit test mode and
 * travel to the helper in its request message, so a production host never
 * forwards a stale switch and never has to widen the child environment
 * (R30-05).
 */
export function offloopReadFaults(): {
  asDir: boolean;
  failOpen: string | undefined;
  failRead: string | undefined;
  fstatFail: boolean;
  lstatFail: boolean;
  short: boolean;
} {
  // eslint-disable-next-line no-restricted-properties
  if (process.env["NODE_ENV"] !== "test") {
    return { asDir: false, failOpen: undefined, failRead: undefined, fstatFail: false, lstatFail: false, short: false };
  }
  // eslint-disable-next-line no-restricted-properties
  const failOpen = process.env["C2_OFFLOOP_READ_FAIL_OPEN"];
  // eslint-disable-next-line no-restricted-properties
  const failRead = process.env["C2_OFFLOOP_READ_FAIL_READ"];
  return {
    // eslint-disable-next-line no-restricted-properties
    asDir: process.env["C2_OFFLOOP_READ_AS_DIR"] === "1",
    failOpen: typeof failOpen === "string" && failOpen.length > 0 ? failOpen : undefined,
    failRead: typeof failRead === "string" && failRead.length > 0 ? failRead : undefined,
    // eslint-disable-next-line no-restricted-properties
    fstatFail: process.env["C2_OFFLOOP_READ_FSTAT_FAIL"] === "1",
    // eslint-disable-next-line no-restricted-properties
    lstatFail: process.env["C2_OFFLOOP_READ_LSTAT_FAIL"] === "1",
    // eslint-disable-next-line no-restricted-properties
    short: process.env["C2_OFFLOOP_READ_SHORT"] === "1",
  };
}
