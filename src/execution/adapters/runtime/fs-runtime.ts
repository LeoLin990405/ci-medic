// Filesystem + GitVcs + OutputTranslator implementation of ExecutionRuntimePort (adapter layer).
import { spawnSync } from "node:child_process";
import * as nodeCrypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isSubsecondStartTime } from "../../domain/process-identity.js";

const { createHash } = nodeCrypto;
const nodeCryptoHmac = nodeCrypto as unknown as {
  readonly createHmac: (
    algorithm: string,
    key: Uint8Array,
  ) => { update(data: string): { digest(): Uint8Array } };
  readonly timingSafeEqual: (a: Uint8Array, b: Uint8Array) => boolean;
};
import type {
  ExecutionRuntimePort,
  LauncherRecord,
  PendingOutputReadResult,
  PendingOutputRecord,
  PidRecord,
  ReadTrackedDescendantsOptions,
  RecordReadResult,
  SupervisorL0BreachReadResult,
  TrackedDescendantRecord,
  TrackedDescendantsSnapshot,
} from "../../ports/runtime.js";
import type { Vcs } from "../../ports/vcs.js";
import {
  assertSafeSingleSegmentId,
  atomicSafeWriteFile,
  isSafeDirWithin,
  overwritePreallocatedBinaryFileWithin,
  overwritePreallocatedRegularFileWithin,
  readBoundedRegularFileWithin,
  safeRmWithin,
} from "../fs/safe-fs.js";
import { appendLifecycleEvent, appendLifecycleEventAsync, hostMonotonicMs, readLifecycleStateFromDir } from "../lifecycle/recorder.js";
import { getSupervisorCustodyKeyInfo } from "../process/custody-key-registry.js";
import {
  HOST_CUSTODY_KEYS_DIRNAME,
} from "../process/custody-key-registry.js";
import {
  HOST_RUN_STATE_DIRNAME,
  markLifecycleAuditMissing as writeLifecycleAuditMissingMarker,
  readHostRunState,
  readLifecycleAuditMissing as readLifecycleAuditMissingMarker,
  reconcileExitAuditPendingFromDurableLifecycle,
  updateHostRunState,
} from "../process/host-run-state.js";
import {
  reviewHeadCustodyOutboxId,
  reviewHeadMetaDir,
} from "../../domain/review-phase-custody.js";
import { countWorkspaceChangedFiles, createGitVcs, evaluateWorkspaceSnapshot } from "../vcs/git-vcs.js";
import { createOutputTranslator } from "../worker/output-translator.js";

const MAX_HINT_FILE_BYTES = 16 * 1024;
const MAX_PENDING_OUTPUT_BYTES = 16 * 1024 * 1024;
const PENDING_DIRTY_RESERVED_BYTES = 256;
const PENDING_L0_RESERVED_BYTES = 4096;
const PENDING_STREAM_HEADER_BYTES = 128;
const PENDING_TERMINAL_RESERVED_BYTES = 16 * 1024;
const PENDING_STREAM_MIN_RESERVED_BYTES = 128 * 1024;
const PENDING_STREAM_MAX_RESERVED_BYTES = 4 * 1024 * 1024 + 64 * 1024;
const PENDING_BATCHES_MIN_RESERVED_BYTES = 256 * 1024;
const PENDING_BATCHES_MAX_RESERVED_BYTES = 4 * 1024 * 1024;
const HEX64_SHA_RE = /^[0-9a-f]{64}$/;

interface PendingL0DiskRecord {
  readonly v: 3;
  readonly gen: number;
  readonly writeIntent?: boolean;
  readonly outputPending: boolean;
  readonly artifactStored?: boolean;
  readonly artifactExpected?: boolean;
  readonly batchesSha256?: string;
  readonly streamSha256?: string;
  readonly l0Violation?: PendingOutputRecord["l0Violation"];
  readonly exitReason?: PendingOutputRecord["exitReason"];
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly exitDetail?: string;
  readonly durationMs?: number;
}

type ParsedL0SlotV3 =
  | { readonly kind: "reserved"; readonly gen: 0 }
  | { readonly kind: "active"; readonly record: PendingL0DiskRecord };

interface PendingTerminalDiskRecord {
  readonly version: 2 | 3;
  readonly generation?: number;
  readonly artifactStored: boolean;
  readonly artifactExpected: boolean;
  readonly streamLengthBytes: number;
  readonly streamSha256?: string;
  readonly streamFilePresent: boolean;
  readonly batchesSha256?: string;
  readonly batchesFilePresent: boolean;
  readonly streamMissingReason?: string;
  readonly batchesMissingReason?: string;
  readonly l0Violation?: PendingOutputRecord["l0Violation"];
  readonly exitReason?: PendingOutputRecord["exitReason"];
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly exitDetail?: string;
  readonly durationMs?: number;
}

interface PendingDirtyDiskRecord {
  readonly v: 3;
  readonly gen: number;
  readonly pending: boolean;
}

interface PendingStreamHeaderV3 {
  readonly v: 3;
  readonly gen: number;
  readonly len: number;
  readonly sha256: string;
}

interface PendingBatchesWrapperV3 {
  readonly v: 3;
  readonly gen: number;
  readonly sha256: string;
  readonly batches: PendingOutputRecord["batches"];
}

function sha256HexBytes(bytes: Uint8Array): string {
  const h = createHash("sha256") as unknown as {
    update(data: Uint8Array): { digest(enc: "hex"): string };
  };
  return h.update(bytes).digest("hex");
}

function sha256HexString(text: string): string {
  return sha256HexBytes(Buffer.from(text, "utf8"));
}

function encodeStreamV3Envelope(gen: number, payload: Uint8Array, sha256: string): Uint8Array {
  const headerJson = JSON.stringify({ v: 3, gen, len: payload.byteLength, sha256 });
  const headerBytes = Buffer.from(headerJson, "utf8");
  if (headerBytes.byteLength > PENDING_STREAM_HEADER_BYTES) {
    throw new Error("pending stream v3 header exceeded fixed 128-byte envelope");
  }
  const out = new Uint8Array(PENDING_STREAM_HEADER_BYTES + payload.byteLength);
  out.fill(0x20, 0, PENDING_STREAM_HEADER_BYTES);
  out.set(headerBytes, 0);
  out.set(payload, PENDING_STREAM_HEADER_BYTES);
  return out;
}

function parseStreamV3Header(bytes: Uint8Array): PendingStreamHeaderV3 | null {
  if (bytes.byteLength < PENDING_STREAM_HEADER_BYTES) return null;
  try {
    const headerText = Buffer.from(bytes.subarray(0, PENDING_STREAM_HEADER_BYTES)).toString("utf8").trim();
    const parsed = JSON.parse(headerText) as Partial<PendingStreamHeaderV3>;
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.v === 3 &&
      typeof parsed.gen === "number" &&
      Number.isInteger(parsed.gen) &&
      parsed.gen >= 0 &&
      typeof parsed.len === "number" &&
      Number.isInteger(parsed.len) &&
      parsed.len >= 0 &&
      typeof parsed.sha256 === "string" &&
      HEX64_SHA_RE.test(parsed.sha256)
    ) {
      return { v: 3, gen: parsed.gen, len: parsed.len, sha256: parsed.sha256 };
    }
    return null;
  } catch {
    return null;
  }
}

function parseDirtyV3(bytes: Uint8Array): PendingDirtyDiskRecord | null {
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as Partial<PendingDirtyDiskRecord>;
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.v === 3 &&
      typeof parsed.gen === "number" &&
      Number.isInteger(parsed.gen) &&
      parsed.gen >= 0 &&
      typeof parsed.pending === "boolean"
    ) {
      return { v: 3, gen: parsed.gen, pending: parsed.pending };
    }
    return null;
  } catch {
    return null;
  }
}

function parseBatchesV3(bytes: Uint8Array): PendingBatchesWrapperV3 | null {
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as Partial<PendingBatchesWrapperV3>;
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.v === 3 &&
      typeof parsed.gen === "number" &&
      Number.isInteger(parsed.gen) &&
      parsed.gen >= 0 &&
      typeof parsed.sha256 === "string" &&
      HEX64_SHA_RE.test(parsed.sha256) &&
      Array.isArray(parsed.batches)
    ) {
      return { v: 3, gen: parsed.gen, sha256: parsed.sha256, batches: parsed.batches };
    }
    return null;
  } catch {
    return null;
  }
}

function isValidL0ViolationObject(v: unknown): v is NonNullable<PendingOutputRecord["l0Violation"]> {
  if (!v || typeof v !== "object") return false;
  const obj = v as { resource?: unknown; observed?: unknown; threshold?: unknown };
  return (
    (obj.resource === "cpu" ||
      obj.resource === "memory" ||
      obj.resource === "pids" ||
      obj.resource === "disk" ||
      obj.resource === "output") &&
    typeof obj.observed === "number" &&
    Number.isFinite(obj.observed) &&
    typeof obj.threshold === "number" &&
    Number.isFinite(obj.threshold)
  );
}

function parseTerminalReservedV3(bytes: Uint8Array): boolean {
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as {
      __reserved?: unknown;
      v?: unknown;
      gen?: unknown;
      version?: unknown;
    };
    return Boolean(
      parsed &&
        typeof parsed === "object" &&
        parsed.__reserved === true &&
        parsed.v === 3 &&
        parsed.gen === 0 &&
        parsed.version === undefined,
    );
  } catch {
    return false;
  }
}

