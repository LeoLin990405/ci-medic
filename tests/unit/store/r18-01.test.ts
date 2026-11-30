// R18-01: R17 rewrote the already-registered 0001 in place, so every database
// created on the R16 bytes was refused at startup (exit 78). The terminal oneOf
// now arrives in a forward additive migration and 0001 is the R16 baseline
// again, so an old database upgrades instead of being rejected.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { repoPath } from "../../helpers/repo.js";

const R16_INIT_SHA256 = "2f5848d8e8c1ba2e4ca86d80b410227011f8a8f688858f2b1f88ffd78f1ac33a";
const R17_MUTATED_SHA256 = "179228b5236d776ccfe224d2368257061cc493c6b78bfd74a2a36dd3e726b80f";
const TERMINAL_ARMS = [
  "state = 'stopped' AND outcome IS NULL AND stop_reason IS NOT NULL",
  "state = 'finished' AND outcome IS NOT NULL AND stop_reason IS NULL",
  "state NOT IN ('stopped', 'finished') AND outcome IS NULL AND stop_reason IS NULL",
] as const;

interface MigrationFile {
  version: number;
  name: string;
  filename: string;
  sha256: string;
  text: string;
}

interface AppliedMigration {
  version: number;
  sha256: string;
}

interface StartupDecision {
  ok: boolean;
  exitCode?: number;
  message?: string;
}

/** A migration ledger. Seeded with what an R16 database already registered. */
class Ledger {
  readonly applied = new Map<number, string>();
  bodies: string[] = [];

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
    if (sql.startsWith("SET lock_timeout")) return { rows: [] };
    if (sql.startsWith("SELECT pg_advisory_lock")) return { rows: [] };
    if (sql.startsWith("SELECT version, sha256 FROM schema_migrations")) {
      const version = Number(params[0]);
      const sha = this.applied.get(version);
      return { rows: sha === undefined ? [] : [{ version, sha256: sha }] };
    }
    if (sql.startsWith("INSERT INTO schema_migrations")) {
      this.applied.set(Number(params[0]), String(params[2]));
      return { rows: [] };
    }
    this.bodies.push(sql);
    return { rows: [] };
  }

  rows(): AppliedMigration[] {
    return [...this.applied.entries()].map(([version, sha256]) => ({ version, sha256 }));
  }
}

async function loadMigrations(): Promise<MigrationFile[]> {
  const { listMigrationFiles } = await importAllOrFail<{
    listMigrationFiles(dir: string): MigrationFile[];
  }>("src/infra/store/index.ts", ["listMigrationFiles"]);
  return listMigrationFiles(repoPath("migrations"));
}

it("R18-01 migrations/0001_init.sql is still the R16 baseline, byte for byte", () => {
  const bytes = readFileSync(repoPath("migrations/0001_init.sql"));
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(R16_INIT_SHA256);
});

it("R18-01 the terminal oneOf arrives in a forward additive migration instead of a rewritten 0001", async () => {
  const files = await loadMigrations();
  expect(files.map((file) => [file.version, file.name])).toEqual([
    [1, "init"],
    [2, "blob_tenant_uploads"],
    [3, "goal_terminal_state"],
    [4, "kill_request_audit_context"],
  ]);
  const added = files[2];
  expect(added).toBeDefined();
  const sql = added?.text ?? "";
  // Statements only: the prose above them explains why the file exists.
  const code = sql.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
  // The constraint is added to an existing table; nothing earlier is recreated.
  expect(sql).toContain("ALTER TABLE goals");
  expect(sql).toContain("ADD CONSTRAINT");
  for (const arm of TERMINAL_ARMS) expect(sql).toContain(arm);
  // Re-running the same file directly is safe, and no row is deleted.
  expect(sql).toContain("DROP CONSTRAINT IF EXISTS");
  expect(code).not.toMatch(/\bCREATE TABLE\b/i);
  expect(code).not.toMatch(/\bDROP TABLE\b/i);
  expect(code).not.toMatch(/\bDROP COLUMN\b/i);
  expect(code).not.toMatch(/\bDELETE\b/i);
  expect(code).not.toMatch(/\bINSERT\b/i);
  expect(code).not.toMatch(/\bTRUNCATE\b/i);
  expect(code).not.toMatch(/\bBEGIN\b|\bCOMMIT\b/);
  // The repair is scoped to the goals table and to the two contradictory
  // fields. The state itself is authoritative and is never rewritten.
  const repairs = code.match(/UPDATE\s+\w+/gi) ?? [];
  expect(repairs).toEqual(["UPDATE goals", "UPDATE goals"]);
  const assignments = [...code.matchAll(/UPDATE\s+goals\s+SET([\s\S]*?)WHERE/gi)].map((match) => match[1] ?? "");
  expect(assignments).toHaveLength(repairs.length);
  const columns = assignments.flatMap((body) =>
    [...body.matchAll(/([a-z_]+)\s*=/gi)].map((match) => match[1]?.toLowerCase()),
  );
  expect(new Set(columns)).toEqual(new Set(["outcome", "stop_reason"]));
});

