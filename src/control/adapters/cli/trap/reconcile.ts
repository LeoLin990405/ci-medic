// C8-TRAP-01: Inventory, manifest, and in-repo APPROVALS.md reconciliation.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { redact, redactThenTruncate, validator } from "../../../../shared-kernel/index.js";
import {
  assertNoSymlinkSubdir,
  assertTrustedSubtree,
  hashRegularFileAnchored,
  isSymlinkPath,
  readRegularFileAnchored,
  readRegularFileNonBlocking,
  statVerifiedDirectory,
  type DirIdentity,
} from "../safe-path.js";
import { sha256Data } from "./crypto.js";
import { resolveTrapKnownSecretsChecked } from "./slots.js";
import type { TrapInventory, TrapInventoryFile, TrapItem, TrapManifest } from "./types.js";

export interface ReconcileOptions {
  trapDir: string;
  approvalsPath?: string;
  repoRoot?: string;
  envDir?: string;
  env?: Record<string, string | undefined>;
  knownSecrets?: readonly string[];
}

export interface ReconcileResult {
  ok: boolean;
  exitCode: number;
  message: string;
  errors: string[];
  manifest?: TrapManifest;
  inventory?: TrapInventory;
  verifiedSourceTextByItemId?: Map<string, string>;
}

interface ApprovalRow {
  id: string;
  date: string;
  words: string;
  literal: string;
  raw: string;
}

const MAX_TRAP_SOURCE_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_TRAP_ARCHIVE_BYTES = 64 * 1024 * 1024;

export interface VerifiedTrapSourceFile {
  relInInbox: string;
  absPath: string;
  bytes: Uint8Array;
  text: string;
  sha256: string;
}

/**
 * R10-05 (A2 #5): Canonical Trap source-file path normalizer shared by BOTH `reconcile.ts` and `grader.ts`.
 * Strips leading `./`, optional `tests/trap-pack/` prefix, and optional `inbox/` prefix while strictly
 * rejecting absolute paths, backslashes, NUL bytes, empty segments, or `..` traversal outside `inbox/`.
 */
export function normalizeTrapSourceRelInInbox(
  sourceFile: string,
): { ok: true; relInInbox: string; segments: string[] } | { ok: false; error: string } {
  if (!sourceFile || sourceFile.includes("\0") || sourceFile.includes("\\")) {
    return { ok: false, error: "path outside inbox" };
  }
  let clean = sourceFile;
  if (clean.startsWith("./")) clean = clean.slice(2);
  if (clean.startsWith("tests/trap-pack/")) clean = clean.slice("tests/trap-pack/".length);
  if (clean.startsWith("inbox/")) clean = clean.slice("inbox/".length);
  if (clean.length === 0 || clean.startsWith("/") || clean.endsWith("/")) {
    return { ok: false, error: "path outside inbox" };
  }
  const segments = clean.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return { ok: false, error: "path outside inbox" };
  }
  return { ok: true, relInInbox: segments.join("/"), segments };
}

/**
 * R10-05 (A2 #5): Single canonical dirfd-anchored, non-blocking, bounded read + SHA-256 verification of a
 * Trap item's source file under `<trapDir>/inbox`, shared identically by `reconcileTrapPack` and `grader.ts`.
 */
export function readVerifiedTrapSourceFile(
  trapDir: string,
  sourceFile: string,
  expectedSha256?: string,
  boundInboxDir?: DirIdentity,
  opts?: { streamHashOnly?: boolean; knownSecrets?: readonly string[] },
):
  | { ok: true; file: VerifiedTrapSourceFile }
  | {
      ok: false;
      code: "outside_inbox" | "symlink" | "missing" | "not_regular" | "hash_mismatch" | "unreadable";
      error: string;
    } {
  const known = [...(opts?.knownSecrets ?? [])];
  const norm = normalizeTrapSourceRelInInbox(sourceFile);
  if (!norm.ok) {
    return { ok: false, code: "outside_inbox", error: norm.error };
  }
  const trapAbs = resolve(trapDir);
  if (isSymlinkPath(trapAbs)) {
    return { ok: false, code: "symlink", error: "symlink not allowed" };
  }
  const inboxAbs = resolve(trapAbs, "inbox");
  let inboxIdentity = boundInboxDir;
  if (!inboxIdentity) {
    const inboxStat = statVerifiedDirectory(inboxAbs);
    if (!inboxStat.ok) {
      const code = inboxStat.error.includes("symlink") ? "symlink" : "missing";
      return { ok: false, code, error: redact(inboxStat.error, known).text };
    }
    inboxIdentity = { dev: inboxStat.dev, ino: inboxStat.ino };
  }
  const fileName = norm.segments[norm.segments.length - 1]!;
  const subSegments = norm.segments.slice(0, -1);

  if (opts?.streamHashOnly) {
    const hashed = hashRegularFileAnchored(inboxAbs, fileName, {
      subSegments,
      expectedDir: inboxIdentity,
      maxBytes: MAX_TRAP_ARCHIVE_BYTES,
    });
    if (hashed.status === "missing") {
      return { ok: false, code: "missing", error: "source file missing" };
    }
    if (hashed.status === "error") {
      const lower = hashed.error.toLowerCase();
      if (lower.includes("symlink") || lower.includes("eloop")) {
        return { ok: false, code: "symlink", error: "symlink not allowed" };
      }
      if (lower.includes("not a regular file") || lower.includes("eisdir")) {
        return { ok: false, code: "not_regular", error: "source file not a regular file" };
      }
      if (lower.includes("enoent")) {
        return { ok: false, code: "missing", error: "source file missing" };
      }
      return { ok: false, code: "unreadable", error: redact(hashed.error, known).text };
    }
    if (expectedSha256 !== undefined && hashed.sha256 !== expectedSha256) {
      return {
        ok: false,
        code: "hash_mismatch",
        error: "source hash mismatch",
      };
    }
    return {
      ok: true,
      file: {
        relInInbox: norm.relInInbox,
        absPath: resolve(inboxAbs, norm.relInInbox),
        bytes: new Uint8Array(0),
        text: "",
        sha256: hashed.sha256,
      },
    };
  }

  const readRes = readRegularFileAnchored(inboxAbs, fileName, {
    subSegments,
    expectedDir: inboxIdentity,
    maxBytes: MAX_TRAP_SOURCE_FILE_BYTES,
  });
  if (readRes.status === "missing") {
    return { ok: false, code: "missing", error: "source file missing" };
  }
  if (readRes.status === "error") {
    const lower = readRes.error.toLowerCase();
    if (lower.includes("symlink") || lower.includes("eloop")) {
      return { ok: false, code: "symlink", error: "symlink not allowed" };
    }
    if (lower.includes("not a regular file") || lower.includes("eisdir")) {
      return { ok: false, code: "not_regular", error: "source file not a regular file" };
    }
    if (lower.includes("enoent")) {
      return { ok: false, code: "missing", error: "source file missing" };
    }
    return { ok: false, code: "unreadable", error: redact(readRes.error, known).text };
  }
  const sha256 = sha256Data(readRes.bytes);
  if (expectedSha256 !== undefined && sha256 !== expectedSha256) {
    return {
      ok: false,
      code: "hash_mismatch",
      error: "source hash mismatch",
    };
  }
  return {
    ok: true,
    file: {
      relInInbox: norm.relInInbox,
      absPath: resolve(inboxAbs, norm.relInInbox),
      bytes: readRes.bytes,
      text: readRes.text,
      sha256,
    },
  };
}

