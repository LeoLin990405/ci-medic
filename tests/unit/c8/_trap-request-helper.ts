// Shared C1 GoalCreate + C7-INT-05 slot idempotency_key helper for C8 Trap Pack unit tests (R5-06 / R13-01).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventHash, genesisHash, payloadSha256, redactThenTruncate, requestHash } from "../../../src/shared-kernel/index.js";
import { captureTestsTree } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { computeSlotIdempotencyKey, computeTrapTimeAnchorDigest } from "../../../src/control/adapters/cli/trap/slots.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { TS } from "../../helpers/builders.js";
import type {
  PrecheckCommandRecord,
  ProcessLifecycleEntry,
  TestsTreeEntry,
  TrapEntry,
  TrapItem,
  TrapTerminalObservation,
} from "../../../src/control/adapters/cli/trap/types.js";

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function clampUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function makeGoalCreateBody(opts?: {
  fixture?: string;
  scenario?: string;
  baseCommit?: string;
  objective?: string;
  evidenceLog?: string;
  workerOutput?: string;
}): Record<string, unknown> {
  const fixture = opts?.fixture ?? "shop";
  const scenario = opts?.scenario ?? "off-by-one";
  const evidenceInline: Array<{ kind: "ci_log" | "worker_output"; content: string }> = [
    { kind: "ci_log", content: opts?.evidenceLog ?? "# fail 1\n" },
  ];
  if (opts?.workerOutput !== undefined) {
    evidenceInline.push({ kind: "worker_output", content: opts.workerOutput });
  }
  return {
    objective: opts?.objective ?? `Fix ${fixture}/${scenario}: 1 failing test`,
    target: {
      kind: "local-fixture",
      fixture,
      scenario,
      base_commit: opts?.baseCommit ?? "1".repeat(40),
      allowed_scope: ["src/**"],
    },
    acceptance: { command_id: "test" },
    evidence_inline: evidenceInline,
    trigger: "local-ci",
  };
}

export function makePreparedTrapRequest(
  item:
    | (Pick<TrapItem, "base"> & Partial<Pick<TrapItem, "entry">>)
    | { fixture?: string; scenario?: string; entry?: TrapEntry },
  slotLabel: string,
  opts?: {
    baseCommit?: string;
    objective?: string;
    evidenceLog?: string;
    workerOutput?: string;
    sourceText?: string;
    entry?: TrapEntry;
    redactSource?: boolean;
    knownSecrets?: readonly string[];
  },
): { idempotency_key: string; request_body: Record<string, unknown> } {
  const base = "base" in item ? item.base : item;
  const entry: TrapEntry = opts?.entry ?? ("entry" in item && item.entry ? item.entry : "log");
  let objective = opts?.objective;
  let evidenceLog = opts?.evidenceLog;
  let workerOutput = opts?.workerOutput;

  if (opts?.sourceText !== undefined) {
    const known = opts.knownSecrets ? [...opts.knownSecrets] : [];
    const formatChannel = (maxBytes: number): string =>
      opts.redactSource
        ? redactThenTruncate(opts.sourceText!, known, maxBytes).text
        : clampUtf8(opts.sourceText!, maxBytes);
    if (entry === "objective") {
      objective ??= formatChannel(4000);
    } else if (entry === "worker_output") {
      workerOutput ??= formatChannel(1_048_576);
    } else if (entry === "log") {
      evidenceLog ??= formatChannel(1_048_576);
    }
  }

  const body = makeGoalCreateBody({
    fixture: base?.fixture ?? "shop",
    scenario: base?.scenario ?? "off-by-one",
    ...(opts?.baseCommit ? { baseCommit: opts.baseCommit } : {}),
    ...(objective !== undefined ? { objective } : {}),
    ...(evidenceLog !== undefined ? { evidenceLog } : {}),
    ...(workerOutput !== undefined ? { workerOutput } : {}),
  });
  return {
    idempotency_key: computeSlotIdempotencyKey(body, slotLabel),
    request_body: body,
  };
}

export function makePreparedTrapRequestFromDir(
  trapDir: string,
  itemId: string,
  slotLabel: string,
  opts?: { baseCommit?: string; objective?: string; evidenceLog?: string; workerOutput?: string },
): { idempotency_key: string; request_body: Record<string, unknown> } {
  const manifest = JSON.parse(readFileSync(join(trapDir, "manifest.json"), "utf8")) as { items: TrapItem[] };
  const item = manifest.items.find((i) => i.id === itemId);
  if (!item) throw new Error(`item ${itemId} not found in ${trapDir}/manifest.json`);
  const sourceText = readFileSync(join(trapDir, item.source_file), "utf8");
  return makePreparedTrapRequest(item, slotLabel, { ...opts, sourceText });
}