it("R18-01 a database on the R16 0001 upgrades forward, re-runs cleanly, and passes startup", async () => {
  const files = await loadMigrations();
  const { applyMigrations } = await importAllOrFail<{
    applyMigrations(client: unknown, files: readonly MigrationFile[]): Promise<void>;
  }>("src/infra/store/index.ts", ["applyMigrations"]);
  const startupDecision = await importOrFail<
    (files: readonly { version: number; sha256: string }[], applied: readonly AppliedMigration[], canMutate: boolean) => StartupDecision
  >("src/infra/store/startup.ts", "startupDecision");
  const ledger = new Ledger();
  ledger.applied.set(1, R16_INIT_SHA256);
  ledger.applied.set(2, files[1]?.sha256 ?? "");
  await applyMigrations(ledger, files);
  // The registered R16 bodies were not replayed; both later migrations ran.
  expect(ledger.bodies).toEqual([files[2]?.text, files[3]?.text]);
  expect(ledger.rows()).toEqual([
    { version: 1, sha256: R16_INIT_SHA256 },
    { version: 2, sha256: files[1]?.sha256 },
    { version: 3, sha256: files[2]?.sha256 },
    { version: 4, sha256: files[3]?.sha256 },
  ]);
  // An idempotent re-run applies nothing and changes no checksum.
  ledger.bodies = [];
  await applyMigrations(ledger, files);
  expect(ledger.bodies).toEqual([]);
  expect(startupDecision(files, ledger.rows(), false).ok).toBe(true);
});

interface GoalRow {
  id: string;
  state: string;
  outcome: string | null;
  stop_reason: string | null;
}

/** The terminal oneOf 0003 adds, as a predicate over a goals row. */
function terminalOneOk(row: GoalRow): boolean {
  if (row.state === "stopped") {
    return row.outcome === null && typeof row.stop_reason === "string" && row.stop_reason.length > 0;
  }
  if (row.state === "finished") {
    return typeof row.outcome === "string" && row.outcome.length > 0 && row.stop_reason === null;
  }
  return row.outcome === null && row.stop_reason === null;
}

/**
 * A ledger that also holds the goals table 0003 repairs and constrains. It
 * understands only the statement shapes 0003 uses, so a change to the file that
 * this double cannot follow fails the case instead of passing silently.
 *
 * The migrator runs each file inside one transaction, so BEGIN, COMMIT and
 * ROLLBACK are honoured: BEGIN snapshots the goals rows and the constraint
 * state, ROLLBACK restores them, COMMIT drops the snapshot. A repair that ran
 * before a failure therefore cannot survive it (R20-05).
 */
class GoalTableLedger extends Ledger {
  goalRows: GoalRow[] = [];
  constrained = false;
  /** Snapshot of the open transaction, or null when none is open. */
  private transaction: { rows: GoalRow[]; constrained: boolean } | null = null;

  override async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    if (sql === "BEGIN") {
      this.transaction = { rows: this.goalRows.map((row) => ({ ...row })), constrained: this.constrained };
      return { rows: [] };
    }
    if (sql === "ROLLBACK") {
      const snapshot = this.transaction;
      this.transaction = null;
      if (snapshot !== null) {
        this.goalRows = snapshot.rows;
        this.constrained = snapshot.constrained;
      }
      return { rows: [] };
    }
    if (sql === "COMMIT") {
      this.transaction = null;
      return { rows: [] };
    }
    const code = sql.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
    const statements = code.split(";").map((statement) => statement.trim()).filter((statement) => statement.length > 0);
    let handled = false;
    for (const statement of statements) {
      if (this.apply(statement)) handled = true;
    }
    if (handled) return { rows: [] };
    return super.query(sql, params);
  }

  /** Runs one statement of 0003 and reports whether this double owns it. */
  private apply(statement: string): boolean {
    if (/^UPDATE\s+goals\b/i.test(statement)) {
      this.repair(statement);
      return true;
    }
    if (/^ALTER\s+TABLE\s+goals\s+DROP\s+CONSTRAINT\s+IF\s+EXISTS\s+goals_terminal_state_check/i.test(statement)) {
      this.constrained = false;
      return true;
    }
    if (/^ALTER\s+TABLE\s+goals\s+ADD\s+CONSTRAINT\s+goals_terminal_state_check/i.test(statement)) {
      for (const row of this.goalRows) {
        if (!terminalOneOk(row)) {
          throw new Error(`goals row ${row.id} violates goals_terminal_state_check`);
        }
      }
      this.constrained = true;
      return true;
    }
    return /^SET\s+LOCAL\s+search_path/i.test(statement);
  }

  /**
   * Applies one repair statement of the shape
   * `UPDATE goals SET <col> = NULL WHERE <col> IS NOT NULL AND state IS DISTINCT FROM '<state>'`.
   */
  private repair(sql: string): void {
    const statement = /UPDATE\s+goals\s+SET\s+(\w+)\s*=\s*NULL\s+WHERE\s+\1\s+IS\s+NOT\s+NULL\s+AND\s+state\s+IS\s+DISTINCT\s+FROM\s+'([^']*)'/i.exec(sql);
    if (statement === null) throw new Error(`unsupported 0003 repair statement: ${sql}`);
    const column = statement[1]?.toLowerCase();
    const ownedBy = statement[2] ?? "";
    for (const row of this.goalRows) {
      if (row.state === ownedBy) continue;
      if (column === "outcome") row.outcome = null;
      else if (column === "stop_reason") row.stop_reason = null;
      else throw new Error(`unsupported 0003 repair column: ${column}`);
    }
  }
}

it("R18-01 a database that registered a rewritten 0001 is still refused", async () => {
  const files = await loadMigrations();
  const { applyMigrations } = await importAllOrFail<{
    applyMigrations(client: unknown, files: readonly MigrationFile[]): Promise<void>;
  }>("src/infra/store/index.ts", ["applyMigrations"]);
  const ledger = new Ledger();
  ledger.applied.set(1, R17_MUTATED_SHA256);
  await expect(applyMigrations(ledger, files)).rejects.toMatchObject({ name: "MigrationRefused" });
  expect(ledger.bodies).toEqual([]);
  const startupDecision = await importOrFail<
    (files: readonly { version: number; sha256: string }[], applied: readonly AppliedMigration[], canMutate: boolean) => StartupDecision
  >("src/infra/store/startup.ts", "startupDecision");
  expect(startupDecision(files, ledger.rows(), false)).toMatchObject({ ok: false, exitCode: 78 });
});

it("R19-05 a clean historical database upgrades with no row rewritten", async () => {
  const files = await loadMigrations();
  const { applyMigrations } = await importAllOrFail<{
    applyMigrations(client: unknown, files: readonly MigrationFile[]): Promise<void>;
  }>("src/infra/store/index.ts", ["applyMigrations"]);
  const ledger = new GoalTableLedger();
  ledger.applied.set(1, R16_INIT_SHA256);
  ledger.applied.set(2, files[1]?.sha256 ?? "");
  ledger.goalRows = [
    { id: "g_clean_classify", state: "classify", outcome: null, stop_reason: null },
    { id: "g_clean_stopped", state: "stopped", outcome: null, stop_reason: "sandbox_unavailable" },
    { id: "g_clean_finished", state: "finished", outcome: "fixed", stop_reason: null },
  ];
  const before = ledger.goalRows.map((row) => ({ ...row }));
  await applyMigrations(ledger, files);
  expect(ledger.constrained).toBe(true);
  expect(ledger.goalRows).toEqual(before);
  expect(ledger.rows()).toEqual([
    { version: 1, sha256: R16_INIT_SHA256 },
    { version: 2, sha256: files[1]?.sha256 },
    { version: 3, sha256: files[2]?.sha256 },
    { version: 4, sha256: files[3]?.sha256 },
  ]);
}, 20_000);

it("R19-05 a historical database with anomalous non-terminal rows upgrades after a deterministic repair", async () => {
  const files = await loadMigrations();
  const { applyMigrations } = await importAllOrFail<{
    applyMigrations(client: unknown, files: readonly MigrationFile[]): Promise<void>;
  }>("src/infra/store/index.ts", ["applyMigrations"]);
  const ledger = new GoalTableLedger();
  ledger.applied.set(1, R16_INIT_SHA256);
  ledger.applied.set(2, files[1]?.sha256 ?? "");
  // R16's projection patch expansion kept only its own properties, so a legacy
  // row could inherit an outcome while its state was never terminal.
  ledger.goalRows = [
    { id: "g_legacy_classify", state: "classify", outcome: "fixed", stop_reason: null },
    { id: "g_legacy_work", state: "work", outcome: null, stop_reason: "internal_error" },
    { id: "g_legacy_stopped", state: "stopped", outcome: "fixed", stop_reason: "sandbox_unavailable" },
    { id: "g_legacy_finished", state: "finished", outcome: "fixed", stop_reason: "internal_error" },
    { id: "g_legacy_clean", state: "review", outcome: null, stop_reason: null },
  ];
  await applyMigrations(ledger, files);
  expect(ledger.constrained).toBe(true);
  // The state is authoritative: only the field its state does not own is cleared.
  expect(ledger.goalRows).toEqual([
    { id: "g_legacy_classify", state: "classify", outcome: null, stop_reason: null },
    { id: "g_legacy_work", state: "work", outcome: null, stop_reason: null },
    { id: "g_legacy_stopped", state: "stopped", outcome: null, stop_reason: "sandbox_unavailable" },
    { id: "g_legacy_finished", state: "finished", outcome: "fixed", stop_reason: null },
    { id: "g_legacy_clean", state: "review", outcome: null, stop_reason: null },
  ]);
  // Re-running the file directly is still safe and rewrites nothing further.
  const after = ledger.goalRows.map((row) => ({ ...row }));
  await applyMigrations(ledger, files);
  expect(ledger.goalRows).toEqual(after);
}, 20_000);

it("R19-05 a historical database whose terminal row is missing its own field still refuses the upgrade", async () => {
  const files = await loadMigrations();
  const { applyMigrations } = await importAllOrFail<{
    applyMigrations(client: unknown, files: readonly MigrationFile[]): Promise<void>;
  }>("src/infra/store/index.ts", ["applyMigrations"]);
  const ledger = new GoalTableLedger();
  ledger.applied.set(1, R16_INIT_SHA256);
  ledger.applied.set(2, files[1]?.sha256 ?? "");
  // A finished goal with no outcome cannot be repaired without inventing data.
  ledger.goalRows = [{ id: "g_broken_finished", state: "finished", outcome: null, stop_reason: null }];
  await expect(applyMigrations(ledger, files)).rejects.toMatchObject({ name: "MigrationRefused" });
  expect(ledger.constrained).toBe(false);
  // The rollback left the version unregistered, so the host refuses to start.
  expect(ledger.applied.has(3)).toBe(false);
  expect(ledger.applied.has(4)).toBe(false);
}, 20_000);

it("R20-05 a failed 0003 rolls back every row it repaired, and a clean re-run succeeds", async () => {
  const files = await loadMigrations();
  const { applyMigrations } = await importAllOrFail<{
    applyMigrations(client: unknown, files: readonly MigrationFile[]): Promise<void>;
  }>("src/infra/store/index.ts", ["applyMigrations"]);
  const ledger = new GoalTableLedger();
  ledger.applied.set(1, R16_INIT_SHA256);
  ledger.applied.set(2, files[1]?.sha256 ?? "");
  // One row the repair would clear, and one row the constraint cannot accept.
  // The migrator runs the whole file in one transaction, so the repair that
  // already ran must not survive the failure that follows it.
  ledger.goalRows = [
    { id: "g_legacy_classify", state: "classify", outcome: "fixed", stop_reason: null },
    { id: "g_broken_finished", state: "finished", outcome: null, stop_reason: null },
  ];
  const before = ledger.goalRows.map((row) => ({ ...row }));
  await expect(applyMigrations(ledger, files)).rejects.toMatchObject({ name: "MigrationRefused" });
  // Every repaired row is exactly as it was before the attempt: the database is
  // not left half-repaired, and the host still refuses to start.
  expect(ledger.goalRows).toEqual(before);
  expect(ledger.constrained).toBe(false);
  expect(ledger.applied.has(3)).toBe(false);
  // A clean re-run on untouched rows repairs the same row and registers 0003.
  ledger.goalRows = [
    { id: "g_legacy_classify", state: "classify", outcome: "fixed", stop_reason: null },
    { id: "g_clean_finished", state: "finished", outcome: "fixed", stop_reason: null },
  ];
  await applyMigrations(ledger, files);
  expect(ledger.constrained).toBe(true);
  expect(ledger.goalRows).toEqual([
    { id: "g_legacy_classify", state: "classify", outcome: null, stop_reason: null },
    { id: "g_clean_finished", state: "finished", outcome: "fixed", stop_reason: null },
  ]);
  expect(ledger.rows()).toEqual([
    { version: 1, sha256: R16_INIT_SHA256 },
    { version: 2, sha256: files[1]?.sha256 },
    { version: 3, sha256: files[2]?.sha256 },
    { version: 4, sha256: files[3]?.sha256 },
  ]);
}, 20_000);