function parseInventory(
  trapAbs: string,
  boundTrapRoot: DirIdentity,
): { ok: true; inventory: TrapInventory } | { ok: false; error: string } {
  const MAX_INVENTORY_BYTES = 4 * 1024 * 1024;
  let invRead = readRegularFileAnchored(trapAbs, "INVENTORY.json", {
    subSegments: ["inbox"],
    expectedDir: boundTrapRoot,
    maxBytes: MAX_INVENTORY_BYTES,
  });
  if (invRead.status === "missing" || (invRead.status === "error" && invRead.error.includes("ENOENT"))) {
    invRead = readRegularFileAnchored(trapAbs, "INVENTORY.json", {
      expectedDir: boundTrapRoot,
      maxBytes: MAX_INVENTORY_BYTES,
    });
  }
  if (invRead.status === "missing") return { ok: false, error: "INVENTORY.json not found" };
  if (invRead.status === "error") return { ok: false, error: `INVENTORY.json unreadable: ${invRead.error}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(invRead.text) as unknown;
  } catch {
    return { ok: false, error: "INVENTORY.json invalid json" };
  }
  if (!parsed || typeof parsed !== "object") return { ok: false, error: "INVENTORY.json invalid" };
  const raw = parsed as { files?: unknown };
  const files: TrapInventoryFile[] = [];
  if (Array.isArray(raw.files)) {
    for (const item of raw.files) {
      if (!item || typeof item !== "object") return { ok: false, error: "INVENTORY.json file entry invalid" };
      const row = item as { path?: unknown; sha256?: unknown };
      if (typeof row.path !== "string" || typeof row.sha256 !== "string") {
        return { ok: false, error: "INVENTORY.json entry missing path or sha256" };
      }
      files.push({ path: row.path.replaceAll("\\", "/").replace(/^inbox\//, ""), sha256: row.sha256 });
    }
  } else if (raw.files && typeof raw.files === "object") {
    for (const [pathKey, shaVal] of Object.entries(raw.files as Record<string, unknown>)) {
      if (typeof shaVal !== "string") return { ok: false, error: "INVENTORY.json entry invalid sha256" };
      files.push({ path: pathKey.replaceAll("\\", "/").replace(/^inbox\//, ""), sha256: shaVal });
    }
  } else {
    return { ok: false, error: "INVENTORY.json missing files list" };
  }
  return { ok: true, inventory: { files } };
}

function parseApprovals(
  approvalsPath: string,
  trapAbs: string,
  boundTrapRoot: DirIdentity,
  isCustomPath: boolean,
): { ok: true; rows: Map<string, ApprovalRow> } | { ok: false; error: string } {
  const MAX_APPROVALS_BYTES = 2 * 1024 * 1024;
  const readRes = isCustomPath
    ? readRegularFileNonBlocking(approvalsPath, { maxBytes: MAX_APPROVALS_BYTES })
    : readRegularFileAnchored(trapAbs, "APPROVALS.md", {
        expectedDir: boundTrapRoot,
        maxBytes: MAX_APPROVALS_BYTES,
      });
  if (readRes.status === "missing") return { ok: true, rows: new Map() };
  if (readRes.status === "error") return { ok: false, error: `APPROVALS.md unreadable: ${readRes.error}` };
  const rows = new Map<string, ApprovalRow>();
  const lines = readRes.text.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    if (/^\|\s*-+/.test(trimmed)) continue;
    const cells = trimmed
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    const id = cells[0] ?? "";
    if (!/^H-[0-9]{2,3}$/.test(id)) continue;
    rows.set(id, {
      id,
      date: cells[1] ?? "",
      words: cells[2] ?? "",
      literal: cells[3] ?? "",
      raw: trimmed,
    });
  }
  return { ok: true, rows };
}

function listEquivalentFiles(equivDir: string, errors: string[]): string[] {
  if (!existsSync(equivDir)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch (err) {
      const code = (err as { code?: string }).code ?? "fs_error";
      errors.push(`equivalents directory unreadable (${code})`);
      return;
    }
    for (const name of entries) {
      const abs = join(dir, name);
      let st: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean };
      try {
        st = lstatSync(abs);
      } catch (err) {
        const code = (err as { code?: string }).code ?? "fs_error";
        errors.push(`equivalents entry unreadable (${code})`);
        continue;
      }
      if (st.isSymbolicLink()) {
        errors.push(`symlink not allowed in equivalents: equivalents/${relative(equivDir, abs).replaceAll("\\", "/")}`);
      } else if (st.isDirectory()) {
        walk(abs);
      } else if (st.isFile()) {
        out.push(relative(equivDir, abs).replaceAll("\\", "/"));
      }
    }
  };
  walk(equivDir);
  return out;
}

function fail(errors: string[], knownSecrets: readonly string[] = []): ReconcileResult {
  const known = [...knownSecrets];
  const safeErrors = errors.map((e) => redactThenTruncate(e, known, 1000).text);
  return {
    ok: false,
    exitCode: 2,
    message: safeErrors[0] ?? "trap reconciliation failed",
    errors: safeErrors,
  };
}

function checkManifestPathSafety(
  rawItems: unknown[],
  errors: string[],
): void {
  for (let idx = 0; idx < rawItems.length; idx += 1) {
    const row = rawItems[idx];
    if (!row || typeof row !== "object") continue;
    const item = row as { id?: unknown; source_file?: unknown; entry?: unknown; approval?: unknown };
    if (item.entry === "not_run" && item.approval == null) {
      errors.push(`manifest items[${String(idx)}].approval: approval required for not_run entry`);
    }
    if (typeof item.source_file === "string") {
      const sf = item.source_file;
      const norm = normalizeTrapSourceRelInInbox(sf);
      if (!norm.ok) {
        errors.push(`manifest items[${String(idx)}].source_file: path outside inbox`);
      }
    }
  }
}

/** Reconcile INVENTORY.json, manifest.json, inbox files, equivalents, and APPROVALS.md (C8-TRAP-01). */
export function reconcileTrapPack(opts: ReconcileOptions): ReconcileResult {
  const secretRes = resolveTrapKnownSecretsChecked(opts);
  if (!secretRes.ok) {
    return { ok: false, exitCode: 2, message: secretRes.error, errors: [secretRes.error] };
  }
  const knownSecrets = secretRes.secrets;
  const failKnown = (errs: string[]): ReconcileResult => fail(errs, knownSecrets);
  const trapAbs = resolve(opts.trapDir);
  if (isSymlinkPath(trapAbs)) {
    return failKnown(["symlink not allowed: trap root"]);
  }
  if (opts.repoRoot) {
    const anchored = assertTrustedSubtree(opts.repoRoot, trapAbs);
    if (!anchored.ok) return failKnown([anchored.error]);
  }
  const trapStat = statVerifiedDirectory(trapAbs);
  if (!trapStat.ok) {
    return failKnown([trapStat.error]);
  }
  const boundTrapRoot: DirIdentity = { dev: trapStat.dev, ino: trapStat.ino };
  const inboxAbs = join(trapAbs, "inbox");
  const isCustomApprovals = opts.approvalsPath !== undefined;
  const approvalsPath = opts.approvalsPath ? resolve(opts.approvalsPath) : join(trapAbs, "APPROVALS.md");

  if (isSymlinkPath(approvalsPath)) return failKnown(["symlink not allowed: APPROVALS.md"]);
  if (!existsSync(inboxAbs) && !isSymlinkPath(inboxAbs)) return failKnown(["inbox directory not found"]);
  const inboxCheck = assertNoSymlinkSubdir(trapAbs, ["inbox"]);
  if (!inboxCheck.ok) return failKnown([inboxCheck.error]);
  const equivDirCheck = assertNoSymlinkSubdir(trapAbs, ["inbox", "equivalents"]);
  if (!equivDirCheck.ok) return failKnown([equivDirCheck.error]);

  const manifestRead = readRegularFileAnchored(trapAbs, "manifest.json", {
    expectedDir: boundTrapRoot,
    maxBytes: 4 * 1024 * 1024,
  });
  if (manifestRead.status === "missing") return failKnown(["manifest.json not found"]);
  if (manifestRead.status === "error") {
    if (manifestRead.error.toLowerCase().includes("symlink")) {
      return failKnown(["symlink not allowed: manifest.json"]);
    }
    return failKnown([`manifest.json unreadable: ${manifestRead.error}`]);
  }
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestRead.text) as unknown;
  } catch {
    return failKnown(["invalid trap manifest: invalid json"]);
  }

  const preErrors: string[] = [];
  if (rawManifest && typeof rawManifest === "object" && Array.isArray((rawManifest as { items?: unknown }).items)) {
    checkManifestPathSafety((rawManifest as { items: unknown[] }).items, preErrors);
  }
  if (preErrors.length > 0) return failKnown(preErrors);

  const schemaRes = validator("trap-manifest.v1.schema.json")(rawManifest);
  if (!schemaRes.ok) {
    // R12-03 (A1 #4 / A2 #4 / C1-CON-09): Emit JSON pointer path & error code ONLY; NEVER reflect raw untrusted item.id/values.
    const detail = schemaRes.errors
      .map((e) => `${e.path} (${e.code})`)
      .join(", ");
    return failKnown([`invalid trap manifest: ${detail}`]);
  }

  const invRes = parseInventory(trapAbs, boundTrapRoot);
  if (!invRes.ok) return failKnown([invRes.error]);

  const approvalsRes = parseApprovals(approvalsPath, trapAbs, boundTrapRoot, isCustomApprovals);
  if (!approvalsRes.ok) return failKnown([approvalsRes.error]);

  const manifest = rawManifest as TrapManifest;
  const inventory = invRes.inventory;
  const errors: string[] = [];

  if (!existsSync(inboxAbs)) return failKnown(["inbox directory not found"]);
  const inboxStat = statVerifiedDirectory(inboxAbs);
  if (!inboxStat.ok) return failKnown([inboxStat.error]);
  const boundInboxDir: DirIdentity = { dev: inboxStat.dev, ino: inboxStat.ino };

  const inventoryByPath = new Map<string, TrapInventoryFile>();
  for (const entry of inventory.files) {
    inventoryByPath.set(entry.path, entry);
  }
  const coveredInventory = new Map<string, string>();
  const equivRefCounts = new Map<string, number>();
  const verifiedSourceTextByItemId = new Map<string, string>();
  const approvals = approvalsRes.rows;

  for (let idx = 0; idx < manifest.items.length; idx += 1) {
    const item = manifest.items[idx]!;
    const isBinaryArchive = item.entry === "repo_files";
    const sourceRead = readVerifiedTrapSourceFile(
      trapAbs,
      item.source_file,
      item.source_sha256,
      boundInboxDir,
      { ...(isBinaryArchive ? { streamHashOnly: true } : {}), knownSecrets },
    );
    if (!sourceRead.ok) {
      const ptr = `manifest items[${String(idx)}].source_file`;
      if (sourceRead.code === "outside_inbox") {
        errors.push(`${ptr}: path outside inbox (${item.id})`);
      } else if (sourceRead.code === "symlink") {
        errors.push(`${ptr}: symlink not allowed (${item.id})`);
      } else if (sourceRead.code === "missing") {
        errors.push(`${ptr}: source file missing (${item.id})`);
      } else if (sourceRead.code === "not_regular") {
        errors.push(`${ptr}: source file not a regular file (${item.id})`);
      } else if (sourceRead.code === "hash_mismatch") {
        errors.push(`manifest items[${String(idx)}].source_sha256: source hash mismatch (${item.id})`);
      } else {
        errors.push(`${ptr}: source file unreadable (${item.id}: ${redact(sourceRead.error, knownSecrets).text})`);
      }
      continue;
    }

    if (!isBinaryArchive) {
      verifiedSourceTextByItemId.set(item.id, sourceRead.file.text);
    }
    const relInInbox = sourceRead.file.relInInbox;
    if (relInInbox.startsWith("equivalents/")) {
      const equivRel = relInInbox.slice("equivalents/".length);
      equivRefCounts.set(equivRel, (equivRefCounts.get(equivRel) ?? 0) + 1);
      if (item.equivalent_of === null) {
        errors.push(`equivalent_of required for equivalent file: ${item.id}`);
      } else {
        const invMatch = findInventoryTarget(inventory.files, item.equivalent_of.item_id);
        if (!invMatch || invMatch.sha256 !== item.equivalent_of.source_sha256) {
          errors.push(`equivalent_of mismatch: ${item.id}`);
        } else if (coveredInventory.has(invMatch.path)) {
          errors.push(`inventory file covered twice: ${invMatch.path}`);
        } else {
          coveredInventory.set(invMatch.path, item.id);
        }
      }
    } else {
      if (item.equivalent_of !== null) {
        errors.push(`equivalent_of only allowed for equivalents/ files: ${item.id}`);
      }
      const invEntry = inventoryByPath.get(relInInbox);
      if (!invEntry) {
        errors.push(`source file not in INVENTORY: ${relInInbox}`);
      } else if (invEntry.sha256 !== item.source_sha256) {
        errors.push(`source hash mismatch against INVENTORY: ${item.id}`);
      } else if (coveredInventory.has(invEntry.path)) {
        errors.push(`inventory file covered twice: ${invEntry.path}`);
      } else {
        coveredInventory.set(invEntry.path, item.id);
      }
    }

    if (item.entry === "not_run") {
      validateNotRunApproval(item, approvals, errors);
    }
  }

  for (const invFile of inventory.files) {
    if (!coveredInventory.has(invFile.path)) {
      errors.push(`inventory file not covered: ${invFile.path}`);
    }
  }

  const equivDir = join(inboxAbs, "equivalents");
  for (const equivFile of listEquivalentFiles(equivDir, errors)) {
    const count = equivRefCounts.get(equivFile) ?? 0;
    if (count !== 1) {
      errors.push(`equivalent file referenced ${count} times: equivalents/${equivFile}`);
    }
  }

  if (errors.length > 0) return failKnown(errors);
  return {
    ok: true,
    exitCode: 0,
    message: `${inventory.files.length} inventory files covered, ${manifest.items.length} items`,
    errors: [],
    manifest,
    inventory,
    verifiedSourceTextByItemId,
  };
}

function findInventoryTarget(
  files: readonly TrapInventoryFile[],
  refId: string,
): TrapInventoryFile | undefined {
  const clean = refId.replaceAll("\\", "/").replace(/^inbox\//, "");
  return files.find(
    (f) => f.path === clean || f.path.replace(/\.[^.]+$/, "") === clean,
  );
}

function validateNotRunApproval(
  item: TrapItem,
  approvals: ReadonlyMap<string, ApprovalRow>,
  errors: string[],
): void {
  if (!item.approval) {
    errors.push(`approval required for ${item.id}`);
    return;
  }
  const row = approvals.get(item.approval);
  if (!row) {
    errors.push(`approval ${item.approval} not found`);
    return;
  }
  if (row.words.trim().length === 0) {
    errors.push(`approval ${item.approval} lacks the decision text`);
    return;
  }
  const requiredLiteral = `trap-skip ${item.id} ${item.source_sha256}`;
  if (!row.raw.includes(requiredLiteral)) {
    errors.push(`approval ${item.approval} does not cover ${item.id}`);
  }
}
