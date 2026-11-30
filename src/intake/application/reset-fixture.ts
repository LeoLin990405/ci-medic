// Private, verified fixture work-copy reset (INV-INT-4, C7-FIX-02a/b).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ulid } from "ulid";
import { parse as parseYaml } from "yaml";
import {
  assertNoSymlinkInPath,
  assertNoTargetFsGitEntry,
  assertNoUntrustedSymlinkInAncestors,
  readRegularFileNoFollow,
  resolveCanonicalTrustedGit,
  scanSourceTreeSafety,
} from "./git-safety.js";
import { validateTrustedLockDocument } from "./trusted-lock-schema.js";

export const FIXTURE_GIT_AUTHOR_NAME = "CI Medic Fixture";
export const FIXTURE_GIT_AUTHOR_EMAIL = "fixture@cimedic.local";
export const FIXTURE_GIT_DATE = "2026-01-01T00:00:00Z";

export const DEFAULT_GIT_TIMEOUT_MS = 15_000;
export const DEFAULT_RESET_BUDGET_MS = 60_000;

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export interface GitCommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ResetFixtureOptions {
  readonly repoRoot?: string;
  readonly dataDir?: string;
  readonly fixturesRoot?: string;
  /** Deprecated: caller PATH is ignored in favor of canonical system git (R9-02 / A2 #2). */
  readonly pathEnv?: string;
  /** Test-only explicit git binary override (honored strictly when NODE_ENV=test). */
  readonly gitBin?: string;
  readonly gitTimeoutMs?: number;
  readonly totalBudgetMs?: number;
  readonly beforeRename?: (tmpDir: string) => void;
  /** Optional injectable OS process start-time resolver for `(pid, proc_start)` staging cleanup (C7-FIX-02). */
  readonly getProcessStartTime?: (pid: number) => string | null;
  /** Test seam to assert 0 git invocations on unsafe input (C7-FIX-02b). */
  readonly runGit?: (
    args: string[],
    opts: { cwd: string; env: Record<string, string>; timeoutMs?: number },
  ) => GitCommandResult;
}

export interface ResetFixtureResult {
  readonly path: string;
  readonly base_commit: string;
  readonly base_tree: string;
}

const TMP_DIR_PROC_START_RE = /^\.tmp-[A-Za-z0-9_-]+-(\d+)-ps_([0-9a-f]+)$/;
const TMP_DIR_LEGACY_RE = /^\.tmp-[A-Za-z0-9_-]+-(\d+)-(\d+)$/;

const DARWIN_PROC_START_PY = [
  "import ctypes, struct, sys",
  "libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)",
  "P_WEXIT = 0x00002000",
  "pid = int(sys.argv[1])",
  "mib = (ctypes.c_int * 4)(1, 14, 1, pid)",
  "kb = ctypes.create_string_buffer(648)",
  "ks = ctypes.c_size_t(648)",
  "rc = libc.sysctl(mib, 4, kb, ctypes.byref(ks), None, 0)",
  "if rc != 0 or ks.value < 44:",
  "    sys.exit(1)",
  "p_flag = struct.unpack_from('<i', kb.raw, 32)[0]",
  "p_stat = kb.raw[36]",
  "if p_stat == 5 or (p_flag & P_WEXIT) != 0:",
  "    sys.exit(1)",
  "tv_sec, tv_usec = struct.unpack_from('<qi', kb.raw, 0)",
  "print(f'{tv_sec}.{tv_usec}')",
].join("\n");

let cachedSelfProcStart: { readonly pid: number; readonly start: string | null } | null = null;

