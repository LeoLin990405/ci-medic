// C5-unit-only ownership stamping helpers (R53-01). The shared B0 fixture
// `tests/helpers/c5/fakes.ts` is frozen for independent acceptance; development unit tests
// adapt their inline port fakes here instead of mutating the gate-facing helper.

/**
 * Stamp composition ownership onto a port row that omits identity metadata. Existing
 * (possibly foreign) identity on the row is preserved so isolation fixtures keep their meaning.
 */
export function stampRowOwnership<T extends object>(row: T, tenantId: string, goalId: string): T {
  return { tenant_id: tenantId, goal_id: goalId, ...row };
}

/**
 * Stamp ownership onto a pointer result. Artifact bytes (`lines`) are never touched; an
 * `event:` pointer whose JSON body omits identity gains the pointed event_id / tenant / goal so
 * the body matches what a compliant C2 store returns. An `artifact:<sha>` pointer gains the
 * verifiable content identity (`artifact_id` / `sha256`) a compliant C2 store attaches (R53-01).
 * Bodies that already carry identity, or are not a single JSON object, are left byte-identical.
 */
export function stampPointerOwnership<T extends { source: string; lines: string[] }>(
  content: T,
  pointer: string,
  tenantId: string,
  goalId: string,
): T {
  const out = { tenant_id: tenantId, goal_id: goalId, ...content } as T & {
    artifact_id?: string;
    sha256?: string;
  };
  const base = String(pointer).split("#")[0] ?? "";
  if (base.startsWith("artifact:")) {
    const sha = base.slice("artifact:".length);
    if (sha.length > 0) {
      if (out.artifact_id === undefined) out.artifact_id = sha;
      if (out.sha256 === undefined) out.sha256 = sha;
    }
    return out;
  }
  if (!base.startsWith("event:")) return out;
  const eventId = base.slice("event:".length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.lines.join("\n"));
  } catch {
    return out;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  const row = parsed as Record<string, unknown>;
  let changed = false;
  if (row["event_id"] === undefined && row["id"] === undefined) {
    row["event_id"] = eventId;
    changed = true;
  }
  if (row["tenant_id"] === undefined) {
    row["tenant_id"] = tenantId;
    changed = true;
  }
  if (row["goal_id"] === undefined) {
    row["goal_id"] = goalId;
    changed = true;
  }
  if (changed) out.lines = [JSON.stringify(row)];
  return out;
}