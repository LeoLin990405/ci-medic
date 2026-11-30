// Shared synchronous secret-coherence guard for the Pi and Scripted delivery frames.
// A credential published only through snapshotSync() — after the last async allValues()
// resolved, and with no version to compare — must still re-sanitize or refuse before
// Decision / onEvent / failure preview leaves the runtime.

import type { SecretProvider, SecretProviderSnapshot } from "../ports/ports.js";

export type SecretVersionSyncRead =
  | { ok: true; hasVersion: true; value: string | number }
  | { ok: true; hasVersion: false }
  | { ok: false };

export type FinalDeliveryCoherence =
  | { kind: "deliver" }
  | { kind: "resanitize"; values: readonly string[] }
  | { kind: "refuse" };

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function isConcreteSecretVersion(v: unknown): v is string | number {
  return (typeof v === "string" && v.length > 0) || (typeof v === "number" && Number.isFinite(v));
}

function sinkUnhandled(value: PromiseLike<unknown>): void {
  Promise.resolve(value).then(
    () => {},
    () => {},
  );
}

export function readSecretVersionSync(secrets: SecretProvider): SecretVersionSyncRead {
  try {
    const providerObj = secrets as unknown as {
      version?: unknown;
      epoch?: unknown;
      getVersion?: () => unknown;
    };
    if (typeof providerObj.getVersion === "function") {
      const v = providerObj.getVersion();
      if (isThenable(v)) {
        sinkUnhandled(v);
        return { ok: false };
      }
      // undefined/null is an absent version, not an unreadable one. A later concrete read is a promotion.
      if (v === undefined || v === null) return { ok: true, hasVersion: false };
      if (isConcreteSecretVersion(v)) return { ok: true, hasVersion: true, value: v };
      return { ok: false };
    }
    const rawVer = providerObj.version ?? providerObj.epoch;
    if (rawVer === undefined) return { ok: true, hasVersion: false };
    if (isConcreteSecretVersion(rawVer)) return { ok: true, hasVersion: true, value: rawVer };
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function readSnapshotSyncValues(
  secrets: SecretProvider,
): { status: "absent" } | { status: "error" } | { status: "ok"; values: readonly string[] } {
  try {
    const providerObj = secrets as unknown as { snapshotSync?: () => unknown };
    if (typeof providerObj.snapshotSync !== "function") return { status: "absent" };
    const raw = providerObj.snapshotSync();
    if (isThenable(raw)) {
      sinkUnhandled(raw);
      return { status: "error" };
    }
    if (
      !raw ||
      typeof raw !== "object" ||
      !Array.isArray((raw as { values?: unknown }).values) ||
      typeof (raw as { get?: unknown }).get !== "function"
    ) {
      return { status: "error" };
    }
    const values = (raw as SecretProviderSnapshot).values;
    for (const entry of values) {
      if (typeof entry !== "string") return { status: "error" };
    }
    return { status: "ok", values };
  } catch {
    return { status: "error" };
  }
}

const MAX_SNAPSHOT_VERSION_ATTEMPTS = 4;

function versionValue(read: SecretVersionSyncRead): string | number | undefined {
  return read.ok && read.hasVersion ? read.value : undefined;
}

/**
 * Strict value+type equality. `1` and `"1"` do not match. Absent (`null`/`undefined`) matches
 * only absent. Never coerce with `String()`.
 */
export function secretVersionsMatch(
  bound: string | number | null | undefined,
  live: string | number | null | undefined,
): boolean {
  const boundConcrete = isConcreteSecretVersion(bound);
  const liveConcrete = isConcreteSecretVersion(live);
  if (!boundConcrete || !liveConcrete) return !boundConcrete && !liveConcrete;
  return Object.is(bound, live);
}

/** True when the snapshot read rotated the synchronous version, or the after-read is unusable. */
function versionMovedDuringSnapshot(
  before: SecretVersionSyncRead,
  after: SecretVersionSyncRead,
): boolean {
  if (!before.ok || !after.ok) return true;
  return !secretVersionsMatch(versionValue(before), versionValue(after));
}

function hasSyncSnapshot(secrets: SecretProvider): boolean {
  return typeof (secrets as { snapshotSync?: unknown }).snapshotSync === "function";
}

type AllValuesProbe =
  | { kind: "sync"; values: readonly string[] }
  | { kind: "async" }
  | { kind: "error" };

/** One allValues() probe. Sync values and sync throws are kept; they are not discarded. */
function probeAllValues(secrets: SecretProvider): AllValuesProbe {
  try {
    const live = secrets.allValues();
    if (isThenable(live)) {
      sinkUnhandled(live);
      return { kind: "async" };
    }
    if (!Array.isArray(live)) return { kind: "error" };
    const values: string[] = [];
    for (const entry of live) {
      if (typeof entry !== "string") return { kind: "error" };
      values.push(entry);
    }
    return { kind: "sync", values };
  } catch {
    return { kind: "error" };
  }
}

/** Sync allValues bracketed by a stable version. Async, throw, or a moving version is unverified. */
function readConsistentSyncValues(secrets: SecretProvider): readonly string[] | null {
  for (let attempt = 0; attempt < MAX_SNAPSHOT_VERSION_ATTEMPTS; attempt += 1) {
    const before = readSecretVersionSync(secrets);
    if (!before.ok) return null;
    const probed = probeAllValues(secrets);
    if (probed.kind !== "sync") return null;
    const after = readSecretVersionSync(secrets);
    if (versionMovedDuringSnapshot(before, after)) continue;
    return probed.values;
  }
  return null;
}

/**
 * Bind the synchronous delivery frame to `version` / `snapshotSync()`.
 *
 * - Version is read before and after `snapshotSync()`. A move during that read retries a
 *   fresh consistent pair; convergence resanitizes, exhaustion refuses.
 * - Versions compare with `Object.is`. `1` and `"1"` are different. Absent matches only absent.
 * - For `rotatable: true` with no `snapshotSync()`, a version that appears, disappears, or
 *   changes type/value is a mismatch: re-fetch a consistent sync snapshot and resanitize,
 *   or refuse when that snapshot cannot be verified.
 * - Novel `snapshotSync()` values → resanitize from that snapshot.
 * - A concrete bound version that no longer matches, with no usable snapshot → refuse.
 * - `snapshotSync()` or `version` unreadable → refuse.
 * - `rotatable` async providers with neither synchronous snapshot nor concrete version → refuse.
 * - A rotatable sync `allValues()` probe is the delivery set: novel values resanitize, a throw refuses.
 *   The probe is bracketed by version reads. Any change, including absent to concrete, resanitizes
 *   from a consistent snapshot or refuses.
 * - Neither capability present on a fixed provider → deliver.
 */
export function assessFinalDeliverySecretCoherence(
  secrets: SecretProvider,
  boundVersion: string | number | null | undefined,
  sanitizedAgainst: readonly string[],
): FinalDeliveryCoherence {
  const rotatableNoSnap = secrets.rotatable === true && !hasSyncSnapshot(secrets);

  let version: SecretVersionSyncRead = { ok: false };
  let snap: ReturnType<typeof readSnapshotSyncValues> = { status: "error" };
  let converged = false;
  for (let attempt = 0; attempt < MAX_SNAPSHOT_VERSION_ATTEMPTS; attempt += 1) {
    const before = readSecretVersionSync(secrets);
    if (!before.ok) return { kind: "refuse" };
    snap = readSnapshotSyncValues(secrets);
    if (snap.status === "error") return { kind: "refuse" };
    const after = readSecretVersionSync(secrets);
    if (versionMovedDuringSnapshot(before, after)) continue;
    version = after;
    converged = true;
    break;
  }
  if (!converged || !version.ok || snap.status === "error") return { kind: "refuse" };

  const liveToken = version.hasVersion ? version.value : undefined;
  const versionMismatch = !secretVersionsMatch(boundVersion, liveToken);

  // The sanitization-time version is not the version now visible. Re-read a consistent
  // value set and resanitize, or refuse when the read cannot be verified.
  if (rotatableNoSnap && versionMismatch) {
    const consistent = readConsistentSyncValues(secrets);
    if (consistent === null) return { kind: "refuse" };
    return { kind: "resanitize", values: consistent };
  }

  if (snap.status === "absent") {
    if (versionMismatch) return { kind: "refuse" };
    if (rotatableNoSnap && !version.hasVersion) {
      // R47-04: the final allValues() can itself publish a version (undefined -> 2) while
      // returning the stale set. Bracket it. null and undefined are the same absent token;
      // Object.is then rejects absent -> concrete, concrete -> absent, and 1 -> "1".
      const vBeforeAll = readSecretVersionSync(secrets);
      const probed = probeAllValues(secrets);
      const vAfterAll = readSecretVersionSync(secrets);
      if (!vBeforeAll.ok || !vAfterAll.ok) return { kind: "refuse" };
      const beforeToken = vBeforeAll.hasVersion ? vBeforeAll.value : undefined;
      const afterToken = vAfterAll.hasVersion ? vAfterAll.value : undefined;
      const sanitizedToken = isConcreteSecretVersion(boundVersion) ? boundVersion : undefined;
      if (!Object.is(sanitizedToken, beforeToken) || !Object.is(beforeToken, afterToken)) {
        const consistent = readConsistentSyncValues(secrets);
        if (consistent === null) return { kind: "refuse" };
        return { kind: "resanitize", values: consistent };
      }
      if (probed.kind === "async" || probed.kind === "error") return { kind: "refuse" };
      const known = new Set(sanitizedAgainst);
      for (const entry of probed.values) {
        if (entry.length > 0 && !known.has(entry)) {
          return { kind: "resanitize", values: probed.values };
        }
      }
    }
    return { kind: "deliver" };
  }

  if (versionMismatch) return { kind: "resanitize", values: snap.values };
  const known = new Set(sanitizedAgainst);
  for (const entry of snap.values) {
    if (entry.length > 0 && !known.has(entry)) {
      return { kind: "resanitize", values: snap.values };
    }
  }
  return { kind: "deliver" };
}