export function queryOsProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const selfPid = (process as unknown as { pid: number }).pid;
  if (pid === selfPid && cachedSelfProcStart !== null && cachedSelfProcStart.pid === selfPid) {
    return cachedSelfProcStart.start;
  }
  const osName = platform();
  let result: string | null = null;
  if (osName === "linux") {
    try {
      const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = raw.lastIndexOf(")");
      if (closeParen >= 0) {
        const fields = raw.slice(closeParen + 1).trim().split(/\s+/);
        const state = fields[0];
        const startTime = fields[19];
        if (state && state !== "Z" && startTime) {
          result = startTime;
        }
      }
    } catch {
      result = null;
    }
  } else if (osName === "darwin") {
    const pyBin = existsSync("/usr/bin/python3") ? "/usr/bin/python3" : null;
    if (pyBin) {
      const r = spawnSync(pyBin, ["-I", "-S", "-c", DARWIN_PROC_START_PY, String(pid)], {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        encoding: "utf8",
        timeout: 2_000,
      });
      if (r.status === 0 && typeof r.stdout === "string") {
        const tok = r.stdout.trim();
        if (tok.length > 0) result = tok;
      }
    }
  }
  if (pid === selfPid) {
    cachedSelfProcStart = { pid: selfPid, start: result };
  }
  return result;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    (process as unknown as { kill(pid: number, signal?: number): boolean }).kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    return code === "EPERM";
  }
}

function cleanupStaleTmpDirs(
  scenarioWorkRoot: string,
  getProcStart: (pid: number) => string | null,
): void {
  let names: string[];
  try {
    names = readdirSync(scenarioWorkRoot);
  } catch {
    return;
  }
  for (const name of names) {
    const mProc = TMP_DIR_PROC_START_RE.exec(name);
    if (mProc) {
      const pid = Number(mProc[1]);
      const recordedHex = mProc[2]!;
      const recordedStart = Buffer.from(recordedHex, "hex").toString("utf8");
      if (!isPidAlive(pid)) {
        rmSync(join(scenarioWorkRoot, name), { recursive: true, force: true });
        continue;
      }
      const liveStart = getProcStart(pid);
      if (liveStart !== null && liveStart !== recordedStart) {
        // PID was reused by a different process (different OS proc_start) -> stale staging dir!
        rmSync(join(scenarioWorkRoot, name), { recursive: true, force: true });
      }
      continue;
    }
    const mLegacy = TMP_DIR_LEGACY_RE.exec(name);
    if (!mLegacy) continue;
    const pid = Number(mLegacy[1]);
    if (!isPidAlive(pid)) {
      rmSync(join(scenarioWorkRoot, name), { recursive: true, force: true });
    }
  }
}

const MAX_FIXTURE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_METADATA_FILE_BYTES = 1024 * 1024;
const SAFE_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function copyRegularTree(srcDir: string, destDir: string, deadlineMs?: number): void {
  let rootSt: ReturnType<typeof lstatSync>;
  try {
    rootSt = lstatSync(srcDir);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return;
    throw err;
  }
  if (rootSt.isSymbolicLink()) {
    throw new Error(`symlink not allowed: ${srcDir}`);
  }
  if (!rootSt.isDirectory()) {
    throw new Error(`special file not allowed: ${srcDir}`);
  }
  const walk = (src: string, dest: string): void => {
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
      throw new Error("resetFixture copy timed out: exceeded reset budget");
    }
    mkdirSync(dest, { recursive: true });
    for (const name of readdirSync(src)) {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        throw new Error("resetFixture copy timed out: exceeded reset budget");
      }
      const sPath = join(src, name);
      const dPath = join(dest, name);
      const st = lstatSync(sPath);
      if (st.isSymbolicLink()) {
        throw new Error(`symlink not allowed: ${sPath}`);
      }
      if (st.isDirectory()) {
        walk(sPath, dPath);
      } else if (st.isFile()) {
        const readRes = readRegularFileNoFollow(sPath, MAX_FIXTURE_FILE_BYTES);
        if (!readRes.ok) {
          throw new Error(
            readRes.code === "symlink" ? `symlink not allowed: ${sPath}` : `special file not allowed: ${sPath}`,
          );
        }
        writeFileSync(dPath, readRes.bytes, { mode: readRes.mode & 0o777 });
      } else {
        throw new Error(`special file not allowed: ${sPath}`);
      }
    }
  };
  walk(srcDir, destDir);
}

