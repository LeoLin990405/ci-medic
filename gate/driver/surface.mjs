// C1-GATE-09. closed-surface fails the run. core-touch only warns.
import { existsAt, nameStatus, baselineOf, gitText } from "./git-util.mjs";
import { openapiVerdict } from "./schema.mjs";
import { parseYaml } from "./yaml.mjs";

const FROZEN = /\.v\d+\.schema\.json$|^(?:contracts\/hash-chain\.md|contracts\/testing\/[^/]+\.v\d+\.json)$/;

export function checkClosedSurface(repo, sha, trustedBase) {
  const base = baselineOf(repo, sha, trustedBase);
  const lines = [];
  for (const row of nameStatus(repo, base, sha)) {
    if (!["A", "M", "D", "R", "C", "T"].includes(row.status)) continue;
    if (!row.path) continue;
    // A new migration or ADR is not frozen. Freeze only paths that exist on the base
    // (edits, deletes, type changes, and the old side of a rename).
    if (!existsAt(repo, base, row.path)) continue;
    if (/^contracts\/openapi\/v\d+\.yaml$/.test(row.path)) {
      if (row.status !== "M" && row.status !== "D") continue;
      const previous = gitText(repo, base, row.path);
      const nextText = gitText(repo, sha, row.path);
      if (nextText === null) {
        lines.push(`closed surface modified: ${row.path}`);
        continue;
      }
      let verdict = "new-version";
      try {
        verdict = openapiVerdict(parseYaml(previous ?? ""), parseYaml(nextText));
      } catch {
        verdict = "new-version";
      }
      if (verdict === "breaking" || verdict === "new-version") lines.push(`closed surface modified: ${row.path}`);
      continue;
    }
    const frozen = row.path.startsWith("migrations/") || row.path.startsWith("docs/adr/") || FROZEN.test(row.path);
    if (!frozen) continue;
    lines.push(`closed surface modified: ${row.path}`);
  }
  return { ok: lines.length === 0, lines };
}

export function checkCoreTouch(repo, sha, trustedBase) {
  const base = baselineOf(repo, sha, trustedBase);
  const rows = nameStatus(repo, base, sha);
  let feature = false;
  for (const row of rows) {
    if (!row.path.endsWith("/proposal.md") && row.path !== "proposal.md") continue;
    const text = gitText(repo, sha, row.path) ?? "";
    const kind = /^change-type:\s*(\S+)/m.exec(text);
    if (kind?.[1] === "feature") feature = true;
  }
  if (!feature) return { ok: true, lines: ["pass"] };
  const touched = [];
  for (const row of rows) {
    if (row.status !== "M" && row.status !== "D") continue;
    if (!/^src\/[^/]+\/domain\//.test(row.path)) continue;
    if (!existsAt(repo, base, row.path)) continue;
    touched.push(row.path);
  }
  if (touched.length === 0) return { ok: true, lines: ["pass"] };
  return { ok: true, lines: ["warn", ...touched] };
}