function parseL0SlotV3(bytes: Uint8Array): ParsedL0SlotV3 | null {
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as Partial<PendingL0DiskRecord> & {
      __reserved?: unknown;
    };
    if (!parsed || typeof parsed !== "object" || parsed.v !== 3) return null;
    if (
      parsed.__reserved === true &&
      parsed.gen === 0 &&
      parsed.l0Violation === undefined &&
      parsed.writeIntent === undefined
    ) {
      return { kind: "reserved", gen: 0 };
    }
    if (
      typeof parsed.gen !== "number" ||
      !Number.isInteger(parsed.gen) ||
      parsed.gen < 1 ||
      typeof parsed.outputPending !== "boolean"
    ) {
      return null;
    }
    if (parsed.l0Violation !== undefined && !isValidL0ViolationObject(parsed.l0Violation)) {
      return null;
    }
    if (parsed.writeIntent !== undefined && typeof parsed.writeIntent !== "boolean") {
      return null;
    }
    if (parsed.batchesSha256 !== undefined && (typeof parsed.batchesSha256 !== "string" || !HEX64_SHA_RE.test(parsed.batchesSha256))) {
      return null;
    }
    if (parsed.streamSha256 !== undefined && (typeof parsed.streamSha256 !== "string" || !HEX64_SHA_RE.test(parsed.streamSha256))) {
      return null;
    }
    return {
      kind: "active",
      record: {
        v: 3,
        gen: parsed.gen,
        ...(parsed.writeIntent !== undefined ? { writeIntent: parsed.writeIntent } : {}),
        outputPending: parsed.outputPending,
        ...(typeof parsed.artifactStored === "boolean" ? { artifactStored: parsed.artifactStored } : {}),
        ...(typeof parsed.artifactExpected === "boolean" ? { artifactExpected: parsed.artifactExpected } : {}),
        ...(parsed.batchesSha256 !== undefined ? { batchesSha256: parsed.batchesSha256 } : {}),
        ...(parsed.streamSha256 !== undefined ? { streamSha256: parsed.streamSha256 } : {}),
        ...(parsed.l0Violation !== undefined ? { l0Violation: parsed.l0Violation } : {}),
        ...(typeof parsed.exitReason === "string" ? { exitReason: parsed.exitReason } : {}),
        ...(typeof parsed.exitCode === "number" || parsed.exitCode === null ? { exitCode: parsed.exitCode } : {}),
        ...(typeof parsed.signal === "string" || parsed.signal === null ? { signal: parsed.signal } : {}),
        ...(typeof parsed.exitDetail === "string" ? { exitDetail: parsed.exitDetail } : {}),
        ...(typeof parsed.durationMs === "number" ? { durationMs: parsed.durationMs } : {}),
      },
    };
  } catch {
    return null;
  }
}

function computePendingSlotCapacities(opts?: { readonly maxOutputBytes?: number }, defaultQuota?: number): {
  readonly streamReserve: number;
  readonly batchesReserve: number;
} {
  const hasExplicit = opts?.maxOutputBytes !== undefined;
  const quota = Math.max(0, Math.floor(opts?.maxOutputBytes ?? defaultQuota ?? 0));
  const streamBase =
    hasExplicit || defaultQuota !== undefined
      ? Math.max(quota + 4096, PENDING_STREAM_MIN_RESERVED_BYTES)
      : PENDING_STREAM_MIN_RESERVED_BYTES;
  const batchesBase =
    hasExplicit || defaultQuota !== undefined
      ? Math.max(quota * 2 + 64 * 1024, PENDING_BATCHES_MIN_RESERVED_BYTES)
      : PENDING_BATCHES_MIN_RESERVED_BYTES;
  return {
    streamReserve: Math.min(streamBase, PENDING_STREAM_MAX_RESERVED_BYTES) + PENDING_STREAM_HEADER_BYTES,
    batchesReserve: Math.min(batchesBase, PENDING_BATCHES_MAX_RESERVED_BYTES),
  };
}

function readJsonPidRecordState(trustedRoot: string, filePath: string): RecordReadResult<PidRecord> {
  const read = readBoundedRegularFileWithin(trustedRoot, filePath, MAX_HINT_FILE_BYTES);
  if (!read.ok) {
    return read.code === "ENOENT" ? { status: "missing" } : { status: "corrupt" };
  }
  try {
    const parsed = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as Partial<PidRecord>;
    if (
      typeof parsed.pgid_B === "number" &&
      Number.isInteger(parsed.pgid_B) &&
      parsed.pgid_B > 0 &&
      typeof parsed.leader_pid === "number" &&
      Number.isInteger(parsed.leader_pid) &&
      parsed.leader_pid > 0 &&
      // R8-02 (A1 #3 / R45b②): Group B leader_pid MUST equal pgid_B!
      parsed.leader_pid === parsed.pgid_B &&
      typeof parsed.leader_start === "string" &&
      parsed.leader_start.length > 0 &&
      typeof parsed.outbox_id === "string" &&
      parsed.outbox_id.length > 0
    ) {
      return {
        status: "ok",
        record: {
          pgid_B: parsed.pgid_B,
          leader_pid: parsed.leader_pid,
          leader_start: parsed.leader_start,
          outbox_id: parsed.outbox_id,
          ...(parsed.custody_armed === true ? { custody_armed: true } : {}),
          ...(parsed.l0_breach_reserved === true ? { l0_breach_reserved: true } : {}),
          ...(parsed.write_confinement === "seatbelt" || parsed.write_confinement === "none"
            ? { write_confinement: parsed.write_confinement }
            : {}),
        },
      };
    }
    return { status: "corrupt" };
  } catch {
    return { status: "corrupt" };
  }
}

function readJsonLauncherRecordState(trustedRoot: string, filePath: string): RecordReadResult<LauncherRecord> {
  const read = readBoundedRegularFileWithin(trustedRoot, filePath, MAX_HINT_FILE_BYTES);
  if (!read.ok) {
    return read.code === "ENOENT" ? { status: "missing" } : { status: "corrupt" };
  }
  try {
    const parsed = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as Partial<LauncherRecord>;
    if (
      typeof parsed.launcher_pid === "number" &&
      Number.isInteger(parsed.launcher_pid) &&
      parsed.launcher_pid > 0 &&
      typeof parsed.pgid_A === "number" &&
      Number.isInteger(parsed.pgid_A) &&
      parsed.pgid_A > 0 &&
      typeof parsed.launcher_start === "string" &&
      parsed.launcher_start.length > 0 &&
      typeof parsed.outbox_id === "string" &&
      parsed.outbox_id.length > 0
    ) {
      return {
        status: "ok",
        record: {
          launcher_pid: parsed.launcher_pid,
          launcher_start: parsed.launcher_start,
          pgid_A: parsed.pgid_A,
          outbox_id: parsed.outbox_id,
          ...(parsed.write_confinement === "seatbelt" || parsed.write_confinement === "none"
            ? { write_confinement: parsed.write_confinement }
            : {}),
        },
      };
    }
    return { status: "corrupt" };
  } catch {
    return { status: "corrupt" };
  }
}

function readJsonPidRecord(trustedRoot: string, filePath: string): PidRecord | null {
  const res = readJsonPidRecordState(trustedRoot, filePath);
  return res.status === "ok" ? res.record : null;
}