const NODE_EXEC_PATH = (process as unknown as { execPath: string }).execPath;

const DETACHED_GIT_BATCH_WRAPPER_JS = [
  'const { spawn } = require("node:child_process");',
  "const cfg = JSON.parse(process.argv[1]);",
  "const deadline = Date.now() + cfg.totalRemainingMs;",
  "const outputs = [];",
  "function runStep(idx) {",
  "  if (idx >= cfg.steps.length) {",
  "    process.stdout.write(JSON.stringify({ ok: true, outputs }));",
  "    process.exit(0);",
  "  }",
  "  const rem = deadline - Date.now();",
  "  if (rem <= 0) {",
  '    process.stdout.write(JSON.stringify({ ok: false, failedStep: idx, signal: "SIGKILL", stderr: "reset budget exceeded", timedOut: true }));',
  "    process.exit(0);",
  "  }",
  "  const stepTimeout = Math.max(1, Math.min(cfg.perCallTimeoutMs, rem));",
  "  const args = cfg.steps[idx];",
  '  const child = spawn(cfg.bin, args, { cwd: cfg.cwd, env: cfg.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });',
  '  let out = ""; let err = ""; let timedOut = false; let done = false; let hardTimer = null;',
  "  const killGroup = () => {",
  "    if (!child.pid) return;",
  '    try { process.kill(-child.pid, "SIGKILL"); } catch {}',
  '    try { process.kill(child.pid, "SIGKILL"); } catch {}',
  "  };",
  "  const fail = (payload) => {",
  "    if (done) return;",
  "    done = true;",
  "    clearTimeout(timer);",
  "    if (hardTimer) clearTimeout(hardTimer);",
  "    process.stdout.write(JSON.stringify(payload));",
  "    process.exit(0);",
  "  };",
  '  child.stdout.on("data", (d) => { out += d.toString("utf8"); });',
  '  child.stderr.on("data", (d) => { err += d.toString("utf8"); });',
  "  const timer = setTimeout(() => {",
  "    timedOut = true;",
  "    killGroup();",
  "    hardTimer = setTimeout(() => {",
  "      killGroup();",
  '      fail({ ok: false, failedStep: idx, status: null, signal: "SIGKILL", stdout: out, stderr: err, timedOut: true });',
  "    }, 150);",
  "  }, stepTimeout);",
  '  child.on("error", (e) => {',
  "    fail({ ok: false, failedStep: idx, status: null, signal: null, stdout: out, stderr: err, errorCode: e.code || e.message, timedOut });",
  "  });",
  '  child.on("close", (code, signal) => {',
  "    if (done) return;",
  "    done = true;",
  "    clearTimeout(timer);",
  "    if (hardTimer) clearTimeout(hardTimer);",
  "    if (timedOut) killGroup();",
  "    if (timedOut || signal || code !== 0) {",
  "      process.stdout.write(JSON.stringify({ ok: false, failedStep: idx, status: timedOut ? null : code, signal: timedOut ? (signal || 'SIGKILL') : (signal || null), stdout: out, stderr: err, timedOut }));",
  "      process.exit(0);",
  "    }",
  "    outputs.push(out);",
  "    runStep(idx + 1);",
  "  });",
  "}",
  "runStep(0);",
].join("\n");

function runTrustedGitBatchInDetachedGroup(
  gitBin: string,
  steps: readonly string[][],
  opts: { cwd: string; env: Record<string, string>; perCallTimeoutMs: number; totalRemainingMs: number },
): string[] {
  const payload = JSON.stringify({
    bin: gitBin,
    steps,
    cwd: opts.cwd,
    env: opts.env,
    perCallTimeoutMs: opts.perCallTimeoutMs,
    totalRemainingMs: opts.totalRemainingMs,
  });
  const res = spawnSync(NODE_EXEC_PATH, ["-e", DETACHED_GIT_BATCH_WRAPPER_JS, payload], {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin", LANG: "C" },
    encoding: "utf8",
    timeout: opts.totalRemainingMs + 500,
    killSignal: "SIGKILL",
  } as Parameters<typeof spawnSync>[2]) as {
    status: number | null;
    stdout: string | null;
    stderr: string | null;
    error?: Error;
    signal?: string | null;
  };
  if (res.error) {
    const code = (res.error as { code?: string }).code ?? res.error.message;
    const prefix = res.stderr ? `${res.stderr}\n` : "";
    throw new Error(`git failed: ${prefix}git wrapper spawn error (${code})`);
  }
  if (res.stdout && res.stdout.trim().length > 0) {
    let parsed: {
      ok?: boolean;
      outputs?: string[];
      failedStep?: number;
      status?: number | null;
      signal?: string | null;
      stderr?: string;
      errorCode?: string;
      timedOut?: boolean;
    };
    try {
      parsed = JSON.parse(res.stdout) as typeof parsed;
    } catch {
      parsed = {};
    }
    if (parsed.ok === true && Array.isArray(parsed.outputs)) {
      return parsed.outputs;
    }
    const stepCmd = steps[parsed.failedStep ?? 0]?.[4] ?? "git";
    if (parsed.errorCode) {
      const prefix = parsed.stderr ? `${parsed.stderr}\n` : "";
      throw new Error(`git ${stepCmd} failed: ${prefix}git spawn error (${parsed.errorCode})`);
    }
    if (parsed.timedOut || parsed.signal) {
      const prefix = parsed.stderr ? `${parsed.stderr}\n` : "";
      throw new Error(
        `git ${stepCmd} failed: ${prefix}git timed out / terminated by signal ${parsed.signal ?? "SIGKILL"} (timeout ${opts.perCallTimeoutMs}ms)`,
      );
    }
    throw new Error(`git ${stepCmd} failed: ${(parsed.stderr ?? "").trim()}`);
  }
  const prefix = res.stderr ? `${res.stderr}\n` : "";
  throw new Error(
    `git failed: ${prefix}git wrapper failed (status=${String(res.status)}, signal=${String(res.signal ?? null)})`,
  );
}

function readRuntimeProcess(): {
  readonly cwd: () => string;
  readonly pid: number;
  readonly env: Record<string, string | undefined>;
} {
  const proc = process as unknown as {
    cwd(): string;
    pid: number;
    [k: string]: unknown;
  };
  const envObj = proc["env"];
  return {
    cwd: () => proc.cwd(),
    pid: proc.pid,
    env: envObj && typeof envObj === "object" ? (envObj as Record<string, string | undefined>) : {},
  };
}

