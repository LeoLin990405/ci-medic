// R5 A1-Imp-4 + R6 A2-C-02 (C3-SM-01, C3-REC-01, C3-POL-06):
// O(1) WeakMap-backed index for immutable frozen WorkflowState.folded_event_ids arrays while
// keeping folded_event_ids a plain serializable readonly string[].
//
// Security & purity guarantees:
// - Every array emitted by this module (including EMPTY_FOLDED_EVENT_IDS) is Object.freeze()'d.
// - FOLDED_ID_CACHE is ONLY read/written when Object.isFrozen(ids) === true. Mutable caller-owned
//   snapshots (e.g. JSON.parse(JSON.stringify(state))) are never cached and never mutated/frozen
//   in place, so in-place same-length mutations can never observe stale cache hits.
// - On linear folds over frozen arrays, append-only prefix-length Map entries give O(1) lookup
//   and O(1) incremental maintenance while keeping older frozen snapshots strictly time-travel safe
//   via `pos < entry.len`; branching from an older snapshot builds an isolated Map.

interface FoldedIdIndex {
  readonly index: Map<string, number>;
  readonly len: number;
}

export const EMPTY_FOLDED_EVENT_IDS: readonly string[] = Object.freeze([]);

const FOLDED_ID_CACHE = new WeakMap<readonly string[], FoldedIdIndex>();

function getOrBuildFrozenIndex(ids: readonly string[]): FoldedIdIndex {
  const cached = FOLDED_ID_CACHE.get(ids);
  if (cached !== undefined && cached.len === ids.length) {
    return cached;
  }
  const index = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    if (id !== undefined && !index.has(id)) {
      index.set(id, i);
    }
  }
  const built: FoldedIdIndex = { index, len: ids.length };
  FOLDED_ID_CACHE.set(ids, built);
  return built;
}

export function hasFoldedEventId(ids: readonly string[], eventId: string): boolean {
  if (ids.length === 0) return false;
  if (!Object.isFrozen(ids)) {
    for (let i = 0; i < ids.length; i += 1) {
      if (ids[i] === eventId) return true;
    }
    return false;
  }
  const entry = getOrBuildFrozenIndex(ids);
  const pos = entry.index.get(eventId);
  return pos !== undefined && pos < entry.len;
}

export function appendFoldedEventId(
  existing: readonly string[],
  eventId: string,
): readonly string[] {
  if (!Object.isFrozen(existing)) {
    // Mutable input: never freeze or cache caller's array; emit a fresh frozen array.
    for (let i = 0; i < existing.length; i += 1) {
      if (existing[i] === eventId) {
        return Object.freeze([...existing]);
      }
    }
    const next = Object.freeze([...existing, eventId]);
    getOrBuildFrozenIndex(next);
    return next;
  }

  const entry = getOrBuildFrozenIndex(existing);
  const existingPos = entry.index.get(eventId);
  if (existingPos !== undefined && existingPos < entry.len) {
    return existing;
  }

  const next = Object.freeze([...existing, eventId]);
  if (entry.index.size === existing.length) {
    // Linear fold fast path: O(1) incremental index update; older frozen snapshots retain smaller len.
    entry.index.set(eventId, existing.length);
    FOLDED_ID_CACHE.set(next, { index: entry.index, len: next.length });
  } else {
    // Branched from an earlier frozen snapshot: build an isolated Map for this branch.
    const branchIndex = new Map<string, number>();
    for (let i = 0; i < existing.length; i += 1) {
      const id = existing[i];
      if (id !== undefined && !branchIndex.has(id)) {
        branchIndex.set(id, i);
      }
    }
    branchIndex.set(eventId, existing.length);
    FOLDED_ID_CACHE.set(next, { index: branchIndex, len: next.length });
  }
  return next;
}