export function createFsExecutionRuntime(
  dataDir: string,
  vcs?: Vcs,
  opts?: { readonly warn?: (event: string, fields?: Record<string, unknown>) => void },
): ExecutionRuntimePort {
  const resolvedVcs = vcs ?? createGitVcs({ dataDir });
  // R31-02 (A2 I4): observable, redacted warning sink for durable signal-audit debt write failures.
  // R32-02 (A1 I-1): when no sink is wired, fall back to a structured stderr line (mirroring
  // emitDefaultSeatbeltFallbackWarn) so a production assembly that omits opts.warn can never silently
  // swallow the only warning channel that reveals a lost signal audit.
  const warn =
    opts?.warn ??
    ((event: string, fields?: Record<string, unknown>): void => {
      try {
        process.stderr.write(
          `${JSON.stringify({ ts: new Date().toISOString(), level: "warn", event, ...(fields ?? {}) })}\n`,
        );
      } catch {
        // ignore stderr write error
      }
    });
  let lifecycleWriteChain: Promise<void> = Promise.resolve();
  const lastGenerationByMetaDir = new Map<string, number>();

  function detectHighestDiskGeneration(metaDir: string): number {
    let maxGen = lastGenerationByMetaDir.get(metaDir) ?? 0;
    const termRead = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "pending-terminal.json"), MAX_HINT_FILE_BYTES);
    if (termRead.ok) {
      try {
        const p = JSON.parse(Buffer.from(termRead.bytes).toString("utf8")) as { generation?: unknown; gen?: unknown };
        if (typeof p.generation === "number" && Number.isInteger(p.generation)) maxGen = Math.max(maxGen, p.generation);
        if (typeof p.gen === "number" && Number.isInteger(p.gen)) maxGen = Math.max(maxGen, p.gen);
      } catch {
        // ignore parse errors while probing max generation
      }
    }
    const dirtyRead = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "pending-dirty.json"), MAX_HINT_FILE_BYTES);
    if (dirtyRead.ok) {
      const d = parseDirtyV3(dirtyRead.bytes);
      if (d) maxGen = Math.max(maxGen, d.gen);
    }
    const streamRead = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "pending-stream.bin"), MAX_PENDING_OUTPUT_BYTES);
    if (streamRead.ok) {
      const sh = parseStreamV3Header(streamRead.bytes);
      if (sh) maxGen = Math.max(maxGen, sh.gen);
    }
    const batchesRead = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "pending-batches.json"), MAX_PENDING_OUTPUT_BYTES);
    if (batchesRead.ok) {
      const bw = parseBatchesV3(batchesRead.bytes);
      if (bw) maxGen = Math.max(maxGen, bw.gen);
    }
    const l0Read = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "pending-l0.json"), MAX_HINT_FILE_BYTES);
    if (l0Read.ok) {
      const l0 = parseL0SlotV3(l0Read.bytes);
      if (l0 && l0.kind === "active") maxGen = Math.max(maxGen, l0.record.gen);
    }
    return maxGen;
  }

  function validatePristineReservedSlots(
    metaDir: string,
    opts?: { readonly maxOutputBytes?: number },
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly status: "corrupt" | "unreadable"; readonly detail: string } {
    const caps = computePendingSlotCapacities(opts);
    const emptyBatchesSha = sha256HexString("[]");
    const emptyStreamSha = sha256HexBytes(new Uint8Array(0));

    const dirtyRead = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "pending-dirty.json"), MAX_HINT_FILE_BYTES);
    if (!dirtyRead.ok) {
      return {
        ok: false,
        status: dirtyRead.code === "READ_ERROR" ? "unreadable" : "corrupt",
        detail: `pending-dirty slot invalid: ${dirtyRead.detail}`,
      };
    }
    const dirty = parseDirtyV3(dirtyRead.bytes);
    if (!dirty || dirty.gen !== 0 || dirty.pending || dirtyRead.bytes.byteLength < PENDING_DIRTY_RESERVED_BYTES) {
      return { ok: false, status: "corrupt", detail: "pending-dirty slot format, generation, or capacity invalid" };
    }

    const termRead = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "pending-terminal.json"), MAX_HINT_FILE_BYTES);
    if (!termRead.ok) {
      return {
        ok: false,
        status: termRead.code === "READ_ERROR" ? "unreadable" : "corrupt",
        detail: `pending-terminal slot invalid: ${termRead.detail}`,
      };
    }
    if (!parseTerminalReservedV3(termRead.bytes) || termRead.bytes.byteLength < PENDING_TERMINAL_RESERVED_BYTES) {
      return { ok: false, status: "corrupt", detail: "pending-terminal slot format, generation, or capacity invalid" };
    }

    const batchesRead = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "pending-batches.json"), MAX_PENDING_OUTPUT_BYTES);
    if (!batchesRead.ok) {
      return {
        ok: false,
        status: batchesRead.code === "READ_ERROR" ? "unreadable" : "corrupt",
        detail: `pending-batches slot invalid: ${batchesRead.detail}`,
      };
    }
    const bw = parseBatchesV3(batchesRead.bytes);
    if (
      !bw ||
      bw.gen !== 0 ||
      bw.batches.length !== 0 ||
      bw.sha256 !== emptyBatchesSha ||
      batchesRead.bytes.byteLength < caps.batchesReserve
    ) {
      return { ok: false, status: "corrupt", detail: "pending-batches slot format, generation, digest, or capacity invalid" };
    }

    const streamRead = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "pending-stream.bin"), MAX_PENDING_OUTPUT_BYTES);
    if (!streamRead.ok) {
      return {
        ok: false,
        status: streamRead.code === "READ_ERROR" ? "unreadable" : "corrupt",
        detail: `pending-stream slot invalid: ${streamRead.detail}`,
      };
    }
    const sh = parseStreamV3Header(streamRead.bytes);
    if (
      !sh ||
      sh.gen !== 0 ||
      sh.len !== 0 ||
      sh.sha256 !== emptyStreamSha ||
      streamRead.bytes.byteLength < caps.streamReserve
    ) {
      return { ok: false, status: "corrupt", detail: "pending-stream slot format, generation, digest, or capacity invalid" };
    }

    const l0Read = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "pending-l0.json"), MAX_HINT_FILE_BYTES);
    if (!l0Read.ok) {
      return {
        ok: false,
        status: l0Read.code === "READ_ERROR" ? "unreadable" : "corrupt",
        detail: `pending-l0 slot invalid: ${l0Read.detail}`,
      };
    }
    const l0 = parseL0SlotV3(l0Read.bytes);
    if (!l0 || l0.kind !== "reserved" || l0Read.bytes.byteLength < PENDING_L0_RESERVED_BYTES) {
      return { ok: false, status: "corrupt", detail: "pending-l0 slot format, generation, or capacity invalid" };
    }

    return { ok: true };
  }

  function writeTextWithPreallocFallback(targetPath: string, serialized: string): { readonly ok: true } | { readonly ok: false; readonly err: unknown } {
    try {
      atomicSafeWriteFile(dataDir, targetPath, serialized, 0o600);
      return { ok: true };
    } catch (err) {
      if (overwritePreallocatedRegularFileWithin(dataDir, targetPath, serialized)) {
        return { ok: true };
      }
      return { ok: false, err };
    }
  }

  return {
    writeReleaseAuth(metaDir: string, run: "worker" | "base" | "head", authorizedAt: string): void {
      const authPath = path.join(metaDir, "release_authorized");
      atomicSafeWriteFile(dataDir, authPath, JSON.stringify({ run, authorized_at: authorizedAt }), 0o600);
      const inferredOutboxId = path.basename(metaDir);
      if (inferredOutboxId) {
        try {
          updateHostRunState(dataDir, inferredOutboxId, {
            released: true,
            released_at: authorizedAt,
            custody_required: true,
          });
        } catch {
          // Best-effort sync when host run state already exists for this outbox
        }
      }
    },

    readReleaseAuthState(metaDir: string) {
      const read = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "release_authorized"), MAX_HINT_FILE_BYTES);
      if (!read.ok) {
        if (read.code === "ENOENT") {
          return { status: "missing" as const };
        }
        return { status: "unreadable" as const, detail: `${read.code}: ${read.detail}` };
      }
      try {
        const parsed = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as {
          run?: unknown;
          authorized_at?: unknown;
        };
        if (
          parsed &&
          typeof parsed === "object" &&
          (parsed.run === "worker" || parsed.run === "base" || parsed.run === "head") &&
          typeof parsed.authorized_at === "string" &&
          parsed.authorized_at.length > 0
        ) {
          return { status: "present" as const };
        }
        return { status: "unreadable" as const, detail: "corrupt release_authorized record" };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "unreadable" as const, detail: `corrupt release_authorized JSON: ${msg}` };
      }
    },

    hasReleaseAuth(metaDir: string): boolean {
      const st = this.readReleaseAuthState?.(metaDir);
      return st?.status === "present";
    },

    writeReviewTestGlobs(metaDir: string, testGlobs: readonly string[]): void {
      const bindingPath = path.join(metaDir, "review-binding.json");
      atomicSafeWriteFile(
        dataDir,
        bindingPath,
        JSON.stringify({ v: 1, test_globs: [...testGlobs] }),
        0o600,
      );
    },

    readReviewTestGlobsState(metaDir: string) {
      const read = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "review-binding.json"), MAX_HINT_FILE_BYTES);
      if (!read.ok) {
        if (read.code === "ENOENT") {
          return { status: "missing" as const };
        }
        return { status: "corrupt" as const, detail: `${read.code}: ${read.detail}` };
      }
      try {
        const parsed = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as {
          v?: unknown;
          test_globs?: unknown;
        };
        if (
          parsed &&
          typeof parsed === "object" &&
          parsed.v === 1 &&
          Array.isArray(parsed.test_globs) &&
          parsed.test_globs.every((g) => typeof g === "string" && g.length > 0)
        ) {
          return { status: "ok" as const, testGlobs: [...(parsed.test_globs as string[])] };
        }
        return { status: "corrupt" as const, detail: "corrupt review-binding.json payload" };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "corrupt" as const, detail: `corrupt review-binding.json JSON: ${msg}` };
      }
    },

    readWorkerPid(metaDir: string): PidRecord | null {
      return readJsonPidRecord(dataDir, path.join(metaDir, "worker.pid"));
    },

    readReviewPid(metaDir: string): PidRecord | null {
      return readJsonPidRecord(dataDir, path.join(metaDir, "review.pid"));
    },

    readWorkerPidState(metaDir: string): RecordReadResult<PidRecord> {
      return readJsonPidRecordState(dataDir, path.join(metaDir, "worker.pid"));
    },

    readHostRunState(outboxId: string) {
      return readHostRunState(dataDir, outboxId);
    },

    markHostL0Unresolved(outboxId: string, state: "armed" | "breach_pending" | "breached" = "armed"): void {
      try {
        updateHostRunState(dataDir, outboxId, {
          l0_state: state,
          l0_breach_unresolved: true,
        });
      } catch {
        // Best-effort host mirror; primary l0-breach.json / .host-l0-unpersisted remains on disk
      }
    },

    markLifecycleAuditMissing(outboxId: string): void {
      writeLifecycleAuditMissingMarker(dataDir, outboxId);
    },

    readLifecycleAuditMissing(outboxId: string): boolean {
      return readLifecycleAuditMissingMarker(dataDir, outboxId);
    },

    reconcileExitAuditPending(goalId: string, outboxId: string): boolean {
      return reconcileExitAuditPendingFromDurableLifecycle(dataDir, goalId, outboxId);
    },

    hasLifecycleNotifiedOrStart(goalId: string, outboxId: string, phase?: "base" | "head"): boolean {
      const life = readLifecycleStateFromDir(dataDir, goalId);
      if (life.status === "corrupt") {
        // Corrupt lifecycle log -> fail closed (assume released so custody proof is required!)
        return true;
      }
      if (life.status === "missing") return false;
      return life.records.some(
        (r) =>
          r.outbox_id === outboxId &&
          (r.kind === "notified" || r.kind === "start") &&
          // R20-04 (A2 #4): phase-isolated custody; legacy untagged rows count as `base` only.
          (phase === undefined || (r.phase ?? "base") === phase),
      );
    },

    hasMetaDir(metaDir: string): boolean {
      return isSafeDirWithin(dataDir, metaDir);
    },

    readTrackedDescendants(metaDir: string, opts?: ReadTrackedDescendantsOptions): TrackedDescendantsSnapshot {
      const requireLedger = opts?.requireLedger === true;
      const requireDrained = opts?.requireDrained === true;
      const read = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "descendants.jsonl"), 1024 * 1024);
      if (!read.ok) {
        if (read.code === "ENOENT") {
          return requireLedger ? { entries: [], missing: true, corrupt: true } : { entries: [] };
        }
        return { entries: [], corrupt: true };
      }
      const raw = Buffer.from(read.bytes).toString("utf8");
      const outboxId = opts?.outboxId ?? path.basename(metaDir);
      let hmacKey = "";
      let keySource: "memory" | "disk" | "explicit" | undefined;
      let diskSealVerified = false;
      if (typeof opts?.custodyHmacKey === "string" && /^[0-9a-f]{64}$/i.test(opts.custodyHmacKey)) {
        hmacKey = opts.custodyHmacKey.toLowerCase();
        const memInfo = outboxId
          ? getSupervisorCustodyKeyInfo(outboxId, dataDir, { allowDiskFallback: false })
          : undefined;
        keySource = memInfo?.source === "memory" && memInfo.key === hmacKey ? "memory" : "explicit";
      } else if (outboxId) {
        // R18-02 (A1 #2, A2 #3): Allow disk fallback on Darwin Seatbelt IF AND ONLY IF `.host-run-state`
        // + `.host-custody-keys` pass timing-safe `host_seal_hmac` verification against the host-only master secret!
        const hostState = readHostRunState(dataDir, outboxId);
        if (hostState.status === "corrupt") {
          return {
            entries: [],
            corrupt: true,
            structuralCorrupt: true,
            unauthenticated: true,
          };
        }
        const keyInfo = getSupervisorCustodyKeyInfo(outboxId, dataDir, {
          allowDiskFallback: true,
          ...(opts?.probeSeatbeltFn ? { probeSeatbeltFn: opts.probeSeatbeltFn } : {}),
        });
        if (keyInfo && /^[0-9a-f]{64}$/i.test(keyInfo.key)) {
          hmacKey = keyInfo.key.toLowerCase();
          keySource = keyInfo.source;
          diskSealVerified = keyInfo.source === "disk" && keyInfo.sealVerified === true;
        }
      }

      if (!hmacKey) {
        let sawTrackErr = false;
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed) as { kind?: unknown };
            if (obj && obj.kind === "track_err") sawTrackErr = true;
          } catch {
            // ignore
          }
        }
        return {
          entries: [],
          corrupt: true,
          unauthenticated: true,
          ...(sawTrackErr ? { trackErr: true } : {}),
        };
      }

      const verifyHmac = (payload: string, actualHex: unknown): boolean => {
        if (typeof actualHex !== "string" || !/^[0-9a-f]{64}$/i.test(actualHex)) return false;
        try {
          const expected = nodeCryptoHmac.createHmac("sha256", Buffer.from(hmacKey, "hex")).update(payload).digest();
          const actual = Buffer.from(actualHex.toLowerCase(), "hex");
          return expected.length === actual.length && nodeCryptoHmac.timingSafeEqual(expected, actual);
        } catch {
          return false;
        }
      };

      const expectedRootPid =
        typeof opts?.expectedRootPid === "number" && Number.isInteger(opts.expectedRootPid) && opts.expectedRootPid > 1
          ? opts.expectedRootPid
          : 0;
      const byKey = new Map<string, TrackedDescendantRecord>();
      let trackErr = false;
      let corrupt = false;
      let sawValidInit = false;
      let sawValidDrained = false;
      let ledgerRootPid = expectedRootPid;
      let lastSeq = 0;
      let spawnCount = 0;
      let drainedCount = -1;
      let drainedSeq = -1;

      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let obj: {
          kind?: unknown;
          type?: unknown;
          seq?: unknown;
          count?: unknown;
          pid?: unknown;
          pgid?: unknown;
          root_pid?: unknown;
          leader_start?: unknown;
          start_time?: unknown;
          hmac?: unknown;
        };
        try {
          obj = JSON.parse(trimmed) as typeof obj;
        } catch {
          corrupt = true;
          continue;
        }
        if (!obj || typeof obj !== "object") {
          corrupt = true;
          continue;
        }
        if (obj.kind === "track_err") {
          trackErr = true;
          continue;
        }
        if (obj.kind === "init") {
          const rp =
            typeof obj.root_pid === "number" && Number.isInteger(obj.root_pid) && obj.root_pid > 1 ? obj.root_pid : 0;
          const ls = typeof obj.leader_start === "string" ? obj.leader_start.trim() : "";
          const rootOk = expectedRootPid ? rp === expectedRootPid : rp > 1;
          if (rootOk && ls.length > 0 && verifyHmac(`${outboxId}:init:${rp}:${ls}`, obj.hmac)) {
            sawValidInit = true;
            ledgerRootPid = rp;
          } else {
            corrupt = true;
          }
          continue;
        }
        if (obj.kind === "spawn") {
          const rp =
            typeof obj.root_pid === "number" && Number.isInteger(obj.root_pid) && obj.root_pid > 1 ? obj.root_pid : 0;
          const seq = typeof obj.seq === "number" && Number.isInteger(obj.seq) ? obj.seq : -1;
          const pid = typeof obj.pid === "number" && Number.isInteger(obj.pid) ? obj.pid : -1;
          const st = typeof obj.start_time === "string" ? obj.start_time.trim() : "";
          const rootOk = expectedRootPid ? rp === expectedRootPid : ledgerRootPid ? rp === ledgerRootPid : rp > 1;
          if (
            rootOk &&
            seq > lastSeq &&
            pid > 1 &&
            isSubsecondStartTime(st) &&
            verifyHmac(`${outboxId}:${pid}:${st}:${rp}`, obj.hmac)
          ) {
            lastSeq = seq;
            spawnCount += 1;
            const pgid =
              typeof obj.pgid === "number" && Number.isInteger(obj.pgid) && obj.pgid > 1 ? obj.pgid : undefined;
            byKey.set(`${pid}:${st}`, {
              pid,
              start_time: st,
              ...(pgid !== undefined ? { pgid } : {}),
            });
          } else {
            // Forged/tampered row: NEVER enter entries, ALWAYS fail closed!
            corrupt = true;
          }
          continue;
        }
        if (obj.kind === "drained" || obj.type === "drained") {
          const rp =
            typeof obj.root_pid === "number" && Number.isInteger(obj.root_pid) && obj.root_pid > 1 ? obj.root_pid : 0;
          const cnt = typeof obj.count === "number" && Number.isInteger(obj.count) && obj.count >= 0 ? obj.count : -1;
          const seq = typeof obj.seq === "number" && Number.isInteger(obj.seq) && obj.seq >= 0 ? obj.seq : -1;
          const rootOk = expectedRootPid ? rp === expectedRootPid : ledgerRootPid ? rp === ledgerRootPid : rp > 1;
          if (
            rootOk &&
            cnt >= 0 &&
            seq >= 0 &&
            cnt === spawnCount &&
            seq === lastSeq &&
            verifyHmac(`${outboxId}:drained:${cnt}:${seq}:${rp}`, obj.hmac)
          ) {
            sawValidDrained = true;
            drainedCount = cnt;
            drainedSeq = seq;
          } else {
            corrupt = true;
          }
          continue;
        }
        corrupt = true;
      }

      if (!sawValidInit) {
        corrupt = true;
      }
      if (sawValidDrained && (drainedCount !== spawnCount || drainedSeq !== lastSeq)) {
        corrupt = true;
        sawValidDrained = false;
      }
      const structuralCorrupt = corrupt;
      const undrained = !sawValidDrained;
      if (requireDrained && !sawValidDrained) {
        corrupt = true;
      }

      return {
        entries: Array.from(byKey.values()),
        ...(corrupt ? { corrupt: true } : {}),
        ...(structuralCorrupt ? { structuralCorrupt: true } : {}),
        ...(undrained ? { undrained: true } : {}),
        ...(trackErr ? { trackErr: true } : {}),
        ...(sawValidDrained ? { drained: true } : {}),
        ...(keySource !== undefined ? { keySource } : {}),
        ...(diskSealVerified ? { diskSealVerified: true } : {}),
      };
    },

    readReviewPidState(metaDir: string): RecordReadResult<PidRecord> {
      return readJsonPidRecordState(dataDir, path.join(metaDir, "review.pid"));
    },

    readLauncherRecordState(metaDir: string): RecordReadResult<LauncherRecord> {
      return readJsonLauncherRecordState(dataDir, path.join(metaDir, "launcher.json"));
    },

    hasLauncherRecord(metaDir: string): boolean {
      const res = readJsonLauncherRecordState(dataDir, path.join(metaDir, "launcher.json"));
      return res.status !== "missing";
    },

    reservePendingOutput(metaDir: string, opts?: { readonly maxOutputBytes?: number }): void {
      const { streamReserve, batchesReserve } = computePendingSlotCapacities(opts, 256 * 1024);
      const emptyBatchesSha = sha256HexString("[]");
      const emptyStreamSha = sha256HexBytes(new Uint8Array(0));

      const reserveTextSlot = (
        target: string,
        size: number,
        sentinel: string,
        validateExisting: (bytes: Uint8Array) => boolean,
      ): void => {
        const existing = readBoundedRegularFileWithin(dataDir, target, MAX_PENDING_OUTPUT_BYTES);
        if (existing.ok) {
          if (existing.bytes.byteLength >= size && validateExisting(existing.bytes)) {
            return;
          }
          throw new Error(
            `Cannot reserve pending output slot (${path.basename(target)}): existing slot is invalid or undersized`,
          );
        }
        if (existing.code !== "ENOENT") {
          throw new Error(`Cannot reserve pending output slot (${path.basename(target)}): ${existing.detail}`);
        }
        const buf = new Uint8Array(size);
        buf.fill(0x20);
        buf.set(Buffer.from(sentinel, "utf8"), 0);
        // R11-04 / R12-06 (A1 C7, A2 #3, #6): Fail closed — propagate ENOSPC/EACCES/symlink errors BEFORE beginSpawn!
        atomicSafeWriteFile(dataDir, target, buf, 0o600);
      };

      const reserveBinarySlot = (target: string, size: number): void => {
        const existing = readBoundedRegularFileWithin(dataDir, target, MAX_PENDING_OUTPUT_BYTES);
        if (existing.ok) {
          const sh = parseStreamV3Header(existing.bytes);
          if (
            existing.bytes.byteLength >= size &&
            sh !== null &&
            sh.gen === 0 &&
            sh.len === 0 &&
            sh.sha256 === emptyStreamSha
          ) {
            return;
          }
          throw new Error(
            `Cannot reserve pending output slot (${path.basename(target)}): existing slot is invalid or undersized`,
          );
        }
        if (existing.code !== "ENOENT") {
          throw new Error(`Cannot reserve pending output slot (${path.basename(target)}): ${existing.detail}`);
        }
        const header = encodeStreamV3Envelope(0, new Uint8Array(0), emptyStreamSha);
        const buf = new Uint8Array(Math.max(size, header.byteLength));
        buf.set(header, 0);
        atomicSafeWriteFile(dataDir, target, buf, 0o600);
      };

      reserveTextSlot(
        path.join(metaDir, "pending-dirty.json"),
        PENDING_DIRTY_RESERVED_BYTES,
        JSON.stringify({ v: 3, gen: 0, pending: false }),
        (bytes) => {
          const d = parseDirtyV3(bytes);
          return d !== null && d.gen === 0 && d.pending === false;
        },
      );
      reserveTextSlot(
        path.join(metaDir, "pending-terminal.json"),
        PENDING_TERMINAL_RESERVED_BYTES,
        JSON.stringify({ __reserved: true, v: 3, gen: 0 }),
        (bytes) => parseTerminalReservedV3(bytes),
      );
      reserveTextSlot(
        path.join(metaDir, "pending-batches.json"),
        batchesReserve,
        JSON.stringify({ v: 3, gen: 0, sha256: emptyBatchesSha, batches: [] }),
        (bytes) => {
          const bw = parseBatchesV3(bytes);
          return bw !== null && bw.gen === 0 && bw.batches.length === 0 && bw.sha256 === emptyBatchesSha;
        },
      );
      reserveBinarySlot(path.join(metaDir, "pending-stream.bin"), streamReserve);
      reserveTextSlot(
        path.join(metaDir, "pending-l0.json"),
        PENDING_L0_RESERVED_BYTES,
        JSON.stringify({ __reserved: true, v: 3, gen: 0 }),
        (bytes) => {
          const l0 = parseL0SlotV3(bytes);
          return l0 !== null && l0.kind === "reserved";
        },
      );
    },

    verifyPendingOutputReserved(metaDir: string, opts?: { readonly maxOutputBytes?: number }): boolean {
      return validatePristineReservedSlots(metaDir, opts).ok;
    },

    savePendingOutput(metaDir: string, record: PendingOutputRecord): void {
      const dirtyPath = path.join(metaDir, "pending-dirty.json");
      const terminalPath = path.join(metaDir, "pending-terminal.json");
      const batchesPath = path.join(metaDir, "pending-batches.json");
      const streamPath = path.join(metaDir, "pending-stream.bin");
      const l0Path = path.join(metaDir, "pending-l0.json");

      const nextGen = Math.max(detectHighestDiskGeneration(metaDir) + 1, record.generation ?? 0);
      lastGenerationByMetaDir.set(metaDir, nextGen);

      const streamBytes =
        !record.artifactStored && record.streamBytesBase64 !== undefined
          ? Buffer.from(record.streamBytesBase64, "base64")
          : undefined;
      const artifactExpected =
        record.artifactExpected ?? (!record.artifactStored && streamBytes !== undefined);
      const targetStreamSha = streamBytes !== undefined ? sha256HexBytes(streamBytes) : undefined;
      const targetBatchesSha =
        record.batches.length > 0 ? sha256HexString(JSON.stringify(record.batches)) : undefined;
      const outputPending =
        record.batches.length > 0 ||
        (!record.artifactStored && (streamBytes !== undefined || artifactExpected)) ||
        record.streamMissingReason !== undefined ||
        record.batchesMissingReason !== undefined;

      // Inspect whether a valid prior committed checkpoint already exists on disk before mutating any slot.
      let hasCommittedPrior = false;
      let priorHadL0 = false;
      let priorBatchesSha: string | undefined;
      let priorStreamSha: string | undefined;
      let priorL0Key = "";
      const priorTermRead = readBoundedRegularFileWithin(dataDir, terminalPath, MAX_HINT_FILE_BYTES);
      if (priorTermRead.ok) {
        try {
          const pt = JSON.parse(Buffer.from(priorTermRead.bytes).toString("utf8")) as Partial<PendingTerminalDiskRecord>;
          if (pt && typeof pt === "object" && (pt.version === 2 || pt.version === 3)) {
            hasCommittedPrior = true;
            priorHadL0 = pt.l0Violation !== undefined;
            priorBatchesSha = pt.batchesFilePresent ? pt.batchesSha256 : undefined;
            priorStreamSha = pt.streamFilePresent ? pt.streamSha256 : undefined;
            priorL0Key = pt.l0Violation
              ? `${pt.l0Violation.resource}:${pt.l0Violation.observed}:${pt.l0Violation.threshold}`
              : "";
          }
        } catch {
          // ignore parse error; treated as no committed prior
        }
      }

      const buildL0SlotPayload = (asWriteIntent: boolean): string =>
        JSON.stringify({
          v: 3,
          gen: nextGen,
          ...(asWriteIntent ? { writeIntent: true } : {}),
          outputPending,
          artifactStored: record.artifactStored,
          artifactExpected,
          ...(targetBatchesSha ? { batchesSha256: targetBatchesSha } : {}),
          ...(targetStreamSha ? { streamSha256: targetStreamSha } : {}),
          ...(record.l0Violation ? { l0Violation: record.l0Violation } : {}),
          ...(record.exitReason ? { exitReason: record.exitReason } : {}),
          exitCode: record.exitCode,
          signal: record.signal,
          ...(record.exitDetail ? { exitDetail: record.exitDetail } : {}),
          ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
        });

      // R10-05 / R11-04 / R12-06 / R13-04 (A1 C7, A2 #3, #4, #6): Record durable pre-write intent in pending-dirty.json
      // BEFORE mutating stream/batches/terminal! If pending-dirty.json fails:
      //  1. NEVER touch stream/batches/terminal (preserves any prior committed checkpoint intact!).
      //  2. Persist uncommitted generation write-intent into pre-allocated pending-l0.json whenever disk is at
      //     pristine gen=0 OR this newer generation carries new/changed evidence (non-L0 OR L0) not already
      //     captured in prior committed terminal, so a fresh restart NEVER silently drops gen=2!
      const dirtyPreWrite = writeTextWithPreallocFallback(
        dirtyPath,
        JSON.stringify({ v: 3, gen: nextGen, pending: true }),
      );
      if (!dirtyPreWrite.ok) {
        if (!hasCommittedPrior) {
          writeTextWithPreallocFallback(l0Path, buildL0SlotPayload(record.l0Violation === undefined));
        } else {
          const curL0Field = record.l0Violation
            ? `${record.l0Violation.resource}:${record.l0Violation.observed}:${record.l0Violation.threshold}`
            : "";
          const sameEvidenceOnlyNewL0 =
            record.l0Violation !== undefined &&
            !priorHadL0 &&
            targetBatchesSha === priorBatchesSha &&
            targetStreamSha === priorStreamSha;
          const isPurePostFlushCompaction =
            !outputPending &&
            record.artifactStored === true &&
            curL0Field === priorL0Key;
          if (sameEvidenceOnlyNewL0) {
            writeTextWithPreallocFallback(l0Path, buildL0SlotPayload(false));
          } else if (!isPurePostFlushCompaction) {
            writeTextWithPreallocFallback(l0Path, buildL0SlotPayload(true));
          }
        }
        throw dirtyPreWrite.err;
      }

      let firstError: unknown = null;
      if (record.l0Violation !== undefined) {
        const l0Write = writeTextWithPreallocFallback(l0Path, buildL0SlotPayload(false));
        if (!l0Write.ok) {
          firstError ??= l0Write.err;
        }
      }

      let streamFilePresent = false;
      let streamLengthBytes = 0;
      let streamSha256: string | undefined;
      let streamMissingReason: string | undefined = record.streamMissingReason;

      if (!record.artifactStored && streamBytes !== undefined) {
        streamLengthBytes = streamBytes.byteLength;
        const digest = targetStreamSha ?? sha256HexBytes(streamBytes);
        const envelope = encodeStreamV3Envelope(nextGen, streamBytes, digest);
        try {
          atomicSafeWriteFile(dataDir, streamPath, envelope, 0o600);
          streamFilePresent = true;
          streamSha256 = digest;
          streamMissingReason = undefined;
        } catch (err) {
          if (overwritePreallocatedBinaryFileWithin(dataDir, streamPath, envelope)) {
            streamFilePresent = true;
            streamSha256 = digest;
            streamMissingReason = undefined;
          } else {
            streamFilePresent = false;
            streamSha256 = undefined;
            streamMissingReason = "enospc_stream_unpersisted";
            firstError ??= err;
          }
        }
      }

      let batchesFilePresent = false;
      let batchesSha256: string | undefined;
      let batchesMissingReason: string | undefined = record.batchesMissingReason;
      if (record.batches.length > 0) {
        const digest = targetBatchesSha ?? sha256HexString(JSON.stringify(record.batches));
        const wrappedBatches = JSON.stringify({
          v: 3,
          gen: nextGen,
          sha256: digest,
          batches: record.batches,
        });
        const bWrite = writeTextWithPreallocFallback(batchesPath, wrappedBatches);
        if (bWrite.ok) {
          batchesFilePresent = true;
          batchesSha256 = digest;
          batchesMissingReason = undefined;
        } else {
          batchesFilePresent = false;
          batchesSha256 = undefined;
          batchesMissingReason = "enospc_batches_unpersisted";
          firstError ??= bWrite.err;
        }
      }

      const terminalRecord: PendingTerminalDiskRecord = {
        version: 3,
        generation: nextGen,
        artifactStored: record.artifactStored,
        artifactExpected,
        streamLengthBytes,
        ...(streamSha256 ? { streamSha256 } : {}),
        streamFilePresent,
        ...(batchesSha256 ? { batchesSha256 } : {}),
        batchesFilePresent,
        ...(streamMissingReason ? { streamMissingReason } : {}),
        ...(batchesMissingReason ? { batchesMissingReason } : {}),
        ...(record.l0Violation ? { l0Violation: record.l0Violation } : {}),
        ...(record.exitReason ? { exitReason: record.exitReason } : {}),
        exitCode: record.exitCode,
        signal: record.signal,
        ...(record.exitDetail ? { exitDetail: record.exitDetail } : {}),
        ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
      };
      const serializedTerminal = JSON.stringify(terminalRecord);
      const tWrite = writeTextWithPreallocFallback(terminalPath, serializedTerminal);
      if (tWrite.ok) {
        // Terminal metadata durably committed for nextGen -> clear write-intent flag for nextGen!
        const dirtyClearWrite = writeTextWithPreallocFallback(dirtyPath, JSON.stringify({ v: 3, gen: nextGen, pending: false }));
        if (!dirtyClearWrite.ok) {
          firstError ??= dirtyClearWrite.err;
        }
      } else {
        // Keep pending-dirty.json marked pending=true for nextGen so a fresh executor NEVER reads "missing"!
        firstError ??= tWrite.err;
      }

      // R9-06 / R10-05: NEVER silently report success when stream, batches, or terminal failed to persist!
      if (firstError !== null) {
        throw firstError;
      }
    },

    readPendingOutputState(metaDir: string): PendingOutputReadResult {
      const dirtyPath = path.join(metaDir, "pending-dirty.json");
      const terminalPath = path.join(metaDir, "pending-terminal.json");
      const batchesPath = path.join(metaDir, "pending-batches.json");
      const streamPath = path.join(metaDir, "pending-stream.bin");
      const l0Path = path.join(metaDir, "pending-l0.json");

      // Inspect pending-dirty.json write-intent record
      let dirtyInfo: PendingDirtyDiskRecord | null = null;
      const dirtyRead = readBoundedRegularFileWithin(dataDir, dirtyPath, MAX_HINT_FILE_BYTES);
      if (dirtyRead.ok) {
        dirtyInfo = parseDirtyV3(dirtyRead.bytes);
        if (!dirtyInfo) {
          return { status: "corrupt", detail: "corrupt pending-dirty.json write-intent record" };
        }
      } else if (dirtyRead.code !== "ENOENT") {
        return dirtyRead.code === "READ_ERROR"
          ? { status: "unreadable", detail: dirtyRead.detail }
          : { status: "corrupt", detail: `pending-dirty unreadable: ${dirtyRead.detail}` };
      }

      // Inspect independent pre-allocated pending-l0.json slot
      let l0Slot: ParsedL0SlotV3 | null = null;
      const l0Read = readBoundedRegularFileWithin(dataDir, l0Path, MAX_HINT_FILE_BYTES);
      if (l0Read.ok) {
        l0Slot = parseL0SlotV3(l0Read.bytes);
        if (!l0Slot) {
          return { status: "corrupt", detail: "corrupt pending-l0.json record" };
        }
      } else if (l0Read.code !== "ENOENT") {
        return l0Read.code === "READ_ERROR"
          ? { status: "unreadable", detail: l0Read.detail }
          : { status: "corrupt", detail: `pending-l0 unreadable: ${l0Read.detail}` };
      }

      const termRead = readBoundedRegularFileWithin(dataDir, terminalPath, MAX_HINT_FILE_BYTES);
      let terminalMissingOrReserved = false;

      if (!termRead.ok) {
        if (termRead.code === "ENOENT") {
          terminalMissingOrReserved = true;
        } else if (termRead.code === "READ_ERROR") {
          return { status: "unreadable", detail: termRead.detail };
        } else {
          return { status: "corrupt", detail: termRead.detail };
        }
      }

      let parsedTerm: (Partial<PendingTerminalDiskRecord> & { __reserved?: boolean; gen?: number }) | null = null;
      if (!terminalMissingOrReserved && termRead.ok) {
        try {
          parsedTerm = JSON.parse(Buffer.from(termRead.bytes).toString("utf8")) as Partial<PendingTerminalDiskRecord> & {
            __reserved?: boolean;
            gen?: number;
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { status: "corrupt", detail: `invalid pending-terminal JSON: ${msg}` };
        }
        if (parsedTerm && typeof parsedTerm === "object" && parsedTerm.__reserved === true && parsedTerm.version === undefined) {
          terminalMissingOrReserved = true;
        }
      }

      if (terminalMissingOrReserved) {
        // R12-06 (A1 C7, A2 #6): First check independent durable L0 / write-intent evidence!
        if (l0Slot && l0Slot.kind === "active") {
          const rec = l0Slot.record;
          if (
            rec.l0Violation &&
            !rec.outputPending &&
            !(dirtyInfo && (dirtyInfo.pending || dirtyInfo.gen > 0))
          ) {
            return {
              status: "ok",
              record: {
                batches: [],
                artifactStored: rec.artifactStored ?? true,
                artifactExpected: false,
                l0Violation: rec.l0Violation,
                ...(rec.exitReason ? { exitReason: rec.exitReason } : {}),
                exitCode: rec.exitCode ?? null,
                signal: rec.signal ?? null,
                ...(rec.exitDetail ? { exitDetail: rec.exitDetail } : {}),
                ...(rec.durationMs !== undefined ? { durationMs: rec.durationMs } : {}),
              },
            };
          }
          return {
            status: "corrupt",
            detail: `durable pending-l0 evidence (gen=${rec.gen}, outputPending=${String(rec.outputPending)}) without committed checkpoint`,
          };
        }

        // Check dirty/stream/batches for any uncommitted advancement or partial/corrupt reservation slots!
        if (dirtyInfo && (dirtyInfo.pending || dirtyInfo.gen > 0)) {
          return {
            status: "corrupt",
            detail: `uncommitted pending checkpoint write-intent (gen=${dirtyInfo.gen}, pending=${String(dirtyInfo.pending)}) without committed terminal`,
          };
        }
        const streamProbe = readBoundedRegularFileWithin(dataDir, streamPath, MAX_PENDING_OUTPUT_BYTES);
        if (!streamProbe.ok && streamProbe.code !== "ENOENT") {
          return streamProbe.code === "READ_ERROR"
            ? { status: "unreadable", detail: streamProbe.detail }
            : { status: "corrupt", detail: `pending-stream unreadable: ${streamProbe.detail}` };
        }
        const batchesProbe = readBoundedRegularFileWithin(dataDir, batchesPath, MAX_PENDING_OUTPUT_BYTES);
        if (!batchesProbe.ok && batchesProbe.code !== "ENOENT") {
          return batchesProbe.code === "READ_ERROR"
            ? { status: "unreadable", detail: batchesProbe.detail }
            : { status: "corrupt", detail: `pending-batches unreadable: ${batchesProbe.detail}` };
        }

        const anyV3SlotExists =
          dirtyRead.ok || termRead.ok || streamProbe.ok || batchesProbe.ok || l0Read.ok;
        if (anyV3SlotExists) {
          // If ANY v3 slot exists without a committed terminal, ALL 5 pre-allocated slots MUST be intact
          // at pristine gen=0 with valid format, digests, and minimum capacities! Any missing single slot,
          // 0-byte file, undersized file, or malformed header/JSON is classified as corrupt (NEVER clean missing!).
          const pristine = validatePristineReservedSlots(metaDir);
          if (!pristine.ok) {
            return { status: pristine.status, detail: pristine.detail };
          }
          return { status: "missing", reservedSlotsPresent: true };
        }
      } else if (parsedTerm) {
        if (
          !parsedTerm ||
          typeof parsedTerm !== "object" ||
          (parsedTerm.version !== 2 && parsedTerm.version !== 3) ||
          typeof parsedTerm.artifactStored !== "boolean" ||
          typeof parsedTerm.artifactExpected !== "boolean" ||
          typeof parsedTerm.streamFilePresent !== "boolean" ||
          typeof parsedTerm.batchesFilePresent !== "boolean" ||
          typeof parsedTerm.streamLengthBytes !== "number" ||
          !Number.isInteger(parsedTerm.streamLengthBytes) ||
          parsedTerm.streamLengthBytes < 0
        ) {
          return { status: "corrupt", detail: "missing required pending-terminal fields" };
        }
        if (parsedTerm.l0Violation !== undefined && !isValidL0ViolationObject(parsedTerm.l0Violation)) {
          return { status: "corrupt", detail: "malformed l0Violation field" };
        }

        const isV3 = parsedTerm.version === 3;
        const termGen = isV3 ? parsedTerm.generation : undefined;
        if (isV3 && (typeof termGen !== "number" || !Number.isInteger(termGen) || termGen <= 0)) {
          return { status: "corrupt", detail: "missing or invalid v3 pending-terminal generation" };
        }
        if (isV3 && !dirtyInfo) {
          return { status: "corrupt", detail: "missing pending-dirty.json for v3 checkpoint" };
        }
        if (isV3 && dirtyInfo && termGen !== undefined) {
          if (dirtyInfo.gen > termGen || (dirtyInfo.gen === termGen && dirtyInfo.pending)) {
            return {
              status: "corrupt",
              detail: `mixed-generation checkpoint: dirty gen=${dirtyInfo.gen} (pending=${String(dirtyInfo.pending)}) vs terminal gen=${termGen}`,
            };
          }
        }

        let batches: PendingOutputRecord["batches"] = [];
        if (parsedTerm.batchesFilePresent) {
          const bRead = readBoundedRegularFileWithin(dataDir, batchesPath, MAX_PENDING_OUTPUT_BYTES);
          if (!bRead.ok) {
            if (bRead.code === "READ_ERROR") {
              return { status: "unreadable", detail: bRead.detail };
            }
            return { status: "corrupt", detail: `pending-batches unreadable: ${bRead.detail}` };
          }
          if (isV3) {
            const bw = parseBatchesV3(bRead.bytes);
            if (!bw) {
              return { status: "corrupt", detail: "invalid v3 pending-batches envelope" };
            }
            if (bw.gen !== termGen) {
              return {
                status: "corrupt",
                detail: `mixed-generation pending-batches (gen=${bw.gen} !== terminal gen=${String(termGen)})`,
              };
            }
            const actualBatchesSha = sha256HexString(JSON.stringify(bw.batches));
            if (actualBatchesSha !== bw.sha256 || bw.sha256 !== parsedTerm.batchesSha256) {
              return { status: "corrupt", detail: "pending-batches SHA-256 digest mismatch" };
            }
            batches = bw.batches;
          } else {
            try {
              const parsedBatches = JSON.parse(Buffer.from(bRead.bytes).toString("utf8")) as unknown;
              if (!Array.isArray(parsedBatches)) {
                return { status: "corrupt", detail: "pending-batches is not an array" };
              }
              batches = parsedBatches as PendingOutputRecord["batches"];
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              return { status: "corrupt", detail: `invalid pending-batches JSON: ${msg}` };
            }
          }
        } else if (isV3 && termGen !== undefined) {
          const bProbe = readBoundedRegularFileWithin(dataDir, batchesPath, MAX_PENDING_OUTPUT_BYTES);
          if (bProbe.ok) {
            const bw = parseBatchesV3(bProbe.bytes);
            if (!bw) {
              return { status: "corrupt", detail: "corrupt v3 pending-batches slot" };
            }
            if (bw.gen > termGen) {
              return {
                status: "corrupt",
                detail: `mixed-generation pending-batches (gen=${bw.gen} > terminal gen=${termGen})`,
              };
            }
          } else if (bProbe.code !== "ENOENT") {
            return bProbe.code === "READ_ERROR"
              ? { status: "unreadable", detail: bProbe.detail }
              : { status: "corrupt", detail: `pending-batches unreadable: ${bProbe.detail}` };
          }
        }

        let streamBytesBase64: string | undefined;
        if (parsedTerm.streamFilePresent) {
          const sRead = readBoundedRegularFileWithin(dataDir, streamPath, MAX_PENDING_OUTPUT_BYTES);
          if (!sRead.ok) {
            if (sRead.code === "READ_ERROR") {
              return { status: "unreadable", detail: sRead.detail };
            }
            return { status: "corrupt", detail: `pending-stream unreadable: ${sRead.detail}` };
          }
          if (isV3) {
            const sh = parseStreamV3Header(sRead.bytes);
            if (!sh) {
              return { status: "corrupt", detail: "invalid v3 pending-stream header" };
            }
            if (sh.gen !== termGen) {
              return {
                status: "corrupt",
                detail: `mixed-generation pending-stream (gen=${sh.gen} !== terminal gen=${String(termGen)})`,
              };
            }
            if (sh.len !== parsedTerm.streamLengthBytes) {
              return {
                status: "corrupt",
                detail: `pending-stream length mismatch (${sh.len} !== ${parsedTerm.streamLengthBytes})`,
              };
            }
            if (sRead.bytes.byteLength < PENDING_STREAM_HEADER_BYTES + sh.len) {
              return {
                status: "corrupt",
                detail: `pending-stream truncated (${sRead.bytes.byteLength} < ${PENDING_STREAM_HEADER_BYTES + sh.len})`,
              };
            }
            const payload = sRead.bytes.subarray(PENDING_STREAM_HEADER_BYTES, PENDING_STREAM_HEADER_BYTES + sh.len);
            const actualSha = sha256HexBytes(payload);
            if (actualSha !== sh.sha256 || sh.sha256 !== parsedTerm.streamSha256) {
              return { status: "corrupt", detail: "pending-stream SHA-256 digest mismatch" };
            }
            streamBytesBase64 = Buffer.from(payload).toString("base64");
          } else {
            if (sRead.bytes.byteLength < parsedTerm.streamLengthBytes) {
              return {
                status: "corrupt",
                detail: `pending-stream truncated (${sRead.bytes.byteLength} < ${parsedTerm.streamLengthBytes})`,
              };
            }
            streamBytesBase64 = Buffer.from(sRead.bytes.subarray(0, parsedTerm.streamLengthBytes)).toString("base64");
          }
        } else if (isV3 && termGen !== undefined) {
          const sProbe = readBoundedRegularFileWithin(dataDir, streamPath, MAX_PENDING_OUTPUT_BYTES);
          if (sProbe.ok) {
            const sh = parseStreamV3Header(sProbe.bytes);
            if (!sh) {
              return { status: "corrupt", detail: "corrupt v3 pending-stream slot" };
            }
            if (sh.gen > termGen) {
              return {
                status: "corrupt",
                detail: `mixed-generation pending-stream (gen=${sh.gen} > terminal gen=${termGen})`,
              };
            }
          } else if (sProbe.code !== "ENOENT") {
            return sProbe.code === "READ_ERROR"
              ? { status: "unreadable", detail: sProbe.detail }
              : { status: "corrupt", detail: `pending-stream unreadable: ${sProbe.detail}` };
          }
        }

        let effectiveL0 = parsedTerm.l0Violation;
        let effectiveExitReason = typeof parsedTerm.exitReason === "string" ? parsedTerm.exitReason : undefined;
        let effectiveExitCode = typeof parsedTerm.exitCode === "number" ? parsedTerm.exitCode : null;
        let effectiveSignal = typeof parsedTerm.signal === "string" ? parsedTerm.signal : null;
        let effectiveExitDetail = typeof parsedTerm.exitDetail === "string" ? parsedTerm.exitDetail : undefined;
        let effectiveDurationMs = typeof parsedTerm.durationMs === "number" ? parsedTerm.durationMs : undefined;

        let unpersistedNewerGen: number | undefined;
        if (isV3 && termGen !== undefined && l0Slot && l0Slot.kind === "active" && l0Slot.record.gen > termGen) {
          const l0Rec = l0Slot.record;
          const committedBatchesSha = parsedTerm.batchesFilePresent ? parsedTerm.batchesSha256 : undefined;
          const committedStreamSha = parsedTerm.streamFilePresent ? parsedTerm.streamSha256 : undefined;
          if (
            l0Rec.writeIntent !== true &&
            l0Rec.l0Violation &&
            l0Rec.batchesSha256 === committedBatchesSha &&
            l0Rec.streamSha256 === committedStreamSha
          ) {
            effectiveL0 = l0Rec.l0Violation;
            effectiveExitReason = l0Rec.exitReason ?? effectiveExitReason;
            effectiveExitCode = l0Rec.exitCode !== undefined ? l0Rec.exitCode : effectiveExitCode;
            effectiveSignal = l0Rec.signal !== undefined ? l0Rec.signal : effectiveSignal;
            effectiveExitDetail = l0Rec.exitDetail ?? effectiveExitDetail;
            effectiveDurationMs = l0Rec.durationMs ?? effectiveDurationMs;
          } else if (l0Rec.writeIntent === true) {
            // R13-04 (A2 #4): Prior committed generation remains 100% intact & readable on disk while
            // explicitly surfacing the unpersisted newer generation so restart fails closed & same-process
            // recovery prefers inMemory gen > disk gen!
            unpersistedNewerGen = l0Rec.gen;
          } else {
            return {
              status: "corrupt",
              detail: `newer pending-l0 evidence (gen=${l0Rec.gen}) conflicts with committed pending-terminal (gen=${termGen})`,
            };
          }
        }

        return {
          status: "ok",
          record: {
            batches,
            ...(streamBytesBase64 !== undefined ? { streamBytesBase64 } : {}),
            artifactStored: parsedTerm.artifactStored,
            artifactExpected: parsedTerm.artifactExpected,
            ...(typeof parsedTerm.streamMissingReason === "string"
              ? { streamMissingReason: parsedTerm.streamMissingReason }
              : {}),
            ...(typeof parsedTerm.batchesMissingReason === "string"
              ? { batchesMissingReason: parsedTerm.batchesMissingReason }
              : {}),
            ...(effectiveL0 ? { l0Violation: effectiveL0 } : {}),
            ...(effectiveExitReason ? { exitReason: effectiveExitReason } : {}),
            exitCode: effectiveExitCode,
            signal: effectiveSignal,
            ...(effectiveExitDetail ? { exitDetail: effectiveExitDetail } : {}),
            ...(effectiveDurationMs !== undefined ? { durationMs: effectiveDurationMs } : {}),
            ...(termGen !== undefined ? { generation: termGen } : {}),
            ...(unpersistedNewerGen !== undefined ? { unpersistedNewerGen } : {}),
          },
        };
      }

      // Legacy single-file fallback (`pending-output.json`) when zero v3 slots exist
      const target = path.join(metaDir, "pending-output.json");
      const read = readBoundedRegularFileWithin(dataDir, target, MAX_PENDING_OUTPUT_BYTES);
      if (!read.ok) {
        if (read.code === "ENOENT") return { status: "missing", reservedSlotsPresent: false };
        if (read.code === "READ_ERROR") {
          return { status: "unreadable", detail: read.detail };
        }
        return { status: "corrupt", detail: read.detail };
      }
      const raw = Buffer.from(read.bytes).toString("utf8");
      let parsed: Partial<PendingOutputRecord> & { __reserved?: boolean };
      try {
        parsed = JSON.parse(raw) as Partial<PendingOutputRecord> & { __reserved?: boolean };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "corrupt", detail: `invalid JSON: ${msg}` };
      }
      if (parsed && typeof parsed === "object" && parsed.__reserved === true && parsed.batches === undefined) {
        return { status: "missing", reservedSlotsPresent: true };
      }
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !Array.isArray(parsed.batches) ||
        typeof parsed.artifactStored !== "boolean"
      ) {
        return { status: "corrupt", detail: "missing required pending-output fields" };
      }
      if (parsed.l0Violation !== undefined) {
        const v = parsed.l0Violation;
        if (
          !v ||
          typeof v !== "object" ||
          typeof v.resource !== "string" ||
          typeof v.observed !== "number" ||
          typeof v.threshold !== "number"
        ) {
          return { status: "corrupt", detail: "malformed l0Violation field" };
        }
      }
      return {
        status: "ok",
        record: {
          batches: parsed.batches,
          ...(typeof parsed.streamBytesBase64 === "string"
            ? { streamBytesBase64: parsed.streamBytesBase64 }
            : {}),
          artifactStored: parsed.artifactStored,
          ...(typeof parsed.artifactExpected === "boolean" ? { artifactExpected: parsed.artifactExpected } : {}),
          ...(typeof parsed.streamMissingReason === "string"
            ? { streamMissingReason: parsed.streamMissingReason }
            : {}),
          ...(typeof parsed.batchesMissingReason === "string"
            ? { batchesMissingReason: parsed.batchesMissingReason }
            : {}),
          ...(parsed.l0Violation ? { l0Violation: parsed.l0Violation } : {}),
          ...(typeof parsed.exitReason === "string" ? { exitReason: parsed.exitReason } : {}),
          exitCode: typeof parsed.exitCode === "number" ? parsed.exitCode : null,
          signal: typeof parsed.signal === "string" ? parsed.signal : null,
          ...(typeof parsed.exitDetail === "string" ? { exitDetail: parsed.exitDetail } : {}),
          ...(typeof parsed.durationMs === "number" ? { durationMs: parsed.durationMs } : {}),
        },
      };
    },

    readPendingOutput(metaDir: string): PendingOutputRecord | null {
      const state = this.readPendingOutputState?.(metaDir);
      return state && state.status === "ok" ? state.record : null;
    },

    readSupervisorL0BreachState(metaDir: string, expectedOutboxId?: string): SupervisorL0BreachReadResult {
      // R14-05 (A1 C5, A2 #6): Check host-level unpersisted-L0 marker first (covers double-fault where BOTH
      // l0-breach.json overwrite AND unlink failed!).
      const effectiveOutboxId =
        typeof expectedOutboxId === "string" && expectedOutboxId.length > 0 ? expectedOutboxId : undefined;
      if (
        effectiveOutboxId &&
        effectiveOutboxId !== "." &&
        effectiveOutboxId !== ".." &&
        !effectiveOutboxId.includes("..") &&
        /^[A-Za-z0-9._-]+$/.test(effectiveOutboxId)
      ) {
        const unpersistedPath = path.join(dataDir, ".host-l0-unpersisted", `${effectiveOutboxId}.json`);
        const markerRead = readBoundedRegularFileWithin(dataDir, unpersistedPath, MAX_HINT_FILE_BYTES);
        if (markerRead.ok || markerRead.code !== "ENOENT") {
          return {
            status: "corrupt",
            detail: `supervisor L0 breach persistence failed for outbox ${effectiveOutboxId}`,
          };
        }
      }

      const read = readBoundedRegularFileWithin(dataDir, path.join(metaDir, "l0-breach.json"), MAX_HINT_FILE_BYTES);
      if (!read.ok) {
        if (read.code === "ENOENT") {
          return { status: "missing" };
        }
        return { status: "corrupt", detail: `l0-breach.json unreadable: ${read.detail}` };
      }
      try {
        const parsed = JSON.parse(Buffer.from(read.bytes).toString("utf8").trim()) as {
          v?: unknown;
          state?: unknown;
          outbox_id?: unknown;
          resource?: unknown;
          observed?: unknown;
          threshold?: unknown;
        };
        if (!parsed || typeof parsed !== "object" || parsed.v !== 1) {
          return { status: "corrupt", detail: "malformed l0-breach.json header" };
        }
        // R14-05 (A1 C5): Strictly enforce outbox_id identity binding when expectedOutboxId is supplied!
        if (effectiveOutboxId !== undefined && parsed.outbox_id !== effectiveOutboxId) {
          return {
            status: "corrupt",
            detail: `l0-breach.json outbox_id mismatch (expected=${effectiveOutboxId}, got=${String(parsed.outbox_id)})`,
          };
        }
        if (parsed.state === "none") {
          return { status: "none" };
        }
        if (parsed.state === "armed") {
          return { status: "armed" };
        }
        if (parsed.state === "breach_pending") {
          return {
            status: "breach_pending",
            ...(typeof parsed.resource === "string" && parsed.resource.length > 0
              ? { resource: parsed.resource }
              : {}),
          };
        }
        if ((parsed.state === "breached" || parsed.state === undefined) && isValidL0ViolationObject(parsed)) {
          return {
            status: "ok",
            violation: {
              resource: parsed.resource,
              observed: parsed.observed,
              threshold: parsed.threshold,
            },
          };
        }
        return { status: "corrupt", detail: "malformed l0-breach.json payload" };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "corrupt", detail: `invalid l0-breach.json JSON: ${msg}` };
      }
    },

    clearPendingOutput(metaDir: string): void {
      lastGenerationByMetaDir.delete(metaDir);
      for (const name of [
        "pending-dirty.json",
        "pending-l0.json",
        "pending-terminal.json",
        "pending-batches.json",
        "pending-stream.bin",
        "pending-output.json",
        "l0-breach.json",
      ]) {
        const target = path.join(metaDir, name);
        try {
          safeRmWithin(dataDir, target);
        } catch {
          // Ignore ENOENT / cleanup race
        }
      }
    },

    recordSignalLifecycle(params): Promise<void> {
      const row = {
        kind: "signal" as const,
        role: params.role,
        goal_id: params.goalId,
        task_id: params.taskId,
        outbox_id: params.outboxId,
        pgid: params.pgid,
        signal: params.signal,
        source: "supervisor" as const,
        ...(params.phase !== undefined ? { phase: params.phase } : {}),
        monotonic_ms: params.monotonicMs ?? hostMonotonicMs(),
        wall_ts: params.wallTs ?? new Date().toISOString(),
      };
      const next = lifecycleWriteChain
        .then(() => appendLifecycleEventAsync(dataDir, row, { fsync: true }))
        .catch(() => {
          // Lifecycle log fault must NEVER prevent independent stop/recovery from completing
        });
      lifecycleWriteChain = next;
      return next;
    },

    // R30-01 (A1 #1 / A2 #2): synchronous durable persistence of a signal-audit obligation that the
    // bounded stop path could not flush asynchronously before its monotonic deadline. Bypasses the
    // async write chain (which may be stalled) and fsyncs the row directly so the debt is never lost.
    recordSignalLifecycleDebt(params): void {
      const row = {
        kind: "signal" as const,
        role: params.role,
        goal_id: params.goalId,
        task_id: params.taskId,
        outbox_id: params.outboxId,
        pgid: params.pgid,
        signal: params.signal,
        source: "supervisor" as const,
        ...(params.phase !== undefined ? { phase: params.phase } : {}),
        monotonic_ms: params.monotonicMs ?? hostMonotonicMs(),
        wall_ts: params.wallTs ?? new Date().toISOString(),
      };
      try {
        appendLifecycleEvent(dataDir, row, { fsync: true });
      } catch {
        // R31-02 (A2 I4): best-effort durable debt; a write fault must not throw past the stop deadline,
        // but it must be observable (redacted to outbox_id / pgid / signal) rather than silently lost.
        warn("signal_audit_debt_write_failed", {
          outbox_id: params.outboxId,
          pgid: params.pgid,
          signal: params.signal,
        });
      }
    },

    writeReadOnlyMockOutput(metaDir: string, bytes: Uint8Array): string {
      const target = path.join(metaDir, "mock_output.txt");
      atomicSafeWriteFile(dataDir, target, bytes, 0o400);
      return target;
    },

    createTranslator(opts) {
      return createOutputTranslator(opts);
    },

    evaluateSnapshot(params) {
      return evaluateWorkspaceSnapshot({
        vcs: resolvedVcs,
        ...params,
      });
    },

    async countChangedFiles(params) {
      try {
        return await countWorkspaceChangedFiles({
          vcs: resolvedVcs,
          ...params,
        });
      } catch {
        return 0;
      }
    },

    integrationRepoDirForGoal(goalId: string): string {
      const safeGoalId = assertSafeSingleSegmentId(goalId, "goalId");
      return path.join(dataDir, "repos", `${safeGoalId}.git`);
    },

    // R19-05 (A1 #4): existence probe for the per-Goal bare integration repository. Never follows a
    // symlinked `<dataDir>/repos` or repo path (the Git adapter re-verifies identity before any write).
    hasIntegrationRepo(goalId: string, baseCommit?: string): boolean {
      const safeGoalId = assertSafeSingleSegmentId(goalId, "goalId");
      const dir = path.join(dataDir, "repos", `${safeGoalId}.git`);
      try {
        const st = fs.lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
      } catch {
        return false;
      }
      const target = baseCommit && /^[0-9a-f]{40}$/.test(baseCommit) ? baseCommit : "HEAD";
      const res = spawnSync("git", ["--git-dir", dir, "cat-file", "-t", target], {
        encoding: "utf8",
        timeout: 5_000,
        env: {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_ATTR_NOSYSTEM: "1",
          PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
        },
      });
      return res.status === 0 && (res.stdout ?? "").trim() === "commit";
    },

    metaDirForTask(taskId: string, outboxId: string): string {
      return path.join(dataDir, "workspaces", taskId, ".cimedic", outboxId);
    },

    metaDirForReview(taskId: string, outboxId: string): string {
      return path.join(dataDir, "reviews", taskId, ".cimedic", outboxId);
    },

    reviewHeadCustodyObligationPresent(reviewMetaDir, outboxId, evidence) {
      return reviewHeadCustodyObligationPresent(dataDir, reviewMetaDir, outboxId, evidence);
    },
  };
}