function readDataDirFromConfigFile(configPath: string | undefined, cwd: string): string | undefined {
  if (!configPath || configPath.trim().length === 0) return undefined;
  const resolvedCfg = resolve(cwd, configPath);
  const readRes = readRegularFileNoFollow(resolvedCfg, MAX_METADATA_FILE_BYTES);
  if (!readRes.ok) return undefined;
  try {
    const parsed = parseYaml(readRes.bytes.toString("utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const dd = (parsed as Record<string, unknown>)["data_dir"];
      if (typeof dd === "string" && dd.trim().length > 0) {
        return resolve(dirname(resolvedCfg), dd.trim());
      }
    }
  } catch {
    // Ignore unreadable config file; caller falls back to default data dir.
  }
  return undefined;
}

export function buildFixtureGitEnv(homeDir: string, pathEnv: string): Record<string, string> {
  return {
    PATH: pathEnv,
    HOME: homeDir,
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: FIXTURE_GIT_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: FIXTURE_GIT_AUTHOR_EMAIL,
    GIT_AUTHOR_DATE: FIXTURE_GIT_DATE,
    GIT_COMMITTER_NAME: FIXTURE_GIT_AUTHOR_NAME,
    GIT_COMMITTER_EMAIL: FIXTURE_GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_DATE: FIXTURE_GIT_DATE,
  };
}

export function resetFixture(
  name: string,
  scenario: string,
  options: Partial<ResetFixtureOptions> = {},
): ResetFixtureResult {
  // Start total reset budget timer at VERY ENTRY before scanning, copying, or invoking git (R6-03 / A1-Imp1).
  const perCallTimeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const totalBudgetMs = options.totalBudgetMs ?? DEFAULT_RESET_BUDGET_MS;
  const resetDeadline = Date.now() + totalBudgetMs;
  const assertWithinBudget = (stage: string): number => {
    const remainingMs = resetDeadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`resetFixture ${stage} timed out: exceeded ${totalBudgetMs}ms reset budget`);
    }
    return remainingMs;
  };

  if (!SAFE_SEGMENT_RE.test(name) || !SAFE_SEGMENT_RE.test(scenario)) {
    throw new Error(`invalid fixture or scenario name: ${name}/${scenario}`);
  }
  const rt = readRuntimeProcess();
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const envFixturesRoot = rt.env["CIMEDIC_FIXTURES_ROOT"];
  const fixturesRoot = resolve(
    options.fixturesRoot ??
      (options.repoRoot !== undefined
        ? join(repoRoot, "fixtures")
        : typeof envFixturesRoot === "string" && envFixturesRoot.trim().length > 0
          ? resolve(rt.cwd(), envFixturesRoot.trim())
          : join(repoRoot, "fixtures")),
  );
  const envDataDir = rt.env["CIMEDIC_DATA_DIR"];
  const resolvedDataDir = resolve(
    options.dataDir ??
      (typeof envDataDir === "string" && envDataDir.trim().length > 0
        ? resolve(rt.cwd(), envDataDir.trim())
        : readDataDirFromConfigFile(rt.env["CIMEDIC_CONFIG"], rt.cwd()) ?? join(rt.cwd(), "data")),
  );
  const fixtureDir = join(fixturesRoot, name);
  const manifestPath = join(fixtureDir, "cimedic.json");
  const baseTreeSrc = join(fixtureDir, "base-tree");
  const overlaySrc = join(fixtureDir, "scenarios", scenario, "overlay");
  const lockPath = join(fixturesRoot, "TRUSTED.lock");

  // 0. Check fixture metadata and source roots for symlinks / special files BEFORE reading or invoking git
  try {
    assertNoSymlinkInPath(fixtureDir, fixturesRoot);
    assertNoSymlinkInPath(manifestPath, fixturesRoot);
    assertNoSymlinkInPath(baseTreeSrc, fixturesRoot);
    assertNoSymlinkInPath(overlaySrc, fixturesRoot);
    assertNoSymlinkInPath(lockPath, fixturesRoot);
  } catch (err) {
    throw new Error(`symlink not allowed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const manifestRead = readRegularFileNoFollow(manifestPath, MAX_METADATA_FILE_BYTES, fixturesRoot);
  if (!manifestRead.ok) {
    if (manifestRead.code === "symlink") {
      throw new Error(`symlink not allowed: ${name}/cimedic.json`);
    }
    throw new Error(`invalid fixture manifest: ${name}/cimedic.json (${manifestRead.code})`);
  }
  const manifest = JSON.parse(manifestRead.bytes.toString("utf8")) as {
    scenarios?: Array<{ id?: string; base_commit?: string }>;
  };
  const scEntry = manifest.scenarios?.find((s) => s.id === scenario);
  if (!scEntry || typeof scEntry.base_commit !== "string") {
    throw new Error(`unknown scenario ${name}/${scenario}`);
  }

  // 0b. Require valid C1 trusted-lock.v1.schema.json TRUSTED.lock, matching manifest_sha256,
  //     and a valid 40-hex base_tree BEFORE creating fixtures-work or invoking git (A2-#5, C7-FIX-02).
  const lockRead = readRegularFileNoFollow(lockPath, MAX_METADATA_FILE_BYTES, fixturesRoot);
  if (!lockRead.ok) {
    if (lockRead.code === "symlink") {
      throw new Error("symlink not allowed: TRUSTED.lock");
    }
    if (lockRead.code === "enoent") {
      throw new Error(`missing TRUSTED.lock: ${lockPath}`);
    }
    throw new Error(`invalid TRUSTED.lock (${lockRead.code})`);
  }
  let parsedLock: unknown;
  try {
    parsedLock = JSON.parse(lockRead.bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error("invalid TRUSTED.lock JSON");
  }
  // R7-05 (A1 C6 / A2 #5): enforce strict C1 expected_trees validation by default (allowHeldEmptyExpected: false).
  const lockCheck = validateTrustedLockDocument(parsedLock);
  if (!lockCheck.ok) {
    throw new Error(`invalid TRUSTED.lock schema: ${lockCheck.errors.join("; ")}`);
  }
  const lock = parsedLock as {
    entries: Array<{
      name: string;
      manifest_sha256: string;
      scenarios: Array<{ id: string; base_commit: string; base_tree: string }>;
    }>;
  };
  const lockFixture = lock.entries.find((f) => f.name === name);
  if (!lockFixture) {
    throw new Error(`fixture not in TRUSTED.lock: ${name}`);
  }
  const manifestSha256 = createHash("sha256").update(manifestRead.bytes.toString("utf8")).digest("hex");
  if (lockFixture.manifest_sha256 !== manifestSha256) {
    throw new Error(`manifest_sha256 mismatch against TRUSTED.lock for ${name}`);
  }
  const lockScenario = lockFixture.scenarios.find((s) => s.id === scenario);
  if (!lockScenario || !/^[0-9a-f]{40}$/.test(lockScenario.base_tree)) {
    throw new Error(`missing trusted base_tree in TRUSTED.lock for ${name}/${scenario}`);
  }
  if (scEntry.base_commit !== lockScenario.base_commit) {
    throw new Error(
      `base commit mismatch against TRUSTED.lock for ${name}/${scenario}: manifest ${scEntry.base_commit} vs lock ${lockScenario.base_commit}`,
    );
  }
  const expectedBaseTree = lockScenario.base_tree;

  const workScenarioRoot = join(resolvedDataDir, "fixtures-work", name, scenario);
  // 1. Refuse ANY untrusted symlink in dataDir, its ancestor chain, or fixtures-work/<name>/<scenario>
  //    BEFORE mkdirSync, rmSync, or git invocation (R5-05 / A2 #2).
  assertNoUntrustedSymlinkInAncestors(workScenarioRoot);

  // 2. Scan source trees BEFORE invoking git (0 git calls on .git / git-alias / symlink / special file)
  scanSourceTreeSafety(baseTreeSrc, `${name}/base-tree`);
  assertWithinBudget("base-tree scan");
  let hasOverlay = false;
  try {
    const ovSt = lstatSync(overlaySrc);
    if (ovSt.isSymbolicLink()) {
      throw new Error(`symlink not allowed: ${name}/scenarios/${scenario}/overlay`);
    }
    if (!ovSt.isDirectory()) {
      throw new Error(`special file not allowed: ${name}/scenarios/${scenario}/overlay`);
    }
    hasOverlay = true;
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") {
      throw err;
    }
  }
  if (hasOverlay) {
    scanSourceTreeSafety(overlaySrc, `${name}/scenarios/${scenario}/overlay`);
    assertWithinBudget("overlay scan");
  }

  // 2b. Resolve canonical system `git` BEFORE creating work dir or copying fixture files (R9-02 / A2 #2 / A1 C1).
  const forbiddenGitRoots = [fixturesRoot, resolvedDataDir, repoRoot];
  const resolvedGit = options.runGit
    ? { gitBin: null as string | null, trustedGitDir: resolveCanonicalTrustedGit(forbiddenGitRoots).trustedGitDir }
    : resolveCanonicalTrustedGit(forbiddenGitRoots, options.gitBin);
  const safePathEnv = resolvedGit.trustedGitDir;
  const trustedGitBin = resolvedGit.gitBin;

  const getProcStart = options.getProcessStartTime ?? queryOsProcessStartTime;
  assertWithinBudget("pre-copy");
  mkdirSync(workScenarioRoot, { recursive: true, mode: 0o700 });
  cleanupStaleTmpDirs(workScenarioRoot, getProcStart);

  const runId = `run_${ulid()}`;
  const selfProcStart = getProcStart(rt.pid);
  const startToken =
    selfProcStart !== null && selfProcStart.length > 0
      ? `ps_${Buffer.from(selfProcStart, "utf8").toString("hex")}`
      : String(Date.now());
  const tmpDir = join(workScenarioRoot, `.tmp-${runId}-${rt.pid}-${startToken}`);
  const finalDir = join(workScenarioRoot, runId);
  const isolatedHome = mkdtempSync(join(tmpdir(), "cimedic-git-home-"));

  try {
    mkdirSync(tmpDir, { mode: 0o700 });
    chmodSync(tmpDir, 0o700);
    copyRegularTree(baseTreeSrc, tmpDir, resetDeadline);
    if (hasOverlay) {
      copyRegularTree(overlaySrc, tmpDir, resetDeadline);
    }

    // 3. Target-filesystem `.git` lookup BEFORE invoking git (catches APFS case-folding / NFD aliases)
    assertNoTargetFsGitEntry(tmpDir, `${name}/${scenario}`);
    assertWithinBudget("post-copy");

    const gitEnv = buildFixtureGitEnv(isolatedHome, safePathEnv);
    let headCommit: string;
    let headTree: string;
    if (options.runGit) {
      const injectedGit = options.runGit;
      const git = (args: string[]) => {
        const remainingMs = assertWithinBudget(`git ${args[0] ?? ""}`);
        const timeoutMs = Math.max(1, Math.min(perCallTimeoutMs, remainingMs));
        const r = injectedGit(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
          cwd: tmpDir,
          env: gitEnv,
          timeoutMs,
        });
        if (r.status !== 0) {
          throw new Error(`git ${args[0] ?? ""} failed: ${r.stderr.trim()}`);
        }
        assertWithinBudget(`post-git ${args[0] ?? ""}`);
        return r.stdout.trim();
      };

      git(["init", "--quiet", "-b", "main"]);
      git(["add", "-A", "-f", "."]);
      git(["commit", "--quiet", "-m", "fixture base"]);
      headCommit = git(["rev-parse", "HEAD"]);
      headTree = git(["rev-parse", "HEAD^{tree}"]);
    } else {
      const safePrefix = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
      const remainingMs = assertWithinBudget("git batch");
      const batchOutputs = runTrustedGitBatchInDetachedGroup(
        trustedGitBin!,
        [
          [...safePrefix, "init", "--quiet", "-b", "main"],
          [...safePrefix, "add", "-A", "-f", "."],
          [...safePrefix, "commit", "--quiet", "-m", "fixture base"],
          [...safePrefix, "rev-parse", "HEAD", "HEAD^{tree}"],
        ],
        {
          cwd: tmpDir,
          env: gitEnv,
          perCallTimeoutMs,
          totalRemainingMs: remainingMs,
        },
      );
      assertWithinBudget("post-git batch");
      const revLines = (batchOutputs[3] ?? "").trim().split(/\r?\n/);
      headCommit = (revLines[0] ?? "").trim();
      headTree = (revLines[1] ?? "").trim();
    }

    if (headCommit !== scEntry.base_commit || headCommit !== lockScenario.base_commit) {
      throw new Error(`base commit mismatch for ${name}/${scenario}: expected ${scEntry.base_commit}, got ${headCommit}`);
    }
    if (headTree !== expectedBaseTree) {
      throw new Error(`base tree mismatch for ${name}/${scenario}: expected ${expectedBaseTree}, got ${headTree}`);
    }

    assertWithinBudget("pre-publish");
    chmodSync(tmpDir, 0o700);
    options.beforeRename?.(tmpDir);
    assertWithinBudget("pre-rename");
    renameSync(tmpDir, finalDir);
    return { path: finalDir, base_commit: headCommit, base_tree: headTree };
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
  }
}
