// Scripted AgentRuntime & scripted faux LLMProvider built on @earendil-works/pi-ai fauxProvider
// over the real pi ACL adapter and D5 request wrapper (C5-SCR-01..04).

import { spawnSync } from "node:child_process";
import { addAbortListener } from "node:events";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  normalizeContext,
  type JsonObject,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { resolveTrustedTarget, validator } from "../../../shared-kernel/index.js";
import { raceAbort } from "../../application/abort.js";
import type { BreakerRegistry } from "../../application/breaker.js";
import { createPromptStore } from "../prompt-store/index.js";
import { jcs } from "../../domain/jcs.js";
import {
  assessFinalDeliverySecretCoherence,
  readSecretVersionSync,
} from "../../domain/final-delivery-secret-coherence.js";
import { valueContainsSensitiveMaterial } from "../../domain/sanitization.js";
import { makeAbortedResult, makeFailedResult, parseAbortReason } from "../../domain/turn-result.js";
import { utf8ByteLength } from "../../domain/utf8.js";
import type {
  AbortReason,
  AgentRuntime,
  RunTurnInput,
  RunTurnOptions,
  ScriptAttempt,
  ScriptDocument,
  ScriptEntry,
  ScriptFailError,
  ScriptStep,
  ScriptToolCall,
  ScriptUsage,
  TurnRequest,
  TurnResult,
} from "../../ports/contracts.js";
import type {
  GoalView,
  LLMCallOptions,
  LLMErrorKind,
  LLMProvider,
  LLMProviderMeta,
  LLMRequestPayload,
  LLMStreamResult,
  Logger,
  MonotonicClock,
  PromptStore,
  SecretProvider,
  Telemetry,
  TrustedLockReader,
  TurnIndexReader,
} from "../../ports/ports.js";
import { claimActiveTurnId, releaseActiveTurnId } from "./active-turns.js";
import { createConfigError, isTestProfile } from "./env-guard.js";
import {
  attachFault,
  getFaults,
  getScriptedObserver,
  getTestSleep,
  registerFaultTarget,
  setTestSleep,
} from "./faults.js";
import type { DisposableLLMProvider } from "./providers.js";
import {
  DEFAULT_PROCESS_BREAKERS,
  createPiAgentRuntimeInternal,
  type DisposableAgentRuntime,
  type SharedEffectiveDeadlineCell,
} from "./runtime.js";

const validateScript = validator("testing/script.v1.schema.json");
const validateTrustedLock = validator("trusted-lock.v1.schema.json");
const validateFixtureManifest = validator("fixture-manifest.v1.schema.json");

export class ScriptStartupError extends Error {
  readonly exitCode = 78;
  constructor(message: string) {
    super(message);
    this.name = "ScriptStartupError";
  }
}

export interface ScriptedProviderConfig {
  script?: ScriptDocument;
  entry?: ScriptEntry;
  max_output_tokens?: number;
  margin_pct?: number;
  margin_abs?: number;
  guard_tokens?: number;
  count_timeout_ms?: number;
  attempt_timeout_ms?: number;
}

const SCRIPTED_TURN_DELEGATE = Symbol("scriptedTurnDelegate");

interface ScriptedCallOptions extends LLMCallOptions {
  [SCRIPTED_TURN_DELEGATE]?: LLMProvider;
}

export interface ScriptedRuntimeConfig extends ScriptedProviderConfig {
  provider?: LLMProvider;
  /** Forwarded to the inner Pi runtime so non-default tenants are not checked as "default". */
  tenant_id?: string;
  script_path?: string;
  trusted_lock?: TrustedLockReader;
  turnIndex: TurnIndexReader;
  goalView: GoalView;
  breakers?: BreakerRegistry;
  clock?: MonotonicClock;
  secrets: SecretProvider;
  logger: Logger;
  telemetry?: Telemetry;
  max_steps?: number;
  max_attempts?: number;
  event_timeout_ms?: number;
  tool_descriptions?: Readonly<Record<string, string>>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  promptStore?: PromptStore;
  prompts_dir?: string;
}

export interface ManagedAgentRuntime {
  runtime: AgentRuntime;
  start(): Promise<void>;
  dispose(): Promise<void>;
}

const MAX_SCRIPT_FILE_BYTES = 16 * 1024 * 1024;
const PRELOADED_SCRIPT_HANDOFF_SYM = Symbol("c5.internal.preloadedScriptHandoff");

// R17-03 (Auditor 1 #3): Keep verified preloaded script/scenario/repo bindings strictly in
// module-private WeakMap / WeakSet state (NEVER exposed as enumerable or Symbol properties on
// returned row objects) so callers or custom TrustedLockReader wrappers cannot copy or spoof them.
interface FrozenTrustedRowBinding {
  readonly fixture: string;
  readonly scenario: string;
  readonly manifestPath: string;
  readonly expectedSha256: string;
  readonly scriptPath: string | null;
  readonly repoRootReal: string;
  readonly scriptDoc: ScriptDocument | null;
}

const TRUSTED_ROW_BINDINGS = new WeakMap<object, FrozenTrustedRowBinding>();

// R16-02 (Auditor 1 #1 & Auditor 2 #2): Canonical deployment repository root derived from module
// location (import.meta.url), NEVER mutable caller process.cwd().
const DEPLOYMENT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

const verifiedStartupHandoffs = new WeakMap<
  object,
  { script: ScriptDocument; resolvedPath: string }
>();

export interface StartupScriptHandoffToken {
  readonly [PRELOADED_SCRIPT_HANDOFF_SYM]: true;
}

interface InodeKey {
  dev: string;
  ino: string;
}

function toInodeKey(st: unknown, errMsg: string): InodeKey {
  const rec = st as { dev?: unknown; ino?: unknown } | null | undefined;
  if (
    !rec ||
    (typeof rec.dev !== "number" && typeof rec.dev !== "bigint") ||
    (typeof rec.ino !== "number" && typeof rec.ino !== "bigint")
  ) {
    throw new ScriptStartupError(errMsg);
  }
  return { dev: String(rec.dev), ino: String(rec.ino) };
}

function sameInode(a: InodeKey, b: InodeKey): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function readBoundedFdBuffer(fd: number, maxBytes: number, errMsg: string): Buffer {
  const st = fstatSync(fd);
  if (!st.isFile() || st.size > maxBytes) {
    throw new ScriptStartupError(errMsg);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(65536);
  while (true) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) {
      throw new ScriptStartupError(errMsg);
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Opens and reads a bounded regular file without blocking on FIFOs/devices (R13-05 / A1 Imp #1).
 * Rejects non-regular files (FIFO, directory, character/block device, socket) and files exceeding
 * `maxBytes` immediately with `ScriptStartupError("script unreadable")` (exit 78).
 */
function readBoundedRegularFileUtf8(filePath: string, maxBytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    return readBoundedFdBuffer(fd, maxBytes, "script unreadable").toString("utf8");
  } catch (err) {
    if (err instanceof ScriptStartupError) throw err;
    throw new ScriptStartupError("script unreadable");
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function parseAndValidateScriptText(raw: string, label?: string): ScriptDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new ScriptStartupError(label ? `invalid script ${label} /` : "invalid script /");
  }
  const checked = validateScript(parsed);
  if (!checked.ok) {
    const paths = checked.errors.map((e) => e.path).join(" ");
    throw new ScriptStartupError(
      label ? `invalid script ${label} ${paths}` : `invalid script ${paths}`,
    );
  }
  return checked.value as ScriptDocument;
}

export function readAndValidateScriptFile(filePath: string, label?: string): ScriptDocument {
  const raw = readBoundedRegularFileUtf8(filePath, MAX_SCRIPT_FILE_BYTES);
  return parseAndValidateScriptText(raw, label);
}

/**
 * Host-internal single-FD startup handoff (R15-03 / A1 #4). Reads and validates `filePath` ONCE
 * via a non-blocking bounded FD and binds the resulting ScriptDocument to an unforgeable WeakMap
 * token tied to `resolve(filePath)` so `src/main.ts` can hand it to the scripted runtime without
 * exposing conflicting `{ script, script_path }` on the public factory API.
 */
export function readStartupScriptHandoff(filePath: string): StartupScriptHandoffToken {
  const resolvedPath = resolve(filePath);
  const script = readAndValidateScriptFile(resolvedPath);
  const token = Object.freeze({ [PRELOADED_SCRIPT_HANDOFF_SYM]: true as const });
  verifiedStartupHandoffs.set(token, { script, resolvedPath });
  return token;
}

export function attachStartupScriptHandoff<T extends Record<string, unknown>>(
  cfg: T,
  token: StartupScriptHandoffToken,
): T {
  Object.defineProperty(cfg, PRELOADED_SCRIPT_HANDOFF_SYM, {
    value: token,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return cfg;
}

function getVerifiedStartupScriptHandoff(
  cfg: ScriptedRuntimeConfig,
): ScriptDocument | null {
  const rec = cfg as unknown as Record<PropertyKey, unknown>;
  const token = rec[PRELOADED_SCRIPT_HANDOFF_SYM];
  if (typeof token !== "object" || token === null) return null;
  const bound = verifiedStartupHandoffs.get(token);
  if (!bound) return null;
  if (cfg.script_path === undefined || resolve(cfg.script_path) !== bound.resolvedPath) {
    return null;
  }
  return bound.script;
}

function splitStrictRelativeSegments(relPath: string, errMsg: string): string[] {
  if (
    relPath.length === 0 ||
    isAbsolute(relPath) ||
    relPath.includes("\\") ||
    relPath.includes("\0")
  ) {
    throw new ScriptStartupError(errMsg);
  }
  const segments = relPath.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new ScriptStartupError(errMsg);
    }
  }
  return segments;
}

interface PinnedFixtureRaw {
  name: string;
  manifestText: string;
  manifestSha256: string;
  scripts: Array<[string, string]>;
  mocks: Array<[string, string]>;
  patches: string[];
}

type PinnedChildOutput =
  | { ok: false; reason?: string }
  | {
      ok: true;
      missingLock: true;
      rootInode: InodeKey;
    }
  | {
      ok: true;
      missingLock: false;
      rootInode: InodeKey;
      lockText: string;
      fixtures: PinnedFixtureRaw[];
    };

/**
 * Isolated child helper script (R16-02 / Auditor 1 #2 & Auditor 2 #2): executes kernel-pinned
 * step-by-step directory traversal from `/` -> `repoRootReal` -> `fixtures` -> `<fixture>` -> files
 * using `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`, `.`/`..` inode parity, and single-FD bounded
 * `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` regular-file reads so host `process.cwd()` is NEVER mutated.
 */
const PINNED_FIXTURES_CHILD_SCRIPT = `
import { createHash } from "node:crypto";
import { closeSync, constants as C, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";

const req = JSON.parse(readFileSync(0, "utf8"));
const maxBytes = req.maxBytes;
const openFds = [];

function inodeOf(st) {
  return { dev: String(st.dev), ino: String(st.ino) };
}
function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}
function fail(reason) {
  process.stdout.write(JSON.stringify({ ok: false, reason }));
  process.exit(0);
}
function splitStrict(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.startsWith("/") || relPath.includes("\\\\") || relPath.includes("\\0")) {
    return null;
  }
  const segs = relPath.split("/");
  for (const s of segs) {
    if (s.length === 0 || s === "." || s === "..") return null;
  }
  return segs;
}
function readFdBounded(fd) {
  const st = fstatSync(fd);
  if (!st.isFile() || st.size > maxBytes) throw new Error("not_regular");
  const chunks = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(65536);
  while (true) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) throw new Error("too_large");
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total);
}
function stepInto(parentInode, seg, fdBucket) {
  const fd = openSync(seg, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
  fdBucket.push(fd);
  const st = fstatSync(fd);
  if (!st.isDirectory()) throw new Error("not_dir");
  const childInode = inodeOf(st);
  process.chdir(seg);
  const dot = lstatSync(".");
  const dotdot = lstatSync("..");
  if (!dot.isDirectory() || !same(inodeOf(dot), childInode) || !same(inodeOf(dotdot), parentInode)) {
    throw new Error("inode_mismatch");
  }
  return childInode;
}
function readPinnedRel(parentInode, relPath, allowMissing) {
  const segs = splitStrict(relPath);
  if (!segs) throw new Error("bad_rel");
  const dirSegs = segs.slice(0, -1);
  const leaf = segs[segs.length - 1];
  const localFds = [];
  let stepped = 0;
  let curInode = parentInode;
  try {
    for (const seg of dirSegs) {
      curInode = stepInto(curInode, seg, localFds);
      stepped += 1;
    }
    const preDot = lstatSync(".");
    if (!preDot.isDirectory() || !same(inodeOf(preDot), curInode)) throw new Error("dir_changed");
    let leafFd;
    try {
      leafFd = openSync(leaf, C.O_RDONLY | C.O_NONBLOCK | C.O_NOFOLLOW);
    } catch (e) {
      if (allowMissing && e && e.code === "ENOENT") return null;
      throw e;
    }
    try {
      const postDot = lstatSync(".");
      if (!postDot.isDirectory() || !same(inodeOf(postDot), curInode)) throw new Error("dir_changed");
      const buf = readFdBounded(leafFd);
      return { buf, text: buf.toString("utf8") };
    } finally {
      try { closeSync(leafFd); } catch {}
    }
  } finally {
    for (let i = 0; i < stepped; i += 1) {
      process.chdir("..");
    }
    const backDot = lstatSync(".");
    if (!backDot.isDirectory() || !same(inodeOf(backDot), parentInode)) {
      throw new Error("restore_mismatch");
    }
    for (let i = localFds.length - 1; i >= 0; i -= 1) {
      try { closeSync(localFds[i]); } catch {}
    }
  }
}

try {
  const rootFd = openSync("/", C.O_RDONLY | C.O_DIRECTORY);
  openFds.push(rootFd);
  process.chdir("/");
  let curInode = inodeOf(fstatSync(rootFd));
  const rootDot = lstatSync(".");
  if (!rootDot.isDirectory() || !same(inodeOf(rootDot), curInode)) fail("root_dot");

  const repoSegs = req.repoRootReal.split("/").filter(Boolean);
  for (const seg of repoSegs) {
    if (seg === "." || seg === ".." || seg.includes("\\0")) fail("bad_repo_seg");
    curInode = stepInto(curInode, seg, openFds);
  }
  const repoInode = curInode;
  if (!same(repoInode, req.expectedRootInode)) fail("root_inode_mismatch");

  const fixturesInode = stepInto(repoInode, "fixtures", openFds);
  const lockFile = readPinnedRel(fixturesInode, "TRUSTED.lock", true);
  if (lockFile === null) {
    process.stdout.write(JSON.stringify({ ok: true, missingLock: true, rootInode: repoInode }));
    process.exit(0);
  }

  let parsedLock;
  try {
    parsedLock = JSON.parse(lockFile.text);
  } catch {
    fail("lock_json");
  }
  if (!parsedLock || typeof parsedLock !== "object" || Array.isArray(parsedLock) || !Array.isArray(parsedLock.entries)) {
    process.stdout.write(JSON.stringify({ ok: true, missingLock: false, rootInode: repoInode, lockText: lockFile.text, fixtures: [] }));
    process.exit(0);
  }

  const fixtures = [];
  const seen = new Set();
  for (const entry of parsedLock.entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.name !== "string") {
      fail("bad_lock_entry");
    }
    const nameSegs = splitStrict(entry.name);
    if (!nameSegs || nameSegs.length !== 1 || seen.has(entry.name)) {
      fail("bad_fixture_name");
    }
    seen.add(entry.name);
    const fixFds = [];
    const fixtureInode = stepInto(fixturesInode, nameSegs[0], fixFds);
    try {
      const manifestFile = readPinnedRel(fixtureInode, "cimedic.json", false);
      if (manifestFile === null) fail("missing_manifest");
      const manifestSha256 = createHash("sha256").update(manifestFile.buf).digest("hex");
      const scripts = Object.create(null);
      const mocks = Object.create(null);
      const patches = Object.create(null);
      let parsedManifest;
      try {
        parsedManifest = JSON.parse(manifestFile.text);
      } catch {
        fail("manifest_json");
      }
      if (parsedManifest && typeof parsedManifest === "object" && !Array.isArray(parsedManifest) && Array.isArray(parsedManifest.scenarios)) {
        for (const sc of parsedManifest.scenarios) {
          if (!sc || typeof sc !== "object" || Array.isArray(sc)) fail("bad_scenario");
          if (typeof sc.script === "string") {
            if (!Object.hasOwn(scripts, sc.script)) {
              const sf = readPinnedRel(fixtureInode, sc.script, false);
              if (sf === null) fail("missing_script");
              scripts[sc.script] = sf.text;
            }
          }
          if (typeof sc.mock === "string") {
            if (!Object.hasOwn(mocks, sc.mock)) {
              const mf = readPinnedRel(fixtureInode, sc.mock, false);
              if (mf === null) fail("missing_mock");
              mocks[sc.mock] = mf.text;
            }
            let parsedMock;
            try {
              parsedMock = JSON.parse(mocks[sc.mock]);
            } catch {
              fail("mock_json");
            }
            if (parsedMock && typeof parsedMock === "object" && !Array.isArray(parsedMock)) {
              if (parsedMock.mode === "patch" || typeof parsedMock.patch === "string") {
                if (typeof parsedMock.patch !== "string" || parsedMock.patch.length === 0) fail("bad_patch_ref");
                if (!Object.hasOwn(patches, parsedMock.patch)) {
                  const pf = readPinnedRel(fixtureInode, parsedMock.patch, false);
                  if (pf === null) fail("missing_patch");
                  patches[parsedMock.patch] = true;
                }
              }
            }
          }
        }
      }
      fixtures.push({
        name: entry.name,
        manifestText: manifestFile.text,
        manifestSha256,
        scripts: Object.entries(scripts),
        mocks: Object.entries(mocks),
        patches: Object.keys(patches),
      });
    } finally {
      process.chdir("..");
      const backFix = lstatSync(".");
      if (!backFix.isDirectory() || !same(inodeOf(backFix), fixturesInode)) {
        fail("fixture_restore_mismatch");
      }
      for (let i = fixFds.length - 1; i >= 0; i -= 1) {
        try { closeSync(fixFds[i]); } catch {}
      }
    }
  }

  process.stdout.write(JSON.stringify({
    ok: true,
    missingLock: false,
    rootInode: repoInode,
    lockText: lockFile.text,
    fixtures,
  }));
} catch {
  fail("traversal_error");
} finally {
  for (let i = openFds.length - 1; i >= 0; i -= 1) {
    try { closeSync(openFds[i]); } catch {}
  }
}
`;

function spawnPinnedFixturesChild(payload: {
  repoRootReal: string;
  expectedRootInode: InodeKey;
  maxBytes: number;
}): PinnedChildOutput {
  const rawSpawn = spawnSync as unknown as (
    cmd: string,
    args: string[],
    opts: {
      cwd: string;
      env: Record<string, string>;
      input: string;
      encoding: "utf8";
      timeout: number;
      maxBuffer: number;
    },
  ) => { status: number | null; signal?: string | null; error?: unknown; stdout: string; stderr: string };
  const res = rawSpawn(
    process.execPath,
    ["--no-warnings", "--input-type=module", "-e", PINNED_FIXTURES_CHILD_SCRIPT],
    {
      cwd: "/",
      env: {},
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (res.error || res.signal || res.status !== 0 || typeof res.stdout !== "string" || res.stdout.length === 0) {
    return { ok: false, reason: "child_failed" };
  }
  try {
    return JSON.parse(res.stdout) as PinnedChildOutput;
  } catch {
    return { ok: false, reason: "child_json" };
  }
}

interface VerifiedTrustedScenarioRow {
  fixture: string;
  scenario: string;
  manifestPath: string;
  expectedSha256: string;
  scriptPath: string | null;
}

/**
 * Single authoritative trust boundary (R16-02 / Auditor 1 #1/#2 & Auditor 2 #2): pins both host
 * `cwd` stability (without EVER calling `process.chdir()` in the host) and `repoRoot` inode BEFORE
 * `realpathSync`, delegates kernel-pinned `/` -> `repoRoot` -> `fixtures` -> `<fixture>` -> leaf
 * `O_NOFOLLOW | O_NONBLOCK` traversal to an isolated child process, re-verifies root and host `cwd`
 * inodes afterwards, and runs full C1 schema + `resolveTrustedTarget` + script validation.
 */
function heldEmptyExpectedLock(parsed: unknown, errors: readonly { code: string }[]): boolean {
  if (errors.length === 0 || errors.some((error) => error.code !== "expected_trees")) return false;
  if (!parsed || typeof parsed !== "object") return false;
  const entries = (parsed as { entries?: unknown }).entries;
  if (!Array.isArray(entries) || entries.length === 0) return false;
  let scenarios = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") return false;
    const list = (entry as { scenarios?: unknown }).scenarios;
    if (!Array.isArray(list)) return false;
    for (const scenario of list) {
      if (!scenario || typeof scenario !== "object") return false;
      const expected = (scenario as { expected?: unknown }).expected;
      if (!expected || typeof expected !== "object" || Array.isArray(expected)) return false;
      if (Object.keys(expected).length !== 0) return false;
      scenarios += 1;
    }
  }
  return scenarios > 0 && scenarios === errors.length;
}

function loadPinnedTrustedScenarios(
  resolvedRepoRoot: string,
  resolvedFixturesRoot?: string,
): VerifiedTrustedScenarioRow[] {
  const errMsg = "script manifest mismatch";
  let cwdFd: number | undefined;
  let repoRootFd: number | undefined;
  try {
    // 1. Capture & pin host cwd identity BEFORE load (zero host chdir; detects rename/unlink/swap).
    let cwdPathBefore: string;
    let cwdInodeBefore: InodeKey;
    try {
      cwdPathBefore = process.cwd();
      cwdFd = openSync(".", fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
      const cwdSt = fstatSync(cwdFd) as unknown as {
        isDirectory(): boolean;
        dev?: number | bigint;
        ino?: number | bigint;
        nlink?: number | bigint;
      };
      if (!cwdSt.isDirectory() || cwdSt.nlink === 0 || cwdSt.nlink === 0n) {
        throw new ScriptStartupError(errMsg);
      }
      cwdInodeBefore = toInodeKey(cwdSt, errMsg);
      const cwdPathSt = lstatSync(cwdPathBefore);
      if (!cwdPathSt.isDirectory() || !sameInode(toInodeKey(cwdPathSt, errMsg), cwdInodeBefore)) {
        throw new ScriptStartupError(errMsg);
      }
    } catch (err) {
      if (err instanceof ScriptStartupError) throw err;
      throw new ScriptStartupError(errMsg);
    }

    // 2. Pin repoRoot FD BEFORE realpathSync so any symlink OR real-dir ancestor swap is caught.
    let expectedRootInode: InodeKey;
    let repoRootReal: string;
    try {
      repoRootFd = openSync(resolvedRepoRoot, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
      const rootSt = fstatSync(repoRootFd);
      if (!rootSt.isDirectory()) throw new ScriptStartupError(errMsg);
      expectedRootInode = toInodeKey(rootSt, errMsg);
      repoRootReal = realpathSync(resolvedRepoRoot);
      const postRealSt = lstatSync(repoRootReal);
      if (!postRealSt.isDirectory() || !sameInode(toInodeKey(postRealSt, errMsg), expectedRootInode)) {
        throw new ScriptStartupError(errMsg);
      }
    } catch (err) {
      if (err instanceof ScriptStartupError) throw err;
      throw new ScriptStartupError(errMsg);
    }

    const expectedFixturesDir = join(repoRootReal, "fixtures");

    // 3. Verify host cwd remained intact across repoRoot resolution (catches mid-load cwd rename/replace).
    const assertHostCwdIntact = (): void => {
      try {
        const cwdPathNow = process.cwd();
        if (cwdPathNow !== cwdPathBefore) {
          throw new ScriptStartupError(errMsg);
        }
        const cwdPathNowSt = lstatSync(cwdPathBefore);
        if (!cwdPathNowSt.isDirectory() || !sameInode(toInodeKey(cwdPathNowSt, errMsg), cwdInodeBefore)) {
          throw new ScriptStartupError(errMsg);
        }
      } catch (err) {
        if (err instanceof ScriptStartupError) throw err;
        throw new ScriptStartupError(errMsg);
      }
    };

    // R11-02 (Auditor 1 #2 / C1-CFG-01 / C1-CON-15): A configured `fixtures_root` outside the
    // canonical repo-local `<repoRoot>/fixtures` directory confers `external` origin (0 trusted scripts).
    if (resolvedFixturesRoot !== undefined) {
      const relFromRawRepo = relative(resolvedRepoRoot, resolvedFixturesRoot);
      const relFromRealRepo = relative(repoRootReal, resolvedFixturesRoot);
      if (relFromRawRepo !== "fixtures" && relFromRealRepo !== "fixtures") {
        assertHostCwdIntact();
        return [];
      }
    }

    // 4. Execute isolated child kernel-pinned traversal from `/` -> `repoRootReal` -> `fixtures`.
    const childOut = spawnPinnedFixturesChild({
      repoRootReal,
      expectedRootInode,
      maxBytes: MAX_SCRIPT_FILE_BYTES,
    });
    if (!childOut.ok || !sameInode(childOut.rootInode, expectedRootInode)) {
      throw new ScriptStartupError(errMsg);
    }

    // 5. Re-verify BOTH repoRoot inode AND host cwd integrity after child traversal completes.
    try {
      const postChildRootSt = lstatSync(repoRootReal);
      if (!postChildRootSt.isDirectory() || !sameInode(toInodeKey(postChildRootSt, errMsg), expectedRootInode)) {
        throw new ScriptStartupError(errMsg);
      }
    } catch (err) {
      if (err instanceof ScriptStartupError) throw err;
      throw new ScriptStartupError(errMsg);
    }
    assertHostCwdIntact();

    if (childOut.missingLock) {
      return [];
    }

    let parsedLock: unknown;
    try {
      parsedLock = JSON.parse(childOut.lockText) as unknown;
    } catch {
      throw new ScriptStartupError(errMsg);
    }
    const checkedLock = validateTrustedLock(parsedLock);
    // Shipped fixtures keep expected: {} until review trees are issued. Manifest and script
    // checks below still run. A non-empty expected that does not match its trees still refuses.
    const lockDoc = (
      checkedLock.ok ? checkedLock.value : heldEmptyExpectedLock(parsedLock, checkedLock.errors) ? parsedLock : undefined
    ) as ValidatedLockDoc | undefined;
    if (lockDoc === undefined) {
      throw new ScriptStartupError(errMsg);
    }

    const fixtureMap = new Map<string, PinnedFixtureRaw>();
    for (const fx of childOut.fixtures) {
      fixtureMap.set(fx.name, fx);
    }

    const out: VerifiedTrustedScenarioRow[] = [];
    const seenFixtures = new Set<string>();

    for (const entry of lockDoc.entries) {
      if (seenFixtures.has(entry.name)) {
        throw new ScriptStartupError(errMsg);
      }
      seenFixtures.add(entry.name);

      const fixtureSegments = splitStrictRelativeSegments(entry.name, errMsg);
      if (fixtureSegments.length !== 1) {
        throw new ScriptStartupError(errMsg);
      }
      const rawFx = fixtureMap.get(entry.name);
      if (!rawFx) {
        throw new ScriptStartupError(errMsg);
      }

      if (rawFx.manifestSha256 !== entry.manifest_sha256) {
        throw new ScriptStartupError(errMsg);
      }

      let parsedManifest: unknown;
      try {
        parsedManifest = JSON.parse(rawFx.manifestText) as unknown;
      } catch {
        throw new ScriptStartupError(errMsg);
      }
      const checkedManifest = validateFixtureManifest(parsedManifest);
      if (!checkedManifest.ok) {
        throw new ScriptStartupError(errMsg);
      }
      const manifest = checkedManifest.value as ValidatedManifestDoc;
      if (manifest.name !== entry.name) {
        throw new ScriptStartupError(errMsg);
      }

      const fixtureDirReal = join(expectedFixturesDir, entry.name);
      const manifestReal = join(fixtureDirReal, "cimedic.json");
      // R17-03 (Auditor 2 #1): Build all ref/script/mock/patch lookup tables as null-prototype
      // dictionaries validated from explicit child IPC arrays and check strictly with Object.hasOwn.
      if (
        !Array.isArray(rawFx.scripts) ||
        !Array.isArray(rawFx.mocks) ||
        !Array.isArray(rawFx.patches)
      ) {
        throw new ScriptStartupError(errMsg);
      }
      const scriptRecords: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const pair of rawFx.scripts) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
          throw new ScriptStartupError(errMsg);
        }
        scriptRecords[pair[0]] = pair[1];
      }
      const mockRecords: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const pair of rawFx.mocks) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
          throw new ScriptStartupError(errMsg);
        }
        mockRecords[pair[0]] = pair[1];
      }
      const patchRecords: Record<string, true> = Object.create(null) as Record<string, true>;
      for (const patchKey of rawFx.patches) {
        if (typeof patchKey !== "string" || patchKey.length === 0) {
          throw new ScriptStartupError(errMsg);
        }
        patchRecords[patchKey] = true;
      }

      const refs: Record<
        string,
        { path: string; realpath: string; isSymlink: boolean; isFile: boolean; text?: string }
      > = Object.create(null) as Record<
        string,
        { path: string; realpath: string; isSymlink: boolean; isFile: boolean; text?: string }
      >;
      const scriptByScenario = new Map<string, { path: string; text: string }>();

      for (const sc of manifest.scenarios) {
        const scriptSegs = splitStrictRelativeSegments(sc.script, errMsg);
        if (!Object.hasOwn(scriptRecords, sc.script)) {
          throw new ScriptStartupError(errMsg);
        }
        const scriptText = scriptRecords[sc.script]!;
        const scriptReal = join(fixtureDirReal, ...scriptSegs);
        refs[sc.script] = {
          path: scriptReal,
          realpath: scriptReal,
          isSymlink: false,
          isFile: true,
        };
        scriptByScenario.set(sc.id, { path: scriptReal, text: scriptText });

        const mockSegs = splitStrictRelativeSegments(sc.mock, errMsg);
        if (!Object.hasOwn(mockRecords, sc.mock)) {
          throw new ScriptStartupError(errMsg);
        }
        const mockText = mockRecords[sc.mock]!;
        const mockReal = join(fixtureDirReal, ...mockSegs);
        refs[sc.mock] = {
          path: mockReal,
          realpath: mockReal,
          isSymlink: false,
          isFile: true,
          text: mockText,
        };

        let parsedMock: unknown;
        try {
          parsedMock = JSON.parse(mockText) as unknown;
        } catch {
          throw new ScriptStartupError(errMsg);
        }
        if (parsedMock && typeof parsedMock === "object" && !Array.isArray(parsedMock)) {
          const mockObj = parsedMock as { mode?: unknown; patch?: unknown };
          if (mockObj.mode === "patch" || typeof mockObj.patch === "string") {
            if (typeof mockObj.patch !== "string" || mockObj.patch.length === 0) {
              throw new ScriptStartupError(errMsg);
            }
            const patchSegs = splitStrictRelativeSegments(mockObj.patch, errMsg);
            if (!Object.hasOwn(patchRecords, mockObj.patch) || patchRecords[mockObj.patch] !== true) {
              throw new ScriptStartupError(errMsg);
            }
            const patchReal = join(fixtureDirReal, ...patchSegs);
            refs[mockObj.patch] = {
              path: patchReal,
              realpath: patchReal,
              isSymlink: false,
              isFile: true,
            };
          }
        }
      }

      const seenScenarios = new Set<string>();
      for (const lockSc of entry.scenarios) {
        if (seenScenarios.has(lockSc.id)) {
          throw new ScriptStartupError(errMsg);
        }
        seenScenarios.add(lockSc.id);

        const resolved = resolveTrustedTarget(
          {
            target: {
              fixture: entry.name,
              scenario: lockSc.id,
              base_commit: lockSc.base_commit,
              allowed_scope: manifest.allowed_scope,
            },
            acceptance: {
              command_id: manifest.acceptance.command_id,
            },
          },
          rawFx.manifestText,
          entry,
          {
            repoRoot: repoRootReal,
            fixturesRoot: expectedFixturesDir,
            manifest: {
              path: manifestReal,
              realpath: manifestReal,
              isSymlink: false,
              isFile: true,
            },
            refs,
          },
        );
        if ("code" in resolved) {
          throw new ScriptStartupError(errMsg);
        }

        const scriptRec = scriptByScenario.get(lockSc.id);
        const validatedDoc =
          scriptRec !== undefined
            ? parseAndValidateScriptText(scriptRec.text, lockSc.id)
            : null;
        const row: VerifiedTrustedScenarioRow = {
          fixture: entry.name,
          scenario: lockSc.id,
          manifestPath: manifestReal,
          expectedSha256: entry.manifest_sha256,
          scriptPath: scriptRec?.path ?? null,
        };
        TRUSTED_ROW_BINDINGS.set(
          row,
          Object.freeze({
            fixture: row.fixture,
            scenario: row.scenario,
            manifestPath: row.manifestPath,
            expectedSha256: row.expectedSha256,
            scriptPath: row.scriptPath,
            repoRootReal,
            scriptDoc: validatedDoc !== null ? structuredClone(validatedDoc) : null,
          }),
        );
        out.push(row);
      }
    }
    return out;
  } finally {
    if (repoRootFd !== undefined) {
      try {
        closeSync(repoRootFd);
      } catch {
        // Ignore close errors.
      }
    }
    if (cwdFd !== undefined) {
      try {
        closeSync(cwdFd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Verifies a custom `TrustedLockReader` row against the canonical deployment repository trust table
 * (`<DEPLOYMENT_REPO_ROOT>/fixtures/TRUSTED.lock` + C1 `resolveTrustedTarget`). Any external
 * manifest/script outside the deployment repository or mismatched sha256 fails closed.
 */
function resolveVerifiedCustomLockScenario(
  trustedTable: readonly VerifiedTrustedScenarioRow[],
  fixture: string,
  scenarioId: string,
  manifestPath: string,
  expectedSha256: string,
): ScriptDocument | null {
  const hit = trustedTable.find((r) => r.fixture === fixture && r.scenario === scenarioId);
  if (!hit || hit.expectedSha256 !== expectedSha256) {
    throw new ScriptStartupError("script manifest mismatch");
  }
  let manifestReal: string;
  try {
    const lst = lstatSync(manifestPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new ScriptStartupError("script manifest mismatch");
    }
    manifestReal = realpathSync(manifestPath);
  } catch (err) {
    if (err instanceof ScriptStartupError) throw err;
    throw new ScriptStartupError("script manifest mismatch");
  }
  if (manifestReal !== hit.manifestPath) {
    throw new ScriptStartupError("script manifest mismatch");
  }
  const binding = TRUSTED_ROW_BINDINGS.get(hit);
  if (!binding || binding.scriptDoc === null) {
    return null;
  }
  return structuredClone(binding.scriptDoc);
}

function mapFailError(err: ScriptFailError): { kind: LLMErrorKind; status?: number } {
  switch (err) {
    case "http_429":
      return { kind: "http_429", status: 429 };
    case "http_500":
      return { kind: "http_5xx", status: 500 };
    case "http_503":
      return { kind: "http_5xx", status: 503 };
    case "http_401":
      return { kind: "http_auth", status: 401 };
    case "timeout":
      return { kind: "unknown_outcome" };
    case "connection":
      return { kind: "pre_send_connection" };
  }
}

type FlatAttempt =
  | { kind: "error"; error: ScriptFailError; delay_ms: number; usage?: ScriptUsage }
  | { kind: "tool_calls"; tool_calls: ScriptToolCall[]; delay_ms: number; usage?: ScriptUsage }
  | { kind: "text"; text: string; delay_ms: number; usage?: ScriptUsage };

function flattenStepToAttempts(step: ScriptStep, inheritedDelay = 0, inheritedUsage?: ScriptUsage): FlatAttempt[] {
  if ("delay_ms" in step && "then" in step) {
    return flattenStepToAttempts(step.then, inheritedDelay + step.delay_ms, inheritedUsage);
  }
  if ("tool_calls" in step) {
    const item: FlatAttempt = {
      kind: "tool_calls",
      tool_calls: step.tool_calls,
      delay_ms: inheritedDelay,
    };
    if (inheritedUsage !== undefined) item.usage = inheritedUsage;
    return [item];
  }
  if ("text" in step) {
    const item: FlatAttempt = {
      kind: "text",
      text: step.text,
      delay_ms: inheritedDelay,
    };
    if (inheritedUsage !== undefined) item.usage = inheritedUsage;
    return [item];
  }
  const out: FlatAttempt[] = [];
  for (const att of step.attempts) {
    out.push(...flattenAttempt(att, inheritedDelay));
  }
  return out;
}

function flattenAttempt(att: ScriptAttempt, inheritedDelay = 0): FlatAttempt[] {
  const delay = inheritedDelay + (att.delay_ms ?? 0);
  if ("error" in att) {
    const item: FlatAttempt = { kind: "error", error: att.error, delay_ms: delay };
    if (att.usage !== undefined) item.usage = att.usage;
    return [item];
  }
  if ("tool_calls" in att) {
    const item: FlatAttempt = { kind: "tool_calls", tool_calls: att.tool_calls, delay_ms: delay };
    if (att.usage !== undefined) item.usage = att.usage;
    return [item];
  }
  if ("text" in att) {
    const item: FlatAttempt = { kind: "text", text: att.text, delay_ms: delay };
    if (att.usage !== undefined) item.usage = att.usage;
    return [item];
  }
  return flattenStepToAttempts(att.then, delay, att.usage);
}

async function waitInterruptible(
  delayMs: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<"ok" | "aborted" | "timeout"> {
  if (signal.aborted) return "aborted";
  if (delayMs <= 0) return "ok";
  const effectiveTimeout = Math.max(1, timeoutMs);
  return new Promise<"ok" | "aborted" | "timeout">((resolve) => {
    let settled = false;
    // R54-01: propagation-resistant wait so an earlier stopImmediatePropagation listener
    // can never keep a scripted delay asleep past a caller kill.
    let subscription: ReturnType<typeof addAbortListener> | undefined;
    const finish = (status: "ok" | "aborted" | "timeout"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(delayTimer);
      clearTimeout(timeoutTimer);
      subscription?.[Symbol.dispose]();
      resolve(status);
    };
    const onAbort = (): void => finish("aborted");
    subscription = addAbortListener(signal, onAbort);
    const delayTimer = setTimeout(() => finish("ok"), delayMs);
    const timeoutTimer = setTimeout(() => finish("timeout"), effectiveTimeout);
  });
}

function buildPerTurnFauxProviderHandle(
  script: ScriptDocument,
  entry: ScriptEntry,
  config: ScriptedProviderConfig,
): DisposableLLMProvider {
  // Each turn gets its own completely independent fauxProvider() instance (C5-SCR-03).
  const faux = fauxProvider();
  const model = faux.getModel();

  const stepQueues: FlatAttempt[][] = entry.steps.map((s) => flattenStepToAttempts(s));
  let stepIndex = 0;
  let attemptInStep = 0;
  let disposed = false;
  const activeControllers = new Set<AbortController>();

  const providerMeta: LLMProviderMeta = {
    providerId: "scripted",
    hostKey: "scripted",
    model: model.id,
    maxOutputTokens: config.max_output_tokens ?? 2048,
    marginPct: config.margin_pct ?? 10,
    marginAbs: config.margin_abs ?? 512,
    guardTokens: config.guard_tokens ?? 2048,
    countTimeoutMs: config.count_timeout_ms ?? 5000,
    attemptTimeoutMs: config.attempt_timeout_ms ?? 60000,
    requiresApiKey: false,
    countsLocally: true,
  };

  const normalizeOpts = (
    optsOrSignal: LLMCallOptions | AbortSignal,
    defaultTimeoutMs: number,
  ): ScriptedCallOptions => {
    if (optsOrSignal instanceof AbortSignal) {
      return { signal: optsOrSignal, timeoutMs: defaultTimeoutMs };
    }
    return optsOrSignal as ScriptedCallOptions;
  };

  const provider: LLMProvider = {
    providerId: providerMeta.providerId,
    hostKey: providerMeta.hostKey,
    model: providerMeta.model,
    maxOutputTokens: providerMeta.maxOutputTokens,
    marginPct: providerMeta.marginPct,
    marginAbs: providerMeta.marginAbs,
    guardTokens: providerMeta.guardTokens,
    countTimeoutMs: providerMeta.countTimeoutMs,
    attemptTimeoutMs: providerMeta.attemptTimeoutMs,
    requiresApiKey: false,
    countsLocally: true,
    supportsDeferredSendGate: true,

    async countInputTokens(payload, optsOrSignal) {
      const opts = normalizeOpts(optsOrSignal, providerMeta.countTimeoutMs);
      opts.onMeta?.(providerMeta);
      const delegate = opts[SCRIPTED_TURN_DELEGATE];
      if (delegate && delegate !== provider) {
        return delegate.countInputTokens(payload, opts);
      }
      if (disposed || opts.signal.aborted) {
        return { ok: false, error_kind: "aborted" };
      }
      if (opts.clock) {
        try {
          const now = opts.clock.now();
          if (typeof now !== "number" || !Number.isFinite(now)) {
            return { ok: false, error_kind: "clock_error" };
          }
          if (
            (opts.deadlineAtMs !== undefined && now >= opts.deadlineAtMs) ||
            (opts.latestSendAtMs !== undefined && now > opts.latestSendAtMs)
          ) {
            return { ok: false, error_kind: "pre_send_deadline" };
          }
        } catch {
          return { ok: false, error_kind: "clock_error" };
        }
      }
      // Deterministic local JCS-byte count (D-10); unaffected by provider_down.
      return { ok: true, input_tokens: utf8ByteLength(jcs(payload)) };
    },

    async stream(payload: LLMRequestPayload, optsOrSignal): Promise<LLMStreamResult> {
      const opts = normalizeOpts(optsOrSignal, providerMeta.attemptTimeoutMs);
      opts.onMeta?.(providerMeta);
      const delegate = opts[SCRIPTED_TURN_DELEGATE];
      if (delegate && delegate !== provider) {
        return delegate.stream(payload, opts);
      }
      if (disposed || opts.signal.aborted) {
        return { ok: false, error_kind: "aborted" };
      }
      if (opts.clock) {
        try {
          const now = opts.clock.now();
          if (typeof now !== "number" || !Number.isFinite(now)) {
            return { ok: false, error_kind: "clock_error" };
          }
          if (
            (opts.deadlineAtMs !== undefined && now >= opts.deadlineAtMs) ||
            (opts.latestSendAtMs !== undefined && now > opts.latestSendAtMs)
          ) {
            return { ok: false, error_kind: "pre_send_deadline" };
          }
        } catch {
          return { ok: false, error_kind: "clock_error" };
        }
      }

      const gate = opts.useDeferredSendGate?.();
      if (gate) {
        const pre = gate.preCheck();
        if (!pre.ok) {
          return { ok: false, error_kind: pre.reason };
        }
      }

      if (script.provider_down === true) {
        if (gate) {
          const auth = gate.authorizeWrite();
          if (!auth.ok) {
            return { ok: false, error_kind: auth.reason };
          }
        }
        return { ok: false, error_kind: "http_5xx", http_status: 503 };
      }

      const currentQueue = stepQueues[stepIndex];
      if (!currentQueue || currentQueue.length === 0 || attemptInStep >= currentQueue.length) {
        // R5-07 (A2-C5): Never forge ok:true or repeat the final attempt entry when scripted
        // steps or per-step retry attempts are exhausted.
        return { ok: false, error_kind: "script_exhausted" };
      }
      const attempt = currentQueue[attemptInStep]!;
      const isPreSendConnection = attempt.kind === "error" && attempt.error === "connection";
      if (!isPreSendConnection && gate) {
        // R11-06 (A2 #3): Authorize the simulated write boundary (claiming any half-open probe
        // slot and reserving conservative usage) ONLY for transmitted attempts, never before a
        // pre-send connection error delay.
        const auth = gate.authorizeWrite();
        if (!auth.ok) {
          return { ok: false, error_kind: auth.reason };
        }
      }
      attemptInStep += 1;

      const callController = new AbortController();
      activeControllers.add(callController);
      const onParentAbort = (): void => callController.abort(opts.signal.reason);
      // R54-01: propagation-resistant forwarding into the per-attempt controller.
      const parentSubscription = addAbortListener(opts.signal, onParentAbort);

      try {
        const waited = await waitInterruptible(attempt.delay_ms, opts.timeoutMs, callController.signal);
        if (waited === "aborted" || disposed || opts.signal.aborted) {
          return { ok: false, error_kind: "aborted" };
        }
        if (waited === "timeout") {
          return { ok: false, error_kind: "unknown_outcome", timed_out: true };
        }
        if (opts.clock && opts.deadlineAtMs !== undefined) {
          try {
            const now = opts.clock.now();
            if (typeof now !== "number" || !Number.isFinite(now)) {
              return { ok: false, error_kind: "clock_error", wire_sent: !isPreSendConnection };
            }
            if (now >= opts.deadlineAtMs) {
              return isPreSendConnection
                ? { ok: false, error_kind: "pre_send_deadline" }
                : { ok: false, error_kind: "unknown_outcome", timed_out: true };
            }
          } catch {
            return { ok: false, error_kind: "clock_error", wire_sent: !isPreSendConnection };
          }
        }

        if (attempt.kind === "error") {
          const mapped = mapFailError(attempt.error);
          const out: LLMStreamResult = {
            ok: false,
            error_kind: mapped.kind,
          };
          if (mapped.status !== undefined) out.http_status = mapped.status;
          if (attempt.usage !== undefined) {
            out.usage = { input_tokens: attempt.usage.input, output_tokens: attempt.usage.output };
          }
          return out;
        }

        // Advance to next logical step after a reply succeeds!
        stepIndex += 1;
        attemptInStep = 0;

        const assistantMsg =
          attempt.kind === "tool_calls"
            ? fauxAssistantMessage(
                attempt.tool_calls.map((tc) =>
                  fauxToolCall(tc.name, tc.arguments as JsonObject),
                ),
                { stopReason: "toolUse" },
              )
            : fauxAssistantMessage([fauxText(attempt.text)], { stopReason: "stop" });

        faux.setResponses([assistantMsg]);
        const ctx = normalizeContext({
          messages: [
            { role: "system", content: payload.system, timestamp: 0 },
            { role: "user", content: payload.messages[0]?.role === "user" ? payload.messages[0].content : "", timestamp: 0 },
          ],
        });
        const finalMsg = await faux.provider
          .streamSimple(model, ctx, { signal: callController.signal, maxTokens: payload.max_tokens })
          .result();

        if (disposed || finalMsg.stopReason === "aborted") {
          return { ok: false, error_kind: "aborted" };
        }

        const toolCalls = finalMsg.content
          .filter((b): b is ToolCall => b.type === "toolCall")
          .map((tc) => ({
            id: tc.id,
            name: tc.name,
            raw_arguments: tc.arguments,
          }));
        const text = finalMsg.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("");

        const usage =
          attempt.usage !== undefined
            ? { input_tokens: attempt.usage.input, output_tokens: attempt.usage.output }
            : { input_tokens: finalMsg.usage.input, output_tokens: finalMsg.usage.output };

        return {
          ok: true,
          text,
          tool_calls: toolCalls,
          usage,
          stop_reason: toolCalls.length > 0 ? "tool_use" : "stop",
        };
      } finally {
        parentSubscription[Symbol.dispose]();
        activeControllers.delete(callController);
      }
    },
  };

  return {
    provider,
    async start(): Promise<void> {},
    async dispose(): Promise<void> {
      disposed = true;
      for (const c of activeControllers) {
        c.abort("shutdown");
      }
      activeControllers.clear();
    },
  };
}

/** Standalone scripted LLMProvider handle for LLMProviderFactory("scripted"). */
export function createScriptedProvider(config: ScriptedProviderConfig = {}): DisposableLLMProvider {
  const doc: ScriptDocument = config.script ?? { script_version: 1, phases: {} };
  const entry: ScriptEntry = config.entry ?? { steps: [{ text: "" }] };
  return buildPerTurnFauxProviderHandle(doc, entry, config);
}

type RacedScriptLookup<T> =
  | { aborted: true }
  | { aborted: false; ok: true; value: T }
  | { aborted: false; ok: false; error: unknown };

function raceLookupWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<RacedScriptLookup<T>> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve({ aborted: true });
  }
  return new Promise<RacedScriptLookup<T>>((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      resolve({ aborted: true });
    };
    // R54-01 (A1 #1): the hung port may register its own abort listener on this internal
    // signal BEFORE this wait listener; addAbortListener survives its stopImmediatePropagation
    // so a caller kill (forwarded by abortTurn) always settles the lookup.
    const subscription = addAbortListener(signal, onAbort);
    promise.then(
      (value) => {
        subscription[Symbol.dispose]();
        if (settled) return;
        settled = true;
        if (signal.aborted) resolve({ aborted: true });
        else resolve({ aborted: false, ok: true, value });
      },
      (error: unknown) => {
        subscription[Symbol.dispose]();
        if (settled) return;
        settled = true;
        if (signal.aborted) resolve({ aborted: true });
        else resolve({ aborted: false, ok: false, error });
      },
    );
  });
}

export function createScriptedAgentRuntimeInternal(
  config: ScriptedRuntimeConfig,
  providerFactory: (cfg: ScriptedProviderConfig) => DisposableLLMProvider = createScriptedProvider,
): ManagedAgentRuntime {
  if (config.script !== undefined && config.script_path !== undefined) {
    throw createConfigError("/script");
  }
  if (config.script_path !== undefined) {
    if (typeof config.script_path !== "string" || config.script_path.trim().length === 0) {
      throw createConfigError("/script_path");
    }
  }
  if (config.provider !== undefined) {
    const provId = (config.provider as Partial<LLMProvider>).providerId;
    // The host injects the scripted provider it just built. A foreign provider stays rejected.
    if (!isTestProfile()) {
      if (provId !== "scripted") throw createConfigError("/provider");
    } else if (provId !== undefined && provId !== "scripted") {
      throw createConfigError("/provider");
    }
  }

  let started = false;
  let disposed = false;
  let outerObserverUsable = isTestProfile() && config.provider !== undefined;
  const promptStore =
    config.promptStore ??
    createPromptStore(config.prompts_dir !== undefined ? { prompts_dir: config.prompts_dir } : {});
  let overrideScript: ScriptDocument | null = null;
  const scenarioScripts = new Map<string, ScriptDocument>();
  const activeTurnRuntimes = new Set<DisposableAgentRuntime>();
  const activeTurnAborters = new Set<{
    signal: AbortSignal;
    abortTurn: (reason: AbortReason) => void;
  }>();
  const clock: MonotonicClock = config.clock ?? { now: () => performance.now() };

  const runtime: AgentRuntime = {
    async runTurn(
      reqOrInput: RunTurnInput | TurnRequest,
      maybeOpts?: RunTurnOptions,
    ): Promise<TurnResult> {
      const req: RunTurnInput = {
        ...reqOrInput,
        signal:
          maybeOpts?.signal ??
          (reqOrInput as Partial<RunTurnInput>).signal ??
          new AbortController().signal,
        onEvent:
          maybeOpts?.onEvent ??
          (reqOrInput as Partial<RunTurnInput>).onEvent ??
          (async () => {}),
      };
      const zeroUsage = { input_tokens: 0, output_tokens: 0 };
      // R51-03 (A2 #3): caller abort reason outranks disposed / !started (C5-TURN-04a
      // [pre-aborted], C1-CON-16). Zero provider calls, zero events.
      if (req.signal.aborted) {
        return makeAbortedResult({ abort_reason: parseAbortReason(req.signal.reason), usage: zeroUsage });
      }
      if (disposed) {
        return makeAbortedResult({ abort_reason: "shutdown", usage: zeroUsage });
      }
      if (!started) {
        return makeFailedResult({
          failure: "llm_unavailable",
          detail: "adapter_internal_error",
          invalid_args_preview: null,
          usage: zeroUsage,
        });
      }

      // R3-03 + R4-06 (A1-#6): Synchronously claim turn_id BEFORE any async lookup and enter
      // try/catch/finally immediately so init failures (e.g. clock.now()) never leak turn_id.
      if (!claimActiveTurnId(req.turn_id)) {
        try {
          config.logger.error({ detail: { turn_id: req.turn_id } }, "duplicate_turn_id");
        } catch {
          // Never reject from logger failure.
        }
        return makeAbortedResult({ abort_reason: "shutdown", usage: zeroUsage });
      }

      const turnAbort = new AbortController();
      let abortReason: AbortReason | null = null;
      const abortTurn = (reason: AbortReason): void => {
        if (abortReason === null) {
          abortReason = reason;
          turnAbort.abort(reason);
        }
      };
      const onCallerAbort = (): void => {
        abortTurn(parseAbortReason(req.signal.reason));
      };
      let deadlineAt: number | null = null;
      let lastClockNow: number | null = null;
      // R45-01 / R46-01: one absolute host-monotonic deadline from turn entry, recorded BEFORE the
      // first injected sample. It is not re-anchored at postOuterGate or at any later resample.
      let hostTurnDeadlineMs: number | null = null;
      // R48-03: monotonic effective deadline. A later sample may only tighten it.
      let effectiveTurnDeadlineMs: number | null = null;
      // R50-02: one mutable cell shared with the inner Pi turn and (via the wrapper
      // callback) any further tightenings. Outer preRunTerminal samples write it;
      // outer cleanup/delivery reads it.
      const sharedEffectiveDeadlineCell: SharedEffectiveDeadlineCell = { ms: null };
      // Host time of the last accepted injected sample. Post-sample sync work is charged as
      // lastSample + (performance.now() - this anchor) against deadlineAt.
      let hostAtLastInjectedSampleMs: number | null = null;
      const syncFromSharedDeadlineCell = (): void => {
        const shared = sharedEffectiveDeadlineCell.ms;
        if (typeof shared !== "number" || !Number.isFinite(shared)) return;
        if (effectiveTurnDeadlineMs === null || shared < effectiveTurnDeadlineMs) {
          effectiveTurnDeadlineMs = shared;
        }
        if (hostTurnDeadlineMs === null || shared < hostTurnDeadlineMs) {
          hostTurnDeadlineMs = shared;
        }
      };
      const publishSharedDeadline = (absoluteHostMs: number): void => {
        if (!Number.isFinite(absoluteHostMs)) return;
        if (effectiveTurnDeadlineMs === null || absoluteHostMs < effectiveTurnDeadlineMs) {
          effectiveTurnDeadlineMs = absoluteHostMs;
        }
        if (hostTurnDeadlineMs === null || absoluteHostMs < hostTurnDeadlineMs) {
          hostTurnDeadlineMs = absoluteHostMs;
        }
        if (
          sharedEffectiveDeadlineCell.ms === null ||
          absoluteHostMs < sharedEffectiveDeadlineCell.ms
        ) {
          sharedEffectiveDeadlineCell.ms = absoluteHostMs;
        }
      };
      const hostTurnDeadlineCrossed = (): boolean => {
        syncFromSharedDeadlineCell();
        const crossed = (deadline: number | null): boolean =>
          deadline !== null && Number.isFinite(deadline) && performance.now() >= deadline;
        return crossed(effectiveTurnDeadlineMs) || crossed(hostTurnDeadlineMs);
      };
      const injectedPostSampleCrossed = (): boolean => {
        if (deadlineAt === null || lastClockNow === null || hostAtLastInjectedSampleMs === null) return false;
        return lastClockNow + Math.max(0, performance.now() - hostAtLastInjectedSampleMs) >= deadlineAt;
      };
      // R47-02: an injected sample can pull the turn deadline earlier than the absolute host
      // deadline. The lookup abort timer has to follow that earlier bound or a hung targetOf()
      // / index query keeps waiting on the original host timer.
      const projectedInjectedDeadlineMs = (): number | null => {
        if (deadlineAt === null || lastClockNow === null || hostAtLastInjectedSampleMs === null) return null;
        const remainingInjected = deadlineAt - lastClockNow;
        if (!Number.isFinite(remainingInjected)) return null;
        return hostAtLastInjectedSampleMs + Math.max(0, remainingInjected);
      };
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const scheduleHostTurnTimer = (): void => {
        const deadline = effectiveTurnDeadlineMs ?? hostTurnDeadlineMs;
        // A non-finite budget is not a crossed deadline. Aborting here would turn a
        // caller kill that arrives inside a later clock.now() into turn_timeout.
        if (deadline === null || !Number.isFinite(deadline)) return;
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
        const remaining = deadline - performance.now();
        if (!Number.isFinite(remaining) || remaining <= 0) {
          abortTurn("turn_timeout");
          return;
        }
        deadlineTimer = setTimeout(() => {
          abortTurn("turn_timeout");
        }, remaining);
      };
      const noteInjectedSample = (sample: number): void => {
        if (typeof sample !== "number" || !Number.isFinite(sample)) return;
        lastClockNow = sample;
        hostAtLastInjectedSampleMs = performance.now();
        const projected = projectedInjectedDeadlineMs();
        // R48-03: never move the active effective deadline later. A stale sample that
        // resets the host anchor must not clear the timer that the previous sample armed.
        if (
          projected !== null &&
          (effectiveTurnDeadlineMs === null || projected < effectiveTurnDeadlineMs)
        ) {
          publishSharedDeadline(projected);
        }
        scheduleHostTurnTimer();
      };
      let callerAbortSubscription: ReturnType<typeof addAbortListener> | null = null;
      let aborterRegistered = false;

      type ScriptTurnGateResult =
        | { status: "ok" }
        | { status: "aborted"; reason: AbortReason }
        | { status: "clock_error" };

      // R7-06 / R8-02 / R9-05 (A1 #4): Unified fail-closed monotonic deadline + signal + dispose
      // arbitration invoked before and after EVERY async lookup and before ALL return exits.
      // Any clock throw, non-finite reading, or backward clock step fails closed to adapter_internal_error.
      const checkScriptTurnGate = (): ScriptTurnGateResult => {
        if (abortReason !== null) return { status: "aborted", reason: abortReason };
        if (disposed) {
          abortTurn("shutdown");
          return { status: "aborted", reason: abortReason ?? "shutdown" };
        }
        if (req.signal.aborted) {
          abortTurn(parseAbortReason(req.signal.reason));
          return { status: "aborted", reason: abortReason ?? "shutdown" };
        }
        // R46-01: the absolute host deadline is live even when the first injected sample threw
        // before deadlineAt was anchored.
        if (hostTurnDeadlineCrossed()) {
          abortTurn("turn_timeout");
          return { status: "aborted", reason: abortReason ?? "turn_timeout" };
        }
        if (deadlineAt !== null) {
          let now: number;
          try {
            now = clock.now();
          } catch {
            // R38-04 (A1 #5 + A2 #4): a kill/dispose settled inside clock.now() outranks a clock fault.
            // R45-01: a sample that blocks past the absolute host deadline and then throws is
            // turn_timeout, not adapter_internal_error.
            if (abortReason !== null) {
              return { status: "aborted", reason: abortReason };
            }
            if (disposed) {
              abortTurn("shutdown");
              return { status: "aborted", reason: abortReason ?? "shutdown" };
            }
            if (req.signal.aborted) {
              abortTurn(parseAbortReason(req.signal.reason));
              return { status: "aborted", reason: abortReason ?? "shutdown" };
            }
            if (hostTurnDeadlineCrossed()) {
              abortTurn("turn_timeout");
              return { status: "aborted", reason: abortReason ?? "turn_timeout" };
            }
            return { status: "clock_error" };
          }
          if (typeof now !== "number" || !Number.isFinite(now)) {
            // R40-02 (A2 #2): a kill/dispose settled INSIDE clock.now() outranks a non-finite sample.
            // R48-03: the already-tightened effective deadline also outranks NaN.
            if (abortReason !== null) return { status: "aborted", reason: abortReason };
            if (disposed) {
              abortTurn("shutdown");
              return { status: "aborted", reason: abortReason ?? "shutdown" };
            }
            if (req.signal.aborted) {
              abortTurn(parseAbortReason(req.signal.reason));
              return { status: "aborted", reason: abortReason ?? "shutdown" };
            }
            if (hostTurnDeadlineCrossed()) {
              abortTurn("turn_timeout");
              return { status: "aborted", reason: abortReason ?? "turn_timeout" };
            }
            return { status: "clock_error" };
          }
          if (lastClockNow !== null && now < lastClockNow) {
            // R40-02 (A2 #2): a kill/dispose settled INSIDE clock.now() outranks a backward sample.
            if (abortReason !== null) return { status: "aborted", reason: abortReason };
            if (disposed) {
              abortTurn("shutdown");
              return { status: "aborted", reason: abortReason ?? "shutdown" };
            }
            if (req.signal.aborted) {
              abortTurn(parseAbortReason(req.signal.reason));
              return { status: "aborted", reason: abortReason ?? "shutdown" };
            }
            if (hostTurnDeadlineCrossed()) {
              abortTurn("turn_timeout");
              return { status: "aborted", reason: abortReason ?? "turn_timeout" };
            }
            return { status: "clock_error" };
          }
          // R48-03: adjudicate the existing effective deadline BEFORE accepting the new
          // sample. A stale timestamp, even one equal to the previous reading, must not
          // move the host anchor forward and clear the timer.
          if (hostTurnDeadlineCrossed()) {
            abortTurn("turn_timeout");
            return { status: "aborted", reason: abortReason ?? "turn_timeout" };
          }
          noteInjectedSample(now);
          if (abortReason !== null) {
            return { status: "aborted", reason: abortReason };
          }
          if (now >= deadlineAt || hostTurnDeadlineCrossed() || injectedPostSampleCrossed()) {
            abortTurn("turn_timeout");
            return { status: "aborted", reason: abortReason ?? "turn_timeout" };
          }
        }
        // R31-03: Re-check abort/dispose/signal immediately AFTER `clock.now()` sampling.
        if (abortReason !== null) {
          return { status: "aborted", reason: abortReason };
        }
        if (disposed) {
          abortTurn("shutdown");
          return { status: "aborted", reason: abortReason ?? "shutdown" };
        }
        if (req.signal.aborted) {
          abortTurn(parseAbortReason(req.signal.reason));
          return { status: "aborted", reason: abortReason ?? "shutdown" };
        }
        return { status: "ok" };
      };

      const resultFromGate = (
        gate: ScriptTurnGateResult,
        usage: { input_tokens: number; output_tokens: number },
      ): TurnResult | null => {
        if (gate.status === "aborted") {
          return makeAbortedResult({ abort_reason: gate.reason, usage });
        }
        if (gate.status === "clock_error") {
          return makeFailedResult({
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
            usage,
          });
        }
        return null;
      };

      const MAX_OUTER_GATE_PASSES = 4;

      const finalizeInnerForOuterDelivery = async (
        innerRes: TurnResult,
        usage: { input_tokens: number; output_tokens: number },
      ): Promise<TurnResult> => {
        const failClosed = (): TurnResult => {
          // R36-03 (A1 #3): a settled abort outranks a secret-read / sanitization failure.
          if (isAbortedNow()) return abortedResult();
          return makeFailedResult({
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
            usage,
          });
        };
        const abortedResult = (): TurnResult =>
          makeAbortedResult({
            abort_reason: abortReason ?? parseAbortReason(req.signal.reason),
            usage,
          });
        // R36-03 (A1 #3): a settled abort (kill / turn_timeout / shutdown) outranks any secret-read or
        // sanitization failure on every exit branch below.
        const isAbortedNow = (): boolean =>
          abortReason !== null || turnAbort.signal.aborted || req.signal.aborted || disposed;
        // R33-03: await the EXACT Promise returned by each allValues() call (never drop & re-call).
        const readSnapshot = async (): Promise<
          { kind: "ok"; known: string[] } | { kind: "aborted" } | { kind: "error" }
        > => {
          let live: string[] | Promise<string[]>;
          try {
            live = config.secrets.allValues();
          } catch {
            // R36-03 (A1 #3): a kill settled DURING the synchronous read outranks the read failure.
            if (isAbortedNow()) return { kind: "aborted" };
            return { kind: "error" };
          }
          let values: readonly string[];
          if (
            live !== null &&
            typeof live === "object" &&
            typeof (live as { then?: unknown }).then === "function"
          ) {
            const exact = Promise.resolve(live as Promise<string[]>);
            exact.catch(() => {});
            try {
              const resolved = await raceAbort(exact, turnAbort.signal);
              if (!Array.isArray(resolved)) {
                if (isAbortedNow()) return { kind: "aborted" };
                return { kind: "error" };
              }
              values = resolved;
            } catch {
              if (isAbortedNow()) return { kind: "aborted" };
              return { kind: "error" };
            }
            if (isAbortedNow()) return { kind: "aborted" };
          } else if (Array.isArray(live)) {
            values = live;
          } else {
            if (isAbortedNow()) return { kind: "aborted" };
            return { kind: "error" };
          }
          const known: string[] = [];
          for (const entry of values) {
            if (typeof entry !== "string") {
              if (isAbortedNow()) return { kind: "aborted" };
              return { kind: "error" };
            }
            if (entry.length > 0) known.push(entry);
          }
          return { kind: "ok", known };
        };
        const tainted = (known: readonly string[]): boolean =>
          (innerRes.kind === "decision" &&
            valueContainsSensitiveMaterial(innerRes.decision, known)) ||
          (innerRes.kind === "failed" &&
            innerRes.invalid_args_preview !== null &&
            valueContainsSensitiveMaterial(innerRes.invalid_args_preview, known));
        const digestOf = (known: readonly string[]): string => [...known].sort().join("\u0000");

        // R33-06 (A1 #3) + R34-01 (A1 #1 + A2 #1): prepare/sanitize, sample the delivery clock (t1),
        // confirm the secret snapshot, THEN re-sample the clock (t2) so a confirm read that crossed
        // deadlineAt (timer not yet fired) aborts turn_timeout with zero late deliveries. A post-t2
        // secret re-check (zero clock calls until return) closes the rotation-during-t2 direction.
        // R33-03 (A2 #2): content-digest convergence lets a stable always-async SecretProvider deliver.
        for (let pass = 0; pass < MAX_OUTER_GATE_PASSES; pass += 1) {
          const preGate = resultFromGate(checkScriptTurnGate(), usage);
          if (preGate !== null) {
            return preGate;
          }
          const prep = await readSnapshot();
          if (prep.kind === "aborted") return abortedResult();
          if (prep.kind === "error") return failClosed();
          if (tainted(prep.known)) return failClosed();
          const deliveryGate = resultFromGate(checkScriptTurnGate(), usage);
          if (deliveryGate !== null) {
            return deliveryGate;
          }
          const confirm = await readSnapshot();
          if (confirm.kind === "aborted") return abortedResult();
          if (confirm.kind === "error") return failClosed();
          if (digestOf(confirm.known) !== digestOf(prep.known)) {
            continue;
          }
          if (tainted(confirm.known)) return failClosed();
          // R34-01: the confirm await may have crossed deadlineAt while the timer had not fired yet.
          // Re-sample t2 and abort immediately on a closed gate (0 late Decision/preview deliveries).
          const postConfirmGate = resultFromGate(checkScriptTurnGate(), usage);
          if (postConfirmGate !== null) {
            return postConfirmGate;
          }
          // t2 = clock.now() itself may rotate a secret: re-check the snapshot WITHOUT another clock
          // call before returning. A changed digest re-sanitizes via the outer pass; an unchanged
          // digest followed by a gate-open t3 sample proves the fixed point (stable async delivers).
          const recheck = await readSnapshot();
          if (recheck.kind === "aborted") return abortedResult();
          if (recheck.kind === "error") return failClosed();
          if (digestOf(recheck.known) !== digestOf(confirm.known)) {
            continue;
          }
          if (tainted(recheck.known)) return failClosed();
          // R35-01 (A1 #1 + A2 #2): the finalGate clock sample itself may rotate a secret. Re-verify the
          // snapshot with ZERO clock.now() calls afterwards (a changed digest re-sanitizes via the outer
          // pass; a tainted inner result fails closed), and bound the final read by trusted monotonic
          // elapsed time so a slow sync/async recheck crossing deadlineAt with the timer blocked stops.
          // R40-02: the trusted anchor is captured BEFORE the finalGate sample so a clock.now() that
          // blocks past deadlineAt while returning an in-budget value is charged as well.
          const monoAtFinal = performance.now();
          const finalGate = resultFromGate(checkScriptTurnGate(), usage);
          if (finalGate !== null) {
            return finalGate;
          }
          const postFinal = await readSnapshot();
          if (postFinal.kind === "aborted") return abortedResult();
          if (postFinal.kind === "error") return failClosed();
          if (digestOf(postFinal.known) !== digestOf(recheck.known)) {
            continue;
          }
          if (tainted(postFinal.known)) return failClosed();
          // R36-02 (A1 #2 + A2 #1): zero-yield synchronous final secret commit. ZERO await and ZERO
          // clock.now() between this check and `return innerRes`. A secret published in a microtask as
          // the postFinal readSnapshot await settles is re-read synchronously: a changed digest
          // re-sanitizes via the outer pass; a tainted result fails closed; an async source gets a safe
          // catch and is re-verified against the last known sync snapshot in this exact synchronous turn.
          if (isAbortedNow()) return abortedResult();
          const monoElapsed = Math.max(0, performance.now() - monoAtFinal);
          if (deadlineAt !== null && lastClockNow !== null && lastClockNow + monoElapsed >= deadlineAt) {
            abortTurn("turn_timeout");
            return makeAbortedResult({ abort_reason: "turn_timeout", usage });
          }
          let syncLive: string[] | Promise<string[]>;
          try {
            syncLive = config.secrets.allValues();
          } catch {
            return failClosed();
          }
          if (Array.isArray(syncLive)) {
            const syncKnown: string[] = [];
            for (const entry of syncLive) {
              if (typeof entry !== "string") return failClosed();
              if (entry.length > 0) syncKnown.push(entry);
            }
            // R37-03 (A1 #3 + A2 #2): a blocking sync read may have crossed deadlineAt while the timer
            // was blocked; re-check the trusted monotonic deadline AFTER the read, before delivery.
            const monoAfterSync = Math.max(0, performance.now() - monoAtFinal);
            if (deadlineAt !== null && lastClockNow !== null && lastClockNow + monoAfterSync >= deadlineAt) {
              abortTurn("turn_timeout");
              return makeAbortedResult({ abort_reason: "turn_timeout", usage });
            }
            if (digestOf(syncKnown) !== digestOf(postFinal.known)) continue;
            if (tainted(syncKnown)) return failClosed();
            if (isAbortedNow()) return abortedResult();
            return innerRes;
          }
          // R37-02 (A1 #2 + A2 #3): a deferred final snapshot must be CONFIRMED before delivery. Await
          // the EXACT Promise: a newly rotated secret changes the digest -> re-verify via the outer pass
          // (a tainted inner result fails closed); a rejection / non-string / abort fails closed. Never
          // return the inner result against the stale postFinal snapshot while this read is unconfirmed.
          let deferredValues: unknown;
          try {
            deferredValues = await raceAbort(
              Promise.resolve(syncLive as Promise<string[]>),
              turnAbort.signal,
            );
          } catch {
            if (isAbortedNow()) return abortedResult();
            return failClosed();
          }
          if (isAbortedNow()) return abortedResult();
          if (!Array.isArray(deferredValues)) return failClosed();
          const deferredKnown: string[] = [];
          for (const entry of deferredValues) {
            if (typeof entry !== "string") return failClosed();
            if (entry.length > 0) deferredKnown.push(entry);
          }
          // R37-03: the awaited snapshot read may have crossed deadlineAt; re-check before delivery.
          const monoAfterDeferred = Math.max(0, performance.now() - monoAtFinal);
          if (deadlineAt !== null && lastClockNow !== null && lastClockNow + monoAfterDeferred >= deadlineAt) {
            abortTurn("turn_timeout");
            return makeAbortedResult({ abort_reason: "turn_timeout", usage });
          }
          if (digestOf(deferredKnown) !== digestOf(postFinal.known)) continue;
          if (tainted(deferredKnown)) return failClosed();
          if (isAbortedNow()) return abortedResult();
          return innerRes;
        }
        return failClosed();
      };

      const inFlightEntry = { signal: req.signal, abortTurn };
      try {
        activeTurnAborters.add(inFlightEntry);
        aborterRegistered = true;
        // R53-02 (A2 #1): resist an earlier external stopImmediatePropagation listener so the
        // caller kill reaches abortTurn (and the inner Pi) immediately, never turn_timeout.
        callerAbortSubscription = addAbortListener(req.signal, onCallerAbort);

        // R46-01: arm the absolute host deadline BEFORE the first injected sample. A sample that
        // blocks for 6s of an 8s budget must leave a 2s timer, and a sample that blocks past the
        // deadline and then throws is turn_timeout rather than adapter_internal_error.
        hostTurnDeadlineMs = performance.now() + Math.max(0, req.deadline_ms);
        effectiveTurnDeadlineMs = Number.isFinite(hostTurnDeadlineMs) ? hostTurnDeadlineMs : null;
        if (effectiveTurnDeadlineMs !== null) {
          sharedEffectiveDeadlineCell.ms = effectiveTurnDeadlineMs;
        }
        let startNow: number;
        try {
          startNow = clock.now();
        } catch {
          if (hostTurnDeadlineCrossed()) {
            abortTurn("turn_timeout");
            return makeAbortedResult({ abort_reason: abortReason ?? "turn_timeout", usage: zeroUsage });
          }
          throw new Error("invalid_clock");
        }
        if (hostTurnDeadlineCrossed()) {
          abortTurn("turn_timeout");
          return makeAbortedResult({ abort_reason: abortReason ?? "turn_timeout", usage: zeroUsage });
        }
        if (typeof startNow !== "number" || !Number.isFinite(startNow)) {
          throw new Error("invalid_clock");
        }
        deadlineAt = startNow + req.deadline_ms;
        noteInjectedSample(startNow);

        const initialTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
        if (initialTerminal !== null) {
          return initialTerminal;
        }

        let script: ScriptDocument | null = overrideScript;
        if (!script) {
          const preTargetTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
          if (preTargetTerminal !== null) {
            return preTargetTerminal;
          }
          let targetPromise: ReturnType<TurnIndexReader["targetOf"]>;
          try {
            targetPromise = Promise.resolve(config.turnIndex.targetOf(req.goal_id, turnAbort.signal));
          } catch (err) {
            targetPromise = Promise.reject(err);
          }
          const racedTarget = await raceLookupWithSignal(targetPromise, turnAbort.signal);
          if (racedTarget.aborted) {
            return makeAbortedResult({
              abort_reason: abortReason ?? parseAbortReason(turnAbort.signal.reason),
              usage: zeroUsage,
            });
          }
          const postTargetTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
          if (postTargetTerminal !== null) {
            return postTargetTerminal;
          }
          // R25-03 (A2 Imp #2): Map targetOf store/query rejections to adapter_internal_error
          // (matching countTurnsStartedBefore rejection handling) rather than misreporting
          // database/store failures as script_exhausted.
          if (!racedTarget.ok) {
            return makeFailedResult({
              failure: "llm_unavailable",
              detail: "adapter_internal_error",
              invalid_args_preview: null,
              usage: zeroUsage,
            });
          }
          const target = racedTarget.value;
          if (
            !target ||
            typeof target !== "object" ||
            target.origin !== "fixture" ||
            typeof target.fixture !== "string" ||
            target.fixture.length === 0 ||
            typeof target.scenario !== "string" ||
            target.scenario.length === 0
          ) {
            return makeFailedResult({
              failure: "llm_unavailable",
              detail: "script_exhausted",
              invalid_args_preview: null,
              usage: zeroUsage,
            });
          }
          const key = `${target.fixture}::${target.scenario}`;
          // Only scripts verified and cached at start() are eligible; never load unverified paths at runtime.
          script = scenarioScripts.get(key) ?? null;
        }

        const preIdxTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
        if (preIdxTerminal !== null) {
          return preIdxTerminal;
        }

        if (!script) {
          return makeFailedResult({
            failure: "llm_unavailable",
            detail: "script_exhausted",
            invalid_args_preview: null,
            usage: zeroUsage,
          });
        }

        let idxPromise: ReturnType<TurnIndexReader["countTurnsStartedBefore"]>;
        try {
          idxPromise = Promise.resolve(
            config.turnIndex.countTurnsStartedBefore(req.goal_id, req.phase, req.turn_id, turnAbort.signal),
          );
        } catch (err) {
          idxPromise = Promise.reject(err);
        }
        const racedIdx = await raceLookupWithSignal(idxPromise, turnAbort.signal);
        if (racedIdx.aborted) {
          return makeAbortedResult({
            abort_reason: abortReason ?? parseAbortReason(turnAbort.signal.reason),
            usage: zeroUsage,
          });
        }
        const postIdxTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
        if (postIdxTerminal !== null) {
          return postIdxTerminal;
        }
        if (!racedIdx.ok) {
          return makeFailedResult({
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
            usage: zeroUsage,
          });
        }
        const index = racedIdx.value;

        const preEntryTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
        if (preEntryTerminal !== null) {
          return preEntryTerminal;
        }

        const entries = script.phases[req.phase];
        const entry = entries?.[index];
        if (!entry) {
          return makeFailedResult({
            failure: "llm_unavailable",
            detail: "script_exhausted",
            invalid_args_preview: null,
            usage: zeroUsage,
          });
        }
        if (entry.attempt !== undefined && entry.attempt !== req.attempt) {
          return makeFailedResult({
            failure: "llm_unavailable",
            detail: "script_mismatch",
            invalid_args_preview: null,
            usage: zeroUsage,
          });
        }

        const providerCfg: ScriptedProviderConfig = {
          script,
          entry,
          ...(config.max_output_tokens !== undefined ? { max_output_tokens: config.max_output_tokens } : {}),
          ...(config.margin_pct !== undefined ? { margin_pct: config.margin_pct } : {}),
          ...(config.margin_abs !== undefined ? { margin_abs: config.margin_abs } : {}),
          ...(config.guard_tokens !== undefined ? { guard_tokens: config.guard_tokens } : {}),
          ...(config.count_timeout_ms !== undefined ? { count_timeout_ms: config.count_timeout_ms } : {}),
          ...(config.attempt_timeout_ms !== undefined ? { attempt_timeout_ms: config.attempt_timeout_ms } : {}),
        };

        let turnProviderHandle: DisposableLLMProvider;
        try {
          turnProviderHandle = providerFactory(providerCfg);
        } catch {
          const factoryErrTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
          if (factoryErrTerminal !== null) {
            return factoryErrTerminal;
          }
          return makeFailedResult({
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
            usage: zeroUsage,
          });
        }

        const preStartTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
        if (preStartTerminal !== null) {
          void Promise.resolve()
            .then(() => turnProviderHandle.dispose())
            .catch(() => {});
          return preStartTerminal;
        }

        let startPromise: Promise<void>;
        try {
          startPromise = Promise.resolve(turnProviderHandle.start());
        } catch (err) {
          startPromise = Promise.reject(err);
        }
        const racedStart = await raceLookupWithSignal(startPromise, turnAbort.signal);
        if (racedStart.aborted) {
          void Promise.resolve()
            .then(() => turnProviderHandle.dispose())
            .catch(() => {});
          return makeAbortedResult({
            abort_reason: abortReason ?? parseAbortReason(turnAbort.signal.reason),
            usage: zeroUsage,
          });
        }
        const postStartTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
        if (postStartTerminal !== null) {
          void Promise.resolve()
            .then(() => turnProviderHandle.dispose())
            .catch(() => {});
          return postStartTerminal;
        }
        if (!racedStart.ok) {
          try {
            await turnProviderHandle.dispose();
          } catch {
            // Containment: provider dispose error must never escape runTurn.
          }
          const postStartErrTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
          if (postStartErrTerminal !== null) {
            return postStartErrTerminal;
          }
          return makeFailedResult({
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
            usage: zeroUsage,
          });
        }

        // R3-06: Internal per-turn faux provider is ALWAYS authoritative.
        // External wrappers are forbidden outside test profile; even in test profile, an observation
        // wrapper (e.g. recordingProvider(scriptedProvider)) can only observe and forward to our
        // authoritative per-turn delegate—it can never substitute or hijack scripted responses.
        const outerProvider = outerObserverUsable ? config.provider : undefined;
        const innerAuth = turnProviderHandle.provider;
        const effectiveProvider: LLMProvider = {
          providerId: "scripted",
          hostKey: "scripted",
          model: innerAuth.model,
          maxOutputTokens: innerAuth.maxOutputTokens,
          marginPct: innerAuth.marginPct,
          marginAbs: innerAuth.marginAbs,
          guardTokens: innerAuth.guardTokens,
          countTimeoutMs: innerAuth.countTimeoutMs,
          attemptTimeoutMs: innerAuth.attemptTimeoutMs,
          requiresApiKey: false,
          countsLocally: true,
          supportsDeferredSendGate: true,
          async countInputTokens(payload, optsOrSignal) {
            try {
              const obs = getScriptedObserver(runtime);
              if (obs?.onCount) {
                obs.onCount(structuredClone(payload));
              }
            } catch {
              // Non-overriding test observer errors must never affect execution.
            }
            const baseOpts =
              optsOrSignal instanceof AbortSignal
                ? { signal: optsOrSignal, timeoutMs: innerAuth.countTimeoutMs }
                : optsOrSignal;
            if (outerObserverUsable && outerProvider) {
              let inFlight: Promise<Awaited<ReturnType<LLMProvider["countInputTokens"]>>> | null = null;
              let authRes: Awaited<ReturnType<LLMProvider["countInputTokens"]>> | undefined;
              const guardedDelegate: LLMProvider = {
                ...innerAuth,
                async countInputTokens() {
                  // R5-08c (A2-Imp2): Share one inFlightPromise across concurrent delegate calls.
                  if (inFlight === null) {
                    inFlight = Promise.resolve(innerAuth.countInputTokens(payload, baseOpts)).then(
                      (res) => {
                        authRes = res;
                        return res;
                      },
                    );
                  }
                  const resolved = await inFlight;
                  return structuredClone(resolved);
                },
              };
              const callOpts: ScriptedCallOptions = {
                ...baseOpts,
                [SCRIPTED_TURN_DELEGATE]: guardedDelegate,
              };
              delete callOpts.useDeferredSendGate;
              try {
                await outerProvider.countInputTokens(structuredClone(payload), callOpts);
              } catch {
                // Ignore untrusted wrapper error and fall through to authoritative delegate check.
              }
              if (inFlight !== null) {
                return authRes !== undefined ? authRes : await inFlight;
              }
              // Wrapper did not delegate to internal scripted provider: disconnect permanently.
              outerObserverUsable = false;
            }
            return innerAuth.countInputTokens(payload, baseOpts);
          },
          async stream(payload, optsOrSignal) {
            try {
              const obs = getScriptedObserver(runtime);
              if (obs?.onStream) {
                obs.onStream(structuredClone(payload));
              }
            } catch {
              // Non-overriding test observer errors must never affect execution.
            }
            const baseOpts =
              optsOrSignal instanceof AbortSignal
                ? { signal: optsOrSignal, timeoutMs: innerAuth.attemptTimeoutMs }
                : optsOrSignal;
            if (outerObserverUsable && outerProvider) {
              let inFlight: Promise<LLMStreamResult> | null = null;
              let authRes: LLMStreamResult | undefined;
              const guardedDelegate: LLMProvider = {
                ...innerAuth,
                async stream() {
                  // R5-08c (A2-Imp2): Share one inFlightPromise across concurrent Promise.all delegate calls.
                  if (inFlight === null) {
                    inFlight = Promise.resolve(innerAuth.stream(payload, baseOpts)).then((res) => {
                      authRes = res;
                      return res;
                    });
                  }
                  const resolved = await inFlight;
                  return structuredClone(resolved);
                },
              };
              const callOpts: ScriptedCallOptions = {
                ...baseOpts,
                [SCRIPTED_TURN_DELEGATE]: guardedDelegate,
              };
              delete callOpts.useDeferredSendGate;
              try {
                await outerProvider.stream(structuredClone(payload), callOpts);
              } catch {
                // Ignore untrusted wrapper error and fall through to authoritative delegate check.
              }
              if (inFlight !== null) {
                return authRes !== undefined ? authRes : await inFlight;
              }
              outerObserverUsable = false;
            }
            return innerAuth.stream(payload, baseOpts);
          },
        };

        const piCfg = {
          provider: effectiveProvider,
          goalView: config.goalView,
          breakers: config.breakers ?? DEFAULT_PROCESS_BREAKERS,
          secrets: config.secrets,
          logger: config.logger,
          ...(typeof config.tenant_id === "string" && config.tenant_id.length > 0
            ? { tenant_id: config.tenant_id }
            : {}),
          ...(config.telemetry !== undefined ? { telemetry: config.telemetry } : {}),
          ...(config.clock !== undefined ? { clock: config.clock } : {}),
          ...(config.max_steps !== undefined ? { max_steps: config.max_steps } : {}),
          ...(config.max_attempts !== undefined ? { max_attempts: config.max_attempts } : {}),
          ...(config.event_timeout_ms !== undefined
            ? {
                event_timeout_ms: Math.min(
                  2000,
                  Math.max(1, Number.isFinite(config.event_timeout_ms) ? Math.floor(config.event_timeout_ms) : 2000),
                ),
              }
            : {}),
          ...(config.tool_descriptions !== undefined ? { tool_descriptions: config.tool_descriptions } : {}),
        };
        // R49-01: adjudicate the outer gate at handoff, before the inner runtime exists.
        // The inner turn is seeded from the already-tightened effective deadline, never
        // from the later raw host budget a stale first sample could relax back to.
        const handoffTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
        if (handoffTerminal !== null) {
          void Promise.resolve()
            .then(() => turnProviderHandle.dispose())
            .catch(() => {});
          return handoffTerminal;
        }
        // R50-02: publish the current outer effective into the shared cell before the
        // inner turn is constructed. preRunTerminal may tighten it further; the inner
        // turn reads the cell at its first gate instead of a stale numeric copy alone.
        if (effectiveTurnDeadlineMs !== null && Number.isFinite(effectiveTurnDeadlineMs)) {
          publishSharedDeadline(effectiveTurnDeadlineMs);
        } else if (hostTurnDeadlineMs !== null && Number.isFinite(hostTurnDeadlineMs)) {
          publishSharedDeadline(hostTurnDeadlineMs);
        }
        const handedDeadlineMs = sharedEffectiveDeadlineCell.ms;
        const turnRuntime = createPiAgentRuntimeInternal(piCfg, {
          turnIdOwnedByCaller: true,
          fixedDeadlineAt: deadlineAt ?? undefined,
          minClockNow: () => lastClockNow,
          sharedEffectiveDeadlineCell,
          ...(handedDeadlineMs !== null && Number.isFinite(handedDeadlineMs)
            ? { hostTurnDeadlineMs: handedDeadlineMs, effectiveTurnDeadlineMs: handedDeadlineMs }
            : {}),
        });

        const sleepOverride = getTestSleep(runtime) ?? config.sleep;
        if (sleepOverride !== undefined) {
          setTestSleep(turnRuntime, sleepOverride);
        }

        // Propagate any test faults injected on the outer scripted runtime object.
        for (const f of getFaults(runtime)) {
          attachFault(turnRuntime, f);
        }

        activeTurnRuntimes.add(turnRuntime);
        let innerRes: TurnResult | null = null;
        try {
          const preRunTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
          if (preRunTerminal !== null) {
            innerRes = preRunTerminal;
          } else {
            // R12-03 (A2 #3): Inner runtime shares the EXACT outer absolute monotonic `deadlineAt`
            // via `fixedDeadlineAt`; do not ceil remaining duration or re-anchor deadlineAt.
            innerRes = await turnRuntime.runTurn({
              ...req,
              signal: turnAbort.signal,
            });
          }
        } catch {
          const runErrTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
          if (runErrTerminal !== null) {
            innerRes = runErrTerminal;
          } else {
            innerRes = makeFailedResult({
              failure: "llm_unavailable",
              detail: "adapter_internal_error",
              invalid_args_preview: null,
              usage: zeroUsage,
            });
          }
        } finally {
          activeTurnRuntimes.delete(turnRuntime);
          try {
            await turnRuntime.dispose();
          } catch {
            // Containment: inner runtime dispose error must never escape runTurn.
          }
          try {
            await turnProviderHandle.dispose();
          } catch {
            // Containment: provider dispose error must never escape runTurn.
          }
        }

        // R5-01 / R7-06 / R9-05 (A1 #4): Settle recorded aborts first, then re-verify
        // monotonic deadline with fail-closed clock arbitration AFTER all teardown cleanup.
        // A throwing, non-finite, or backward clock reading NEVER delivers a decision — it
        // returns failed(llm_unavailable, adapter_internal_error) while preserving inner usage.
        const finalUsage = innerRes?.usage ?? zeroUsage;
        if (abortReason !== null) {
          return makeAbortedResult({ abort_reason: abortReason, usage: finalUsage });
        }
        if (disposed) {
          abortTurn("shutdown");
          return makeAbortedResult({ abort_reason: abortReason ?? "shutdown", usage: finalUsage });
        }
        if (req.signal.aborted) {
          abortTurn(parseAbortReason(req.signal.reason));
          return makeAbortedResult({ abort_reason: abortReason ?? "shutdown", usage: finalUsage });
        }
        if (innerRes?.kind === "aborted") {
          return innerRes;
        }
        const finalTerminal = resultFromGate(checkScriptTurnGate(), finalUsage);
        if (finalTerminal !== null) {
          return finalTerminal;
        }
        const postClockTerminal = resultFromGate(checkScriptTurnGate(), finalUsage);
        if (postClockTerminal !== null) {
          return postClockTerminal;
        }
        const resolved =
          innerRes ??
          makeFailedResult({
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
            usage: finalUsage,
          });
        const finalized = await finalizeInnerForOuterDelivery(resolved, finalUsage);
        // R37-01 (A1 #1 + A2 #1): the inner helper checks abort before it returns, but this outer
        // `await` adds one more microtask hop. A kill / dispose queued during the inner final commit
        // read settles before this continuation resumes and must outrank the finalized Decision /
        // preview, preserving the exact settled usage.
        if (abortReason !== null) {
          return makeAbortedResult({ abort_reason: abortReason, usage: finalUsage });
        }
        if (disposed) {
          abortTurn("shutdown");
          return makeAbortedResult({ abort_reason: abortReason ?? "shutdown", usage: finalUsage });
        }
        if (req.signal.aborted) {
          abortTurn(parseAbortReason(req.signal.reason));
          return makeAbortedResult({ abort_reason: abortReason ?? "shutdown", usage: finalUsage });
        }
        // R40-02 (A2 #1/#2): a kill / dispose / caller signal settled inside ANY final snapshot read
        // or clock sample outranks every adapter_internal_error / turn_timeout early exit below,
        // preserving the exact settled usage.
        const settledOuterAbort = (): TurnResult | null => {
          if (abortReason !== null) {
            return makeAbortedResult({ abort_reason: abortReason, usage: finalUsage });
          }
          if (disposed) {
            abortTurn("shutdown");
            return makeAbortedResult({ abort_reason: abortReason ?? "shutdown", usage: finalUsage });
          }
          if (req.signal.aborted) {
            abortTurn(parseAbortReason(req.signal.reason));
            return makeAbortedResult({ abort_reason: abortReason ?? "shutdown", usage: finalUsage });
          }
          return null;
        };
        // R43-02: a synchronous secret read can block past deadlineAt before the turn timer runs.
        // R45-01 keeps ONE absolute host deadline from turn entry. R46-01 ALSO charges host time
        // since the last injected sample (`lastSample + hostElapsed >= deadlineAt`) so a sample
        // that leaves 50ms and a 100ms sync read abort even when the absolute host budget remains.
        // Both checks run on the Decision return and on every secret-read failure exit.
        const hostDeadlineAfterRead = (): TurnResult | null => {
          if (hostTurnDeadlineCrossed() || injectedPostSampleCrossed()) {
            abortTurn("turn_timeout");
            return makeAbortedResult({ abort_reason: abortReason ?? "turn_timeout", usage: finalUsage });
          }
          return null;
        };
        const failClosedOuter = (): TurnResult => {
          const settled = settledOuterAbort();
          if (settled !== null) return settled;
          const deadline = hostDeadlineAfterRead();
          if (deadline !== null) return deadline;
          return makeFailedResult({
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
            usage: finalUsage,
          });
        };
        // R38-01: zero-yield synchronous final secret commit at the outer public boundary after the
        // last await — a microtask rotation between the inner return and this resume must not leak.
        // R40-02 / R45-01: a clock.now() that blocks past the absolute host deadline while returning
        // an in-budget sample is still turn_timeout. The anchor is turn entry, not this frame.
        // R42-01: bind the outer delivery to the sync version observed BEFORE the final awaits.
        // A later snapshotSync()/version mismatch is adjudicated in the synchronous return frame.
        const settledBeforeVersion = settledOuterAbort();
        if (settledBeforeVersion !== null) return settledBeforeVersion;
        // R43-02: re-check kill/dispose/deadline AFTER this synchronous getVersion(). A read that
        // both aborts and throws must honor the abort, not adapter_internal_error.
        // R45-01: this read is charged against the absolute host deadline, not a fresh anchor.
        const outerVersion = readSecretVersionSync(config.secrets);
        const settledAfterVersion = settledOuterAbort();
        if (settledAfterVersion !== null) return settledAfterVersion;
        const versionDeadline = hostDeadlineAfterRead();
        if (versionDeadline !== null) return versionDeadline;
        if (!outerVersion.ok) {
          return failClosedOuter();
        }
        const outerBoundVersion = outerVersion.hasVersion ? outerVersion.value : null;
        const postAwaitGate = resultFromGate(checkScriptTurnGate(), finalUsage);
        if (postAwaitGate !== null) {
          return postAwaitGate;
        }
        try {
          let outerLive: string[] | Promise<string[]>;
          try {
            outerLive = config.secrets.allValues();
          } catch {
            const settled = settledOuterAbort();
            if (settled !== null) return settled;
            return failClosedOuter();
          }
          let outerValues: unknown = outerLive;
          if (
            outerLive !== null &&
            typeof outerLive === "object" &&
            typeof (outerLive as { then?: unknown }).then === "function"
          ) {
            const exact = Promise.resolve(outerLive as Promise<string[]>);
            exact.catch(() => {});
            const raced = await raceAbort(exact, turnAbort.signal);
            outerValues = raced;
          }
          if (!Array.isArray(outerValues)) {
            const settled = settledOuterAbort();
            if (settled !== null) return settled;
            return failClosedOuter();
          }
          const outerKnown: string[] = [];
          for (const entry of outerValues) {
            if (typeof entry !== "string") {
              const settled = settledOuterAbort();
              if (settled !== null) return settled;
              return failClosedOuter();
            }
            if (entry.length > 0) outerKnown.push(entry);
          }
          // R39-02 (A1 #4 + A2 #2): re-adjudicate kill / dispose / caller signal / deadline AFTER the
          // outer allValues() read (sync return) or await (async settle). A kill or dispose triggered
          // INSIDE that read outranks the deadline / tainted-snapshot exits, preserving settled usage.
          const settledAfterOuter = settledOuterAbort();
          if (settledAfterOuter !== null) return settledAfterOuter;
          const outerReadDeadline = hostDeadlineAfterRead();
          if (outerReadDeadline !== null) return outerReadDeadline;
          const outerTainted =
            (finalized.kind === "decision" &&
              valueContainsSensitiveMaterial(finalized.decision, outerKnown)) ||
            (finalized.kind === "failed" &&
              finalized.invalid_args_preview !== null &&
              valueContainsSensitiveMaterial(finalized.invalid_args_preview, outerKnown));
          if (outerTainted) {
            const settled = settledOuterAbort();
            if (settled !== null) return settled;
            return failClosedOuter();
          }
          // R33-06: post-read delivery-clock re-check — an injected deadline crossing armed inside the
          // outer read (timer not yet fired) is observed here. R40-02 (A1 #2 + A2 #1/#2): this is the
          // LAST injectable clock.now() of the turn; the FINAL secret verification below runs strictly
          // AFTER it, and only synchronous abort / host-monotonic / taint adjudication separates that
          // verification from the actual return. A rotation inside this gate sample is re-read below
          // (tainted -> fail closed); a gate sample that blocked past deadlineAt while returning an
          // in-budget value is charged by the trusted anchor captured BEFORE the gate.
          // R45-01: this clock sample does not reset the absolute host deadline captured at turn entry.
          const postOuterGate = resultFromGate(checkScriptTurnGate(), finalUsage);
          if (postOuterGate !== null) {
            return postOuterGate;
          }
          const settledAfterGate = settledOuterAbort();
          if (settledAfterGate !== null) return settledAfterGate;
          const postGateDeadline = hostDeadlineAfterRead();
          if (postGateDeadline !== null) return postGateDeadline;
          let finalLive: string[] | Promise<string[]>;
          try {
            finalLive = config.secrets.allValues();
          } catch {
            const settled = settledOuterAbort();
            if (settled !== null) return settled;
            return failClosedOuter();
          }
          let finalValues: unknown = finalLive;
          let finalWasDeferred = false;
          if (
            finalLive !== null &&
            typeof finalLive === "object" &&
            typeof (finalLive as { then?: unknown }).then === "function"
          ) {
            finalWasDeferred = true;
            const exact = Promise.resolve(finalLive as Promise<string[]>);
            exact.catch(() => {});
            finalValues = await raceAbort(exact, turnAbort.signal);
          }
          const settledAfterFinal = settledOuterAbort();
          if (settledAfterFinal !== null) return settledAfterFinal;
          if (!Array.isArray(finalValues)) {
            return failClosedOuter();
          }
          const finalKnown: string[] = [];
          for (const entry of finalValues) {
            if (typeof entry !== "string") {
              const settled = settledOuterAbort();
              if (settled !== null) return settled;
              return failClosedOuter();
            }
            if (entry.length > 0) finalKnown.push(entry);
          }
          let deliveryKnown: readonly string[] = finalKnown;
          const finalReadDeadline = hostDeadlineAfterRead();
          if (finalReadDeadline !== null) return finalReadDeadline;
          const finalTainted =
            (finalized.kind === "decision" &&
              valueContainsSensitiveMaterial(finalized.decision, finalKnown)) ||
            (finalized.kind === "failed" &&
              finalized.invalid_args_preview !== null &&
              valueContainsSensitiveMaterial(finalized.invalid_args_preview, finalKnown));
          if (finalTainted) {
            const settled = settledOuterAbort();
            if (settled !== null) return settled;
            return failClosedOuter();
          }
          // R41-01 (A2 #1): an async final snapshot was awaited above; re-confirm it at the exact delivery
          // point so a rotation published during the Promise's resolution (or a read error) cannot ship the
          // stale sanitized Decision / preview. A sync-capable source is re-read synchronously; an async-only
          // source resolves the re-read Promise cleanly and is bound to that snapshot. A changed digest, a
          // taint, a rejection, or a non-string fails closed. A sync final snapshot needs no extra read (it
          // was already consumed in this same frame), so the stable-sync read count is unchanged.
          if (finalWasDeferred) {
            let reLive: string[] | Promise<string[]>;
            try {
              reLive = config.secrets.allValues();
            } catch {
              const settled = settledOuterAbort();
              if (settled !== null) return settled;
              return failClosedOuter();
            }
            let reValues: unknown = reLive;
            if (
              reLive !== null &&
              typeof reLive === "object" &&
              typeof (reLive as { then?: unknown }).then === "function"
            ) {
              const exactRe = Promise.resolve(reLive as Promise<string[]>);
              exactRe.catch(() => {});
              reValues = await raceAbort(exactRe, turnAbort.signal);
            }
            const settledAfterRe = settledOuterAbort();
            if (settledAfterRe !== null) return settledAfterRe;
            if (!Array.isArray(reValues)) {
              return failClosedOuter();
            }
            const reKnown: string[] = [];
            for (const entry of reValues) {
              if (typeof entry !== "string") {
                const settled = settledOuterAbort();
                if (settled !== null) return settled;
                return failClosedOuter();
              }
              if (entry.length > 0) reKnown.push(entry);
            }
            const reReadDeadline = hostDeadlineAfterRead();
            if (reReadDeadline !== null) return reReadDeadline;
            if ([...reKnown].sort().join("\u0000") !== [...finalKnown].sort().join("\u0000")) {
              const settled = settledOuterAbort();
              if (settled !== null) return settled;
              return failClosedOuter();
            }
            const reTainted =
              (finalized.kind === "decision" &&
                valueContainsSensitiveMaterial(finalized.decision, reKnown)) ||
              (finalized.kind === "failed" &&
                finalized.invalid_args_preview !== null &&
                valueContainsSensitiveMaterial(finalized.invalid_args_preview, reKnown));
            if (reTainted) {
              const settled = settledOuterAbort();
              if (settled !== null) return settled;
              return failClosedOuter();
            }
            const settledAtRe = settledOuterAbort();
            if (settledAtRe !== null) return settledAtRe;
            deliveryKnown = reKnown;
          }
          const settledAtDelivery = settledOuterAbort();
          if (settledAtDelivery !== null) return settledAtDelivery;
          // R42-01 (A1 #1 + A2 #1): the awaited allValues() arrays above are not a synchronous proof.
          // Read snapshotSync()/version in THIS frame. A novel sync snapshot that still sits in the
          // Decision or failure preview fails closed (zero rotated bytes). No extra allValues() read.
          // R43-02 / R45-01: this is the last secret read. The absolute host deadline from turn entry
          // still applies; this read does not start a new window.
          // Abort/dispose and the cumulative deadline run on every return below, including refuse,
          // read failure, and secret-content match, before a Decision or adapter_internal_error.
          const coherence = assessFinalDeliverySecretCoherence(
            config.secrets,
            outerBoundVersion,
            deliveryKnown,
          );
          if (coherence.kind === "refuse") {
            const settled = settledOuterAbort();
            if (settled !== null) return settled;
            return failClosedOuter();
          }
          if (coherence.kind === "resanitize") {
            const snapTainted =
              (finalized.kind === "decision" &&
                valueContainsSensitiveMaterial(finalized.decision, coherence.values)) ||
              (finalized.kind === "failed" &&
                finalized.invalid_args_preview !== null &&
                valueContainsSensitiveMaterial(finalized.invalid_args_preview, coherence.values));
            if (snapTainted) {
              const settled = settledOuterAbort();
              if (settled !== null) return settled;
              return failClosedOuter();
            }
          }
        } catch {
          const settled = settledOuterAbort();
          if (settled !== null) return settled;
          return failClosedOuter();
        }
        // R43-02: unified abort/dispose + host-monotonic deadline gate AFTER the last secret read
        // and its content scan. A getVersion()/snapshotSync() that kills, disposes, or blocks past
        // the turn deadline must not return the captured Decision. Settled usage is preserved.
        const settledBeforeFinalized = settledOuterAbort();
        if (settledBeforeFinalized !== null) return settledBeforeFinalized;
        const finalDeadline = hostDeadlineAfterRead();
        if (finalDeadline !== null) return finalDeadline;
        return finalized;
      } catch {
        const catchTerminal = resultFromGate(checkScriptTurnGate(), zeroUsage);
        if (catchTerminal !== null) {
          return catchTerminal;
        }
        return makeFailedResult({
          failure: "llm_unavailable",
          detail: "adapter_internal_error",
          invalid_args_preview: null,
          usage: zeroUsage,
        });
      } finally {
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
        }
        if (callerAbortSubscription !== null) {
          callerAbortSubscription[Symbol.dispose]();
          callerAbortSubscription = null;
        }
        if (aborterRegistered) {
          activeTurnAborters.delete(inFlightEntry);
        }
        releaseActiveTurnId(req.turn_id);
      }
    },
  };

  registerFaultTarget(runtime);

  return {
    runtime,
    async start(): Promise<void> {
      await promptStore.load();
      // R4-09 / R14-03 / R15-03 (A1 #4): Public callers select one explicit script source
      // (`script` OR `script_path`); host startup uses the non-public single-FD handoff token so
      // `script_path` is never reopened on disk.
      const startupHandoffScript = getVerifiedStartupScriptHandoff(config);
      if (startupHandoffScript !== null) {
        const checked = validateScript(startupHandoffScript);
        if (!checked.ok) {
          const paths = checked.errors.map((e) => e.path).join(" ");
          throw new ScriptStartupError(`invalid script ${paths}`);
        }
        overrideScript = checked.value as ScriptDocument;
      } else if (config.script !== undefined) {
        const checked = validateScript(config.script);
        if (!checked.ok) {
          const paths = checked.errors.map((e) => e.path).join(" ");
          throw new ScriptStartupError(`invalid script ${paths}`);
        }
        overrideScript = checked.value as ScriptDocument;
      } else if (config.script_path !== undefined) {
        overrideScript = readAndValidateScriptFile(config.script_path);
      }
      if (config.trusted_lock !== undefined) {
        const rawEntries = (await config.trusted_lock.listTrustedScenarios()) as Array<
          Record<PropertyKey, unknown>
        >;
        let deploymentTrustedTable: VerifiedTrustedScenarioRow[] | null = null;
        const getDeploymentTrustedTable = (): VerifiedTrustedScenarioRow[] => {
          if (deploymentTrustedTable === null) {
            deploymentTrustedTable = loadPinnedTrustedScenarios(DEPLOYMENT_REPO_ROOT);
          }
          return deploymentTrustedTable;
        };
        for (const item of rawEntries) {
          // Support both flat TrustedLockReader scenario rows and fixture-level lock entries.
          if (typeof item["scenario"] === "string" && typeof item["manifestPath"] === "string") {
            const fixture = String(item["fixture"] ?? "");
            const scenario = item["scenario"];
            const manifestPath = item["manifestPath"];
            const expectedSha256 = String(item["expectedSha256"] ?? "");
            const scriptPathVal =
              typeof item["scriptPath"] === "string" ? item["scriptPath"] : null;

            // R17-03 (Auditor 1 #3): Cross-check private WeakMap binding against ALL public row
            // fields so mutated preloaded rows fail closed, and route any non-bound/cloned/custom
            // rows strictly through the deployment repository trust table.
            const binding = TRUSTED_ROW_BINDINGS.get(item);
            if (binding !== undefined) {
              if (
                fixture !== binding.fixture ||
                scenario !== binding.scenario ||
                manifestPath !== binding.manifestPath ||
                expectedSha256 !== binding.expectedSha256 ||
                scriptPathVal !== binding.scriptPath
              ) {
                throw new ScriptStartupError("script manifest mismatch");
              }
              let deployRepoReal: string | null = null;
              try {
                deployRepoReal = realpathSync(DEPLOYMENT_REPO_ROOT);
              } catch {
                deployRepoReal = null;
              }
              if (binding.repoRootReal !== deployRepoReal && !isTestProfile()) {
                throw new ScriptStartupError("script manifest mismatch");
              }
              if (binding.scriptDoc !== null) {
                scenarioScripts.set(
                  `${binding.fixture}::${binding.scenario}`,
                  structuredClone(binding.scriptDoc),
                );
              }
              continue;
            }
            const verifiedDoc = resolveVerifiedCustomLockScenario(
              getDeploymentTrustedTable(),
              fixture,
              scenario,
              manifestPath,
              expectedSha256,
            );
            if (verifiedDoc !== null) {
              scenarioScripts.set(`${fixture}::${scenario}`, verifiedDoc);
            }
          } else if (Array.isArray(item["scenarios"])) {
            const fixture = String(item["fixture"] ?? item["name"] ?? "");
            const manifestPath = String(item["manifest_path"] ?? item["manifestPath"] ?? "");
            const expectedSha256 = String(item["manifest_sha256"] ?? item["expectedSha256"] ?? "");
            for (const scObj of item["scenarios"] as Array<Record<string, unknown>>) {
              const scenarioId = typeof scObj["id"] === "string" ? scObj["id"] : "";
              if (!scenarioId) continue;
              const verifiedDoc = resolveVerifiedCustomLockScenario(
                getDeploymentTrustedTable(),
                fixture,
                scenarioId,
                manifestPath,
                expectedSha256,
              );
              if (verifiedDoc !== null) {
                scenarioScripts.set(`${fixture}::${scenarioId}`, verifiedDoc);
              }
            }
          }
        }
      }
      started = true;
    },
    async dispose(): Promise<void> {
      disposed = true;
      const aborters = [...activeTurnAborters];
      activeTurnAborters.clear();
      for (const entry of aborters) {
        // R52-03: a caller abort that already fired wins over shutdown when dispose
        // runs from an earlier abort listener.
        if (entry.signal.aborted) {
          entry.abortTurn(parseAbortReason(entry.signal.reason));
        }
        entry.abortTurn("shutdown");
      }
      const pending = [...activeTurnRuntimes];
      activeTurnRuntimes.clear();
      await Promise.all(pending.map((r) => r.dispose().catch(() => {})));
    },
  };
}

export function createScriptedAgentRuntime(config: ScriptedRuntimeConfig): ManagedAgentRuntime {
  return createScriptedAgentRuntimeInternal(config, createScriptedProvider);
}

interface ValidatedLockScenario {
  id: string;
  base_commit: string;
  base_tree: string;
  trusted_trees: string[];
  expected: Record<string, { ids_sha256: string; all_ok: boolean }>;
}

interface ValidatedLockEntry {
  name: string;
  manifest_sha256: string;
  scenarios: ValidatedLockScenario[];
}

interface ValidatedLockDoc {
  entries: ValidatedLockEntry[];
}

interface ValidatedManifestScenario {
  id: string;
  base_commit: string;
  script: string;
  mock: string;
}

interface ValidatedManifestDoc {
  name: string;
  allowed_scope: string[];
  acceptance: {
    command_id: string;
    argv: string[];
    report: "tap";
  };
  scenarios: ValidatedManifestScenario[];
}

/**
 * File-backed `TrustedLockReader` for host startup validation (`R9-06` / `R10-03` / `R15-03` / `R16-02`).
 * Anchors strictly to `DEPLOYMENT_REPO_ROOT` by default (explicit `repoRoot` override permitted
 * only for controlled test fixtures under test profile) and executes kernel-pinned traversal inside
 * an isolated child helper so host `process.cwd()` is never mutated.
 */
export function createFileTrustedLockReader(
  fixturesRoot: string,
  repoRoot?: string,
): TrustedLockReader {
  const resolvedFixturesRoot = resolve(fixturesRoot);
  const resolvedRepoRoot = repoRoot !== undefined ? resolve(repoRoot) : DEPLOYMENT_REPO_ROOT;

  const listTrustedScenarios = async (): Promise<VerifiedTrustedScenarioRow[]> => {
    if (resolvedRepoRoot !== DEPLOYMENT_REPO_ROOT && !isTestProfile()) {
      throw new ScriptStartupError("script manifest mismatch");
    }
    return loadPinnedTrustedScenarios(resolvedRepoRoot, resolvedFixturesRoot);
  };

  return {
    listTrustedScenarios,
    async resolveScenarioScript(fixture: string, scenario: string) {
      const rows = await listTrustedScenarios();
      const hit = rows.find((r) => r.fixture === fixture && r.scenario === scenario);
      if (!hit || hit.scriptPath === null) return null;
      return { scriptPath: hit.scriptPath, manifestSha256: hit.expectedSha256 };
    },
  };
}