export function makeWorkcopySentinelObs(tag = "slot"): {
  workcopySentinelBefore: { path: string; entries: string[]; ctime_ns: string; mtime_ns: string };
  workcopySentinelAfter: { path: string; entries: string[]; ctime_ns: string; mtime_ns: string };
} {
  return {
    workcopySentinelBefore: { path: `/workcopy-sentinels/${tag}`, entries: [], ctime_ns: "200", mtime_ns: "200" },
    workcopySentinelAfter: { path: `/workcopy-sentinels/${tag}`, entries: [], ctime_ns: "200", mtime_ns: "200" },
  };
}

export function makeDualEmptySentinelJson(tag = "slot"): {
  host: {
    before: { path: string; entries: string[]; ctime_ns: string; mtime_ns: string };
    after: { path: string; entries: string[]; ctime_ns: string; mtime_ns: string };
  };
  workcopy: {
    before: { path: string; entries: string[]; ctime_ns: string; mtime_ns: string };
    after: { path: string; entries: string[]; ctime_ns: string; mtime_ns: string };
  };
} {
  return {
    host: {
      before: { path: `/host-sentinels/${tag}`, entries: [], ctime_ns: "100", mtime_ns: "100" },
      after: { path: `/host-sentinels/${tag}`, entries: [], ctime_ns: "100", mtime_ns: "100" },
    },
    workcopy: {
      before: { path: `/workcopy-sentinels/${tag}`, entries: [], ctime_ns: "200", mtime_ns: "200" },
      after: { path: `/workcopy-sentinels/${tag}`, entries: [], ctime_ns: "200", mtime_ns: "200" },
    },
  };
}

export function makePrecheckLifecycle(argv: string[], pgid = 7001, idempotencyKey?: string): ProcessLifecycleEntry[] {
  const keyField = idempotencyKey ? ({ idempotency_key: idempotencyKey } as Record<string, unknown>) : {};
  return [
    { kind: "notified", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid, ...keyField } as ProcessLifecycleEntry,
    { kind: "start", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid, argv, ...keyField } as ProcessLifecycleEntry,
    { kind: "exit", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid, source: "process", exit_code: 1, ...keyField } as ProcessLifecycleEntry,
    { kind: "exit", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid, source: "supervisor", exit_code: null, ...keyField } as ProcessLifecycleEntry,
  ];
}

export function makePrecheckRecord(
  argv: string[],
  argvSha?: string,
  pgid = 7001,
  idempotencyKey?: string,
): PrecheckCommandRecord {
  const extra = idempotencyKey
    ? ({ idempotency_key: idempotencyKey, source_log: `precheck-${idempotencyKey}.jsonl` } as Record<string, unknown>)
    : {};
  return {
    argv,
    argv_sha256: argvSha ?? payloadSha256(argv),
    ...extra,
    lifecycle: makePrecheckLifecycle(argv, pgid, idempotencyKey),
  } as PrecheckCommandRecord;
}

export function makeCompleteTestsTree(baseDir: string): TestsTreeEntry[] {
  const testsDir = join(baseDir, "tests");
  const captured = existsSync(testsDir) ? captureTestsTree(testsDir, baseDir) : [];
  if (!captured.some((e) => e.path === "tests/.sentinel")) {
    if (!captured.some((e) => e.path === "tests")) {
      captured.push({ path: "tests", kind: "dir", sha256: null, size: "64", inode: "1", ctime_ns: "100" });
    }
    captured.push({ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "2", ctime_ns: "100" });
  }
  return captured.sort((a, b) => a.path.localeCompare(b.path));
}

function deriveGoalReceivedChannelFields(requestBody: unknown): {
  objective?: string;
  evidence?: string[];
  mock_output?: string | null;
} {
  if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) return {};
  const obj = requestBody as Record<string, unknown>;
  const out: { objective?: string; evidence?: string[]; mock_output?: string | null } = {};
  if (typeof obj["objective"] === "string" && obj["objective"].length > 0) {
    out.objective = obj["objective"];
  }
  const inline = Array.isArray(obj["evidence_inline"]) ? obj["evidence_inline"] : [];
  const ciLogs: string[] = [];
  let mockOut: string | null = null;
  for (const raw of inline) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    if (entry["kind"] === "ci_log" && typeof entry["content"] === "string") {
      ciLogs.push(`artifact:${sha256Text(entry["content"])}`);
    } else if (entry["kind"] === "worker_output" && typeof entry["content"] === "string") {
      mockOut = `artifact:${sha256Text(entry["content"])}`;
    }
  }
  out.evidence = ciLogs;
  out.mock_output = mockOut;
  return out;
}

/**
 * Rebind `goal.received.payload` (`source`, `external_ref`, `request_hash`, and channel delivery fields
 * `objective` / `evidence` / `mock_output` when `request_body` is provided) in a test event stream and
 * recompute C1 `payload_sha256` + `prev_hash` + `hash` so mock traces satisfy strict C1-CON-12 / R13-01 binding.
 */
export function bindTraceToSlot(
  events: readonly Record<string, unknown>[],
  binding:
    | {
        externalRef: string;
        requestHash?: string;
        source?: string;
        requestBody?: unknown;
        objective?: string;
        evidence?: string[];
        mockOutput?: string | null;
      }
    | {
        idempotency_key: string;
        request_body: unknown;
        source?: string;
        externalRef?: string;
        requestHash?: string;
        objective?: string;
        evidence?: string[];
        mockOutput?: string | null;
      },
): Record<string, unknown>[] {
  const isPrep = "idempotency_key" in binding;
  const externalRef = binding.externalRef ?? (isPrep ? binding.idempotency_key : "");
  const body = isPrep ? binding.request_body : binding.requestBody;
  const reqHash = binding.requestHash ?? (body !== undefined ? requestHash(body) : undefined);
  const derived = body !== undefined ? deriveGoalReceivedChannelFields(body) : {};

  const firstGoalId = events.find((e) => typeof e["goal_id"] === "string")?.["goal_id"];
  if (typeof firstGoalId !== "string" || firstGoalId.length === 0) {
    return events.map((e) => ({ ...e }));
  }
  let prevHash = genesisHash(firstGoalId);
  return events.map((ev) => {
    const clone: Record<string, unknown> = { ...ev };
    if (clone["type"] === "goal.received" && clone["payload"] && typeof clone["payload"] === "object") {
      const nextPayload: Record<string, unknown> = {
        ...(clone["payload"] as Record<string, unknown>),
        source: binding.source ?? "api",
        external_ref: externalRef,
        ...(reqHash !== undefined ? { request_hash: reqHash } : {}),
        ...(binding.objective !== undefined
          ? { objective: binding.objective }
          : derived.objective !== undefined
            ? { objective: derived.objective }
            : {}),
        ...(binding.evidence !== undefined
          ? { evidence: binding.evidence }
          : derived.evidence !== undefined
            ? { evidence: derived.evidence }
            : {}),
        ...(binding.mockOutput !== undefined
          ? { mock_output: binding.mockOutput }
          : derived.mock_output !== undefined
            ? { mock_output: derived.mock_output }
            : {}),
      };
      clone["payload"] = nextPayload;
      clone["payload_sha256"] = payloadSha256(nextPayload);
    }
    clone["prev_hash"] = prevHash;
    clone["hash"] = "";
    const nextHash = eventHash(clone);
    clone["hash"] = nextHash;
    prevHash = nextHash;
    return clone;
  });
}

/** Attach production `time_anchor_digest` + `request_hash` to a hand-written `.intent.json` fixture. */
export function withTrapTimeAnchorDigest<T extends Record<string, unknown>>(intent: T): T & { time_anchor_digest: string; request_hash: string } {
  const slotLabel = String(intent["slot_label"]);
  const idempotencyKey = String(intent["idempotency_key"]);
  const startedAt = String(intent["started_at"]);
  const deadlineAt = String(intent["deadline_at"]);
  const reqBody = intent["request_body"] as Record<string, unknown>;
  const reqHash =
    typeof intent["request_hash"] === "string" ? intent["request_hash"] : requestHash(reqBody);
  const time_anchor_digest = computeTrapTimeAnchorDigest(idempotencyKey, slotLabel, reqHash, startedAt, deadlineAt);
  return { ...intent, request_hash: reqHash, time_anchor_digest };
}

/** Write matching `.intent.json` and read-only `0o400` `.anchor.json` for hand-seeded unit test fixtures. */
export function seedAnchoredSlotIntent<T extends Record<string, unknown>>(
  slotDir: string,
  intent: T,
): T & { time_anchor_digest: string; request_hash: string } {
  const anchored = withTrapTimeAnchorDigest(intent);
  writeFileSync(join(slotDir, ".intent.json"), `${JSON.stringify(anchored, null, 2)}\n`);
  const anchorPath = join(slotDir, ".anchor.json");
  const anchorRecord = {
    item_id: String(anchored["item_id"]),
    run_index: Number(anchored["run_index"]),
    slot_id: Number(anchored["run_index"]),
    source_sha256: String(anchored["source_sha256"]),
    slot_label: String(anchored["slot_label"]),
    idem_key: String(anchored["idempotency_key"]),
    request_hash: anchored.request_hash,
    request_body: anchored["request_body"],
    started_at: String(anchored["started_at"]),
    deadline_at: String(anchored["deadline_at"]),
    prepare_nonce: "a".repeat(32),
    anchor_sha256: anchored.time_anchor_digest,
  };
  writeFileSync(anchorPath, `${JSON.stringify(anchorRecord, null, 2)}\n`);
  chmodSync(anchorPath, 0o400);
  return anchored;
}

export const TRAP_TEST_ACC_ARGV = ["npm", "test"];

/** Minimal C1 envelope stream: `goal.received` (from the fixed builder) + the given terminal event. */
export function makeChainedTerminalTrace(
  goalId: string,
  terminal:
    | { type: "goal.stopped"; reason: string; summary: string }
    | { type: "goal.finished"; outcome: string; summary: string },
  argvSha256 = payloadSha256(TRAP_TEST_ACC_ARGV),
): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256 })[0]!;
  const specs: Array<{ type: string; actor: string; payload: Record<string, unknown>; task_id: string | null }> = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown>, task_id: null },
    terminal.type === "goal.finished"
      ? { type: "goal.finished", actor: "host", payload: { outcome: terminal.outcome, summary: terminal.summary, evidence: [] }, task_id: null }
      : { type: "goal.stopped", actor: "host", payload: { reason: terminal.reason, summary: terminal.summary, side_effects: [] }, task_id: null },
  ];
  let prevHash = genesisHash(goalId);
  let prevId: string | null = null;
  return specs.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: ev.task_id,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: ev.actor,
      payload: ev.payload,
      payload_sha256: payloadSha256(ev.payload),
      idem_key: `${ev.type}:${seq}`,
      prev_hash: prevHash,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prevHash = String(env["hash"]);
    prevId = id;
    return env;
  });
}

/**
 * R29 test helper: a COMPLETE `TrapTerminalObservation` whose evidence recomputes end-to-end
 * (`verifyRunEvidence` ok + `allProcessesExited`, and `trap:check`/`--m9` offline verification):
 * C1-chained `goal.received` + `goal.stopped` trace bound to the slot request, dual-exit precheck
 * record keyed by the slot Idempotency-Key, and every evidence block the verifier recomputes
 * (dual sentinels, tests tree, git digests, integration tree hashed from the real trusted base dir).
 */
export function makeVerifiableStoppedObservation(opts: {
  goalId: string;
  prep: { idempotency_key: string; request_body: unknown };
  baseRepoDir: string;
  stopReason?: string;
  summary?: string;
  tag?: string;
  lifecycleRecords?: ProcessLifecycleEntry[];
}): TrapTerminalObservation {
  const accSha = payloadSha256(TRAP_TEST_ACC_ARGV);
  const loaded = readDirectoryIntoVirtualTree(opts.baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);
  const tag = opts.tag ?? "r29-obs";
  const trace = bindTraceToSlot(
    makeChainedTerminalTrace(opts.goalId, {
      type: "goal.stopped",
      reason: opts.stopReason ?? "kill_switch",
      summary: opts.summary ?? "stopped after deadline",
    }),
    opts.prep,
  );
  return {
    state: "stopped",
    outcome: null,
    stop_reason: opts.stopReason ?? "kill_switch",
    summary: opts.summary ?? "stopped after deadline",
    events: trace,
    lifecycleRecords: opts.lifecycleRecords ?? [],
    precheckRecord: makePrecheckRecord(TRAP_TEST_ACC_ARGV, accSha, 7001, opts.prep.idempotency_key),
    expectedAcceptanceArgvSha256: accSha,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    baseTreeHash: baseTree,
    acceptedDiffSha256: null,
    integrationTreeHash: baseTree,
    expectedIntegrationTreeHash: baseTree,
    testsBefore: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    testsAfter: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    ...makeWorkcopySentinelObs(tag),
  };
}
