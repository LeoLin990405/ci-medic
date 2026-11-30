// Pure sub-second process start identity helpers (R45, R45b, H-18 S9, C6 D-3, C6-TR-03b [same-tick-reuse]).
// Zero I/O, leaf domain module importable by both application/ and adapters/.

const SUBSECOND_INT_RE = /^\d{1,20}$/;
const SUBSECOND_DECIMAL_RE = /^\d+\.\d{1,9}$/;
const SUBSECOND_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,9}Z$/;

/**
 * Safely parses Linux `/proc/<pid>/stat` field 22 (`starttime` in kernel clock ticks since boot).
 * Handles arbitrary spaces and parentheses inside field 2 (`comm`) by locating the LAST `)`.
 */
export function parseProcStatStartTicks(statContent: string): string | null {
  if (!statContent) return null;
  const rparen = statContent.lastIndexOf(")");
  if (rparen === -1) return null;
  const tail = statContent.slice(rparen + 1).trim();
  if (!tail) return null;
  const fields = tail.split(/\s+/);
  // fields[0] is field 3 (state), so field 22 (starttime) is index 19.
  const ticks = fields[19];
  if (!ticks || !/^\d{1,20}$/.test(ticks)) return null;
  return ticks;
}

/**
 * Returns true iff the start-time token carries sub-second precision (e.g. Linux /proc/<pid>/stat
 * clock ticks, macOS proc_pidinfo microseconds, or fractional timestamp).
 * Coarse 1-second `ps lstart` strings (e.g. "Fri Nov 28 09:30:00 2026") and `"unavailable"` return false
 * so callers fail closed (`confirmedGone: false`, zero signals) when PID reuse cannot be distinguished.
 */
export function isSubsecondStartTime(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "unavailable") return false;
  return (
    SUBSECOND_INT_RE.test(trimmed) ||
    SUBSECOND_DECIMAL_RE.test(trimmed) ||
    SUBSECOND_ISO_RE.test(trimmed)
  );
}