export function reviewHeadCustodyObligationPresent(
  dataDir: string,
  reviewMetaDir: string,
  outboxId: string,
  evidence?: {
    readonly headLifecycleNotified?: boolean;
    readonly headLifecycleStart?: boolean;
    readonly headReleaseAuthorized?: boolean;
  },
): boolean {
  if (reviewHeadPhaseArtifactsPresent(dataDir, reviewMetaDir, outboxId)) return true;
  if (evidence?.headLifecycleNotified || evidence?.headLifecycleStart || evidence?.headReleaseAuthorized) {
    return true;
  }
  const headMeta = reviewHeadMetaDir(reviewMetaDir);
  try {
    const st = fs.lstatSync(path.join(headMeta, "release_authorized"));
    if (!st.isSymbolicLink() && st.isFile()) return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "ENOENT") return true;
  }
  return false;
}

export function reviewHeadPhaseArtifactsPresent(
  dataDir: string,
  reviewMetaDir: string,
  outboxId: string,
): boolean {
  const headMeta = reviewHeadMetaDir(reviewMetaDir);
  for (const hint of ["review.pid", "launcher.json", "descendants.jsonl"] as const) {
    try {
      const st = fs.lstatSync(path.join(headMeta, hint));
      if (!st.isSymbolicLink() && st.isFile()) return true;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "ENOENT") return true;
    }
  }
  const headOid = reviewHeadCustodyOutboxId(outboxId);
  if (readHostRunState(dataDir, headOid).status !== "missing") {
    return true;
  }
  const custodyKey = path.join(dataDir, HOST_CUSTODY_KEYS_DIRNAME, `${headOid}.key`);
  try {
    fs.accessSync(custodyKey, fs.constants.F_OK);
    return true;
  } catch {
    // continue
  }
  const hostPath = path.join(dataDir, HOST_RUN_STATE_DIRNAME, `${headOid}.json`);
  try {
    fs.accessSync(hostPath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}
