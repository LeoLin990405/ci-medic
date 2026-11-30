// Host composition root. Loads configuration, validates C5 startup resources (exit 78 on failure),
// wires C2→C4 scheduler host (wireLiveHost) and C7 HTTP control plane through live GoalEventStorePort.
// This is the only module outside context entries that imports infra, orchestration, reasoning,
// execution, review, audit, and control.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { register } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Config, FlagClient, LoadResult } from "./infra/index.js";
import type { OrchestrationHost } from "./orchestration/application/host.js";
import type { StartupScriptHandoffToken } from "./reasoning/startup-handoff.js";

const DEPLOYMENT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function isAbsoluteOsPath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:\\/.test(p);
}

// R37-04 (A1 Imp #1 + A2 #4): resolve the cwd path WITHOUT a blocking getcwd when possible. On macOS
// an unlinked caller cwd makes process.cwd() / realpathSync(".") block for several seconds (the kernel
// getcwd walk fails slowly), which pushed the r33-01 fast-exit past the spawn timeout. The shell's PWD
// names the cwd; a fast lstat(PWD) that matches the open "." vnode confirms an intact cwd, and a PWD
// that is gone (ENOENT) means the cwd path was unlinked -> fail closed immediately. A stale/mismatched
// or absent PWD falls back to the authoritative (possibly slow) process.cwd() so correctness is kept.
function resolveCwdPathFast(st: { dev?: number | bigint; ino?: number | bigint }): string | null {
  const pwd = process.env["PWD"];
  if (typeof pwd === "string" && pwd.length > 0 && isAbsoluteOsPath(pwd)) {
    try {
      const ps = lstatSync(pwd) as unknown as {
        isDirectory(): boolean;
        dev?: number | bigint;
        ino?: number | bigint;
      };
      if (
        ps.isDirectory() &&
        (typeof ps.dev === "number" || typeof ps.dev === "bigint") &&
        String(ps.dev) === String(st.dev) &&
        String(ps.ino) === String(st.ino)
      ) {
        return pwd;
      }
      // PWD names a different vnode (stale): fall through to the authoritative getcwd below.
    } catch (err: unknown) {
      const code =
        err !== null && typeof err === "object" && "code" in err
          ? String((err as { code?: unknown }).code)
          : "";
      const nlink = (st as { nlink?: number | bigint }).nlink;
      if (nlink === 0 || nlink === 0n) {
        return null;
      }
      // PWD path gone (ENOENT): fail closed immediately — avoids blocking getcwd on an unlinked cwd
      // (r33 fast exit). A shell-stale PWD on an otherwise intact cwd remains a known conservative gap
      // (R37 audit Imp); refresh PWD before launch when the recorded path was removed out-of-band.
      if (code === "ENOENT") {
        return null;
      }
      return null;
    }
  }
  return process.cwd();
}

function isWorkingDirectoryIntact(): boolean {
  let cwdFd: number | undefined;
  try {
    // R37-04: open "." FIRST (fast even when the cwd was unlinked) and read its vnode stats before any
    // getcwd-based call; the Linux nlink==0 unlink is detected here directly without resolving a path.
    cwdFd = openSync(".", fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    const st = fstatSync(cwdFd) as unknown as {
      isDirectory(): boolean;
      dev?: number | bigint;
      ino?: number | bigint;
      nlink?: number | bigint;
    };
    if (!st.isDirectory() || st.nlink === 0 || st.nlink === 0n) {
      return false;
    }
    const cwdPath = resolveCwdPathFast(st);
    if (cwdPath === null) return false;
    const pathSt = lstatSync(cwdPath) as unknown as {
      isDirectory(): boolean;
      dev?: number | bigint;
      ino?: number | bigint;
    };
    if (!pathSt.isDirectory()) return false;
    if (
      (typeof st.dev === "number" || typeof st.dev === "bigint") &&
      (typeof pathSt.dev === "number" || typeof pathSt.dev === "bigint") &&
      (String(st.dev) !== String(pathSt.dev) || String(st.ino) !== String(pathSt.ino))
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (cwdFd !== undefined) {
      try {
        closeSync(cwdFd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

// R16-02 (Auditor 1 #2): Fail closed (exit 78) BEFORE Node's loader worker registration if
// the caller's working directory was unlinked or replaced, preventing worker init hangs.
if (!isWorkingDirectoryIntact()) {
  process.stderr.write("working directory unavailable\n");
  process.exit(78);
}

await register("./register-ts.mjs", pathToFileURL(fileURLToPath(import.meta.url)).href);

// R33-01 (A2 #4): Load `yaml` dynamically strictly AFTER the unlinked-cwd guard and loader
// registration. A static `import "yaml"` resolves node_modules before the guard runs, so a slow or
// hostile `yaml` module can stall startup (SIGTERM / top-level-await deadlock) when the caller cwd
// was unlinked pre-launch. Only node:* built-ins and `import type` may precede the guard.
const { parse: parseYaml } = (await import("yaml")) as { parse: typeof import("yaml").parse };

function exitProcess(code: number): never {
  const marked = Object.assign(new Error("process exit"), { exitCode: code });
  try {
    process.exit(code);
  } catch (error) {
    if (typeof error === "object" && error !== null) throw Object.assign(error, { exitCode: code });
    throw marked;
  }
  throw marked;
}

function fail(message: string): never {
  process.stderr.write(`${scrubStartup(message)}\n`);
  exitProcess(78);
}

/** R23-06: the full C5-compatible logger surface the infra logger implements (C5-FAC-01). */
interface InfraLogger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  child(bindings: unknown): InfraLogger;
  flush(): Promise<void>;
}

const infra = (await import("./infra/index.js")) as {
  loadConfig: (env: Record<string, string | undefined>, fileText?: string | null) => LoadResult;
  createFlags: (config: Config) => Promise<FlagClient>;
  refuseHost: (config: Config, env: Record<string, string | undefined>) => string | null;
  startupConfigLine: (config: Config, env: Record<string, string | undefined>) => Record<string, unknown>;
  createSecretProvider: (env: Record<string, string | undefined>) => { allValues(): string[] };
  createLogger: (opts: {
    sink: { write(line: string): void };
    known: readonly string[];
    level: string;
  }) => InfraLogger;
  createTelemetry: (
    mode: "console" | "none",
    opts: { sink: { write(line: string): void }; known: readonly string[] },
  ) => { startSpan(name: string, fields?: Record<string, unknown>): { end(): void } };
  hostFailureLine?: (error: unknown) => string;
};

const SHA40 = /^[0-9a-f]{40}$/;

/** Bake the host SHA before config load so `CIMEDIC_BUILD_SHA` is not an unknown config key. */
async function readHostBuildSha(env: NodeJS.ProcessEnv, cwd: string): Promise<string | undefined> {
  const baked = env["CIMEDIC_BUILD_SHA"]?.trim() ?? "";
  delete env["CIMEDIC_BUILD_SHA"];
  if (SHA40.test(baked)) return baked;
  try {
    const { execFileSync } = await import("node:child_process");
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (SHA40.test(sha)) return sha;
  } catch {
    // /healthz omits x-cimedic-build-sha when git is unavailable.
  }
  return undefined;
}

function isStoreConnectFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (value: unknown): boolean => {
    if (value === null || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    const record = value as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
    const code = typeof record.code === "string" ? record.code : "";
    if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ECONNRESET") {
      return true;
    }
    const message = typeof record.message === "string" ? record.message : "";
    if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|getaddrinfo|connect E|timeout expired|Connection terminated|Connection refused|the database system is (?:starting up|shutting down)/i.test(message)) {
      return true;
    }
    if (visit(record.cause)) return true;
    if (Array.isArray(record.errors)) {
      for (const item of record.errors) {
        if (visit(item)) return true;
      }
    }
    return false;
  };
  return visit(error);
}

const runtimeProcess = process as unknown as {
  cwd(): string;
  on(signal: "SIGTERM" | "SIGINT", listener: () => void): void;
  off(signal: "SIGTERM" | "SIGINT", listener: () => void): void;
};

/** C7 host-store identity (R15-01 / R16-05): async sqlite reads; non-sqlite fails closed (no DATABASE_URL fallback). */
async function resolveHostStoreIdentity(
  ports: { readonly store: { readonly getInstanceId?: () => Promise<string> | string } },
  config: Config,
  cwd: string,
  opts?: { readonly createIfMissing?: boolean; readonly signal?: AbortSignal },
): Promise<string> {
  if (typeof ports.store.getInstanceId === "function") {
    const id = await ports.store.getInstanceId();
    if (typeof id === "string" && id.trim().length > 0) {
      return id.trim();
    }
  }
  if (config.store !== "sqlite") {
    throw new Error(`store instance identity unavailable for non-sqlite store=${config.store}`);
  }
  const control = await import("./control/index.js");
  return control.resolvePersistentHostStoreIdentityAsync({
    store: config.store,
    dataDir: resolve(cwd, config.data_dir),
    createIfMissing: opts?.createIfMissing === true,
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
}

let startupKnownSecrets: readonly string[] = [];
let startupAbsPaths: string[] = [];
let scrubStartup = (message: string): string => message;

function collectStartupAbsPaths(cwd: string, ...rawPaths: Array<string | undefined>): string[] {
  const out: string[] = [];
  for (const raw of rawPaths) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    const isOsAbs = (raw.startsWith("/") && !raw.startsWith("/phases")) || /^[A-Za-z]:\\/.test(raw);
    if (isOsAbs) {
      out.push(raw);
    }
    if (raw !== "script" && raw !== "phases" && !raw.startsWith("/phases")) {
      const resolved = resolve(cwd, raw);
      if (resolved !== raw && (resolved.startsWith("/") || /^[A-Za-z]:\\/.test(resolved))) {
        out.push(resolved);
      }
    }
  }
  out.sort((a, b) => b.length - a.length);
  return out;
}

function sanitizeStartupMessage(
  message: string,
  redact: (text: string, known: readonly string[]) => { text: string },
  secrets: readonly string[],
  absPaths: readonly string[],
): string {
  const firstLine =
    message
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("at ")) ?? "startup failed";
  let text = firstLine.replace(/\S+\.(?:ts|js|mjs|cjs):\d+:\d+/g, "<path>");
  for (const p of absPaths) {
    if (text.includes(p)) text = text.split(p).join("<path>");
  }
  text = text.replace(
    /(^|[\s"'(=:])\/(?:Users|private|tmp|var|home|etc|opt|usr|Volumes)\/[^\s"'():]+/g,
    "$1<path>",
  );
  text = text.replace(/[A-Za-z]:\\[^\s"'():]+/g, "<path>");
  const redacted = redact(text, secrets).text.trim();
  return redacted.length > 0 ? redacted : "startup failed";
}

const HARNESS_MAX_BYTES = 64 * 1024;

/** Only the `node:fs` surface the harness read needs; opened by descriptor, never re-resolved by path. */
interface HarnessFs {
  lstatSync(path: string): { isFile(): boolean; isSymbolicLink(): boolean };
  openSync(path: string, flags: number): number;
  fstatSync(fd: number): { isFile(): boolean; size: number };
  readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number;
  closeSync(fd: number): void;
  constants: { O_RDONLY: number; O_NOFOLLOW: number; O_NONBLOCK: number };
}

/**
 * `NODE_ENV=test` only. The harness is one JSON object in a regular file of at most 64 KiB:
 * a link, a directory, a FIFO (which would block an ordinary read) or an oversized file is refused.
 */
async function readHarness(file: string): Promise<Record<string, unknown>> {
  const fs = (await import("node:fs")) as unknown as HarnessFs;
  const Decode = (globalThis as { TextDecoder?: new () => { decode(input: Uint8Array): string } }).TextDecoder;
  const before = fs.lstatSync(file);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error("harness is not a regular file");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    // The descriptor, not the path, decides: a file swapped in after lstat is still refused here.
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size > HARNESS_MAX_BYTES) throw new Error("harness is not a small regular file");
    const bytes = new Uint8Array(opened.size);
    let read = 0;
    while (read < opened.size) {
      const count = fs.readSync(fd, bytes, read, opened.size - read, read);
      if (count <= 0) break;
      read += count;
    }
    const parsed: unknown = JSON.parse(Decode === undefined ? "" : new Decode().decode(bytes.subarray(0, read)));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("harness is not a JSON object");
    return parsed as Record<string, unknown>;
  } finally {
    fs.closeSync(fd);
  }
}

/** Runtime adapter the configuration selects (C5-FAC-01 kinds: `pi`, `scripted`, `fake` in tests). */
function runtimeKind(harness: Record<string, unknown> | undefined, config: Config): string {
  if (harness !== undefined) return typeof harness["runtime_kind"] === "string" ? harness["runtime_kind"] : "fake";
  return config.llm_provider === "scripted" ? "scripted" : "pi";
}

/** The C4-DSP-02a deliberately invalid registrations; only the test harness may ask for one. */
const REGISTRY_MODES = ["unknown_push", "missing_run_review", "duplicate_start_worker"] as const;

const MAX_STARTUP_FILE_BYTES = 16 * 1024 * 1024;

// R14-03 (A1 #2/#3 & A2 #3): read CIMEDIC_CONFIG ONCE through a single non-blocking bounded
// regular-file FD so FIFOs / non-regular files fail immediately (exit 78) and C1 never reopens
// CIMEDIC_CONFIG on disk.
function readBoundedRegularFileSync(filePath: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      return null;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch {
    return null;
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

function extractYamlStartupHints(configText: string): {
  llmProvider?: string;
  scriptPath?: string;
} {
  if (configText.trim().length === 0) return {};
  try {
    const parsed: unknown = parseYaml(configText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const rec = parsed as Record<string, unknown>;
    const hints: { llmProvider?: string; scriptPath?: string } = {};
    if (typeof rec["llm_provider"] === "string" && rec["llm_provider"].length > 0) {
      hints.llmProvider = rec["llm_provider"];
    }
    if (typeof rec["script_path"] === "string" && rec["script_path"].length > 0) {
      hints.scriptPath = rec["script_path"];
    }
    return hints;
  } catch {
    // Let infra.loadConfig report the exact C1 YAML syntax error.
    return {};
  }
}

const startupHandoff = (await import("./reasoning/startup-handoff.js")) as {
  readStartupScriptHandoff: (filePath: string) => StartupScriptHandoffToken;
  attachStartupScriptHandoff: <T extends Record<string, unknown>>(
    cfg: T,
    token: StartupScriptHandoffToken,
  ) => T;
};

try {
  // R39-05: one shared signal pair is installed BEFORE any startup resource is created or opened.
  // A first signal during startup, sync-rejection cleanup, or the handoff runs the bounded cleanup
  // and exits 0 (C4-SHUT-01); a second exits 130 at once (C4-SHUT-01a[2]).
  let startupStopRequested = false;
  let drainingHttp = false;
  let httpEnabled = false;
  /**
   * R40-07: ONE exit-code resolution for every startup outcome. A signal that arrived during startup
   * or its cleanup always turns the nominal failure/refusal into the clean exit 0; a second signal is
   * handled earlier by `onStartupSignal` (130). Sync rejection, async rejection and ready handoff all
   * route through this helper.
   */
  const startupExit = (nominal: number): number => (startupStopRequested ? 0 : nominal);
  let startupAbort: (() => void) | undefined;
  let serving = false;
  let resolveStartupSignal: (signal: "SIGINT" | "SIGTERM") => void = () => undefined;
  const startupSignal = new Promise<"SIGINT" | "SIGTERM">((resolve) => { resolveStartupSignal = resolve; });
  const onStartupSignal = (signal: "SIGINT" | "SIGTERM"): void => {
    // After handoff the served host owns the pair; this listener is already removed at that point.
    if (serving) return;
    if (drainingHttp && signal === "SIGTERM") return;
    if (startupStopRequested) exitProcess(130);
    startupStopRequested = true;
    if (httpEnabled && signal === "SIGTERM") drainingHttp = true;
    startupAbort?.();
    resolveStartupSignal(signal);
  };
  const onStartupInt = (): void => { onStartupSignal("SIGINT"); };
  const onStartupTerm = (): void => { onStartupSignal("SIGTERM"); };
  process.on("SIGINT", onStartupInt);
  process.on("SIGTERM", onStartupTerm);
  const kernel = (await import("./shared-kernel/index.js")) as {
    redact: (text: string, known: readonly string[]) => { text: string };
  };
  const orchestration = await import("./orchestration/application/dispatcher.js");
  startupAbsPaths = collectStartupAbsPaths(
    runtimeProcess.cwd(),
    process.env["CIMEDIC_SCRIPT_PATH"],
    process.env["CIMEDIC_CONFIG"],
    process.env["NODE_TEST_HARNESS_FILE"],
    process.env["CIMEDIC_TEST_HARNESS"],
  );
  // Preserve JSON pointer paths (/phases/...) while redacting secrets, stack traces, and OS file paths.
  scrubStartup = (message) => sanitizeStartupMessage(message, kernel.redact, startupKnownSecrets, startupAbsPaths);
  const buildSha = await readHostBuildSha(process.env, DEPLOYMENT_REPO_ROOT);
  const secretProvider = infra.createSecretProvider(process.env) as {
    get(name: string): string | undefined;
    allValues(): string[];
  };
  const knownSecrets = infra.createSecretProvider(process.env).allValues();
  startupKnownSecrets = knownSecrets;
  const rawConfigPath = process.env["CIMEDIC_CONFIG"];
  let configFileText: string | null = null;
  if (typeof rawConfigPath === "string" && rawConfigPath.length > 0) {
    configFileText = readBoundedRegularFileSync(rawConfigPath, MAX_STARTUP_FILE_BYTES);
    if (configFileText === null) {
      fail("config file unreadable");
    }
  }
  const yamlHints = configFileText !== null ? extractYamlStartupHints(configFileText) : {};
  startupAbsPaths = collectStartupAbsPaths(
    runtimeProcess.cwd(),
    process.env["CIMEDIC_SCRIPT_PATH"] || yamlHints.scriptPath,
    rawConfigPath,
    process.env["NODE_TEST_HARNESS_FILE"],
    process.env["CIMEDIC_TEST_HARNESS"],
  );
  // R14-03 / C5-SCR-02a: defer C1's synchronous `scriptOk(script_path)` check for the scripted
  // provider so C1 validates every config key/type/secret/bind/flag first; the script is then read
  // & validated ONCE via C5's single-FD non-blocking reader and handed to the scripted runtime
  // without a TOCTOU reopen.
  const envProvider =
    typeof process.env["CIMEDIC_LLM_PROVIDER"] === "string" && process.env["CIMEDIC_LLM_PROVIDER"].length > 0
      ? process.env["CIMEDIC_LLM_PROVIDER"]
      : undefined;
  const deferScriptCheck =
    envProvider === "scripted" || (envProvider === undefined && yamlHints.llmProvider === "scripted");
  const loadEnv = deferScriptCheck
    ? { ...process.env, CIMEDIC_LLM_PROVIDER: "openai" }
    : process.env;
  const loaded = infra.loadConfig(loadEnv, configFileText);
  if (!loaded.ok) fail(loaded.errors[0] ?? "config invalid");
  const config: Config = deferScriptCheck
    ? { ...loaded.config, llm_provider: "scripted" }
    : loaded.config;
  let preloadedScriptHandoff: StartupScriptHandoffToken | undefined;
  if (config.llm_provider === "scripted" && config.script_path) {
    try {
      preloadedScriptHandoff = startupHandoff.readStartupScriptHandoff(resolve(process.cwd(), config.script_path));
    } catch (error) {
      fail(error instanceof Error ? error.message : "script unreadable");
    }
  }
  const flagClient = await infra.createFlags(config);
  const refusal = infra.refuseHost(config, process.env);
  if (refusal) fail(refusal);
  const nodeEnv = process.env["NODE_ENV"] ?? "production";
  const harnessName = "CIMEDIC_TEST_HARNESS";
  const altHarnessPath = nodeEnv === "test" ? process.env["NODE_TEST_HARNESS_FILE"] : undefined;
  let harness: Record<string, unknown> | undefined;
  const harnessPath = altHarnessPath ?? (nodeEnv === "test" ? process.env[harnessName] : undefined);
  if (harnessPath !== undefined && harnessPath.length > 0) {
    try {
      harness = await readHarness(harnessPath);
    } catch {
      fail("test harness must be a regular JSON object file of at most 64 KiB");
    }
  }
  const c4PlanVersion = harness?.["c4_plan_version"];
  if (c4PlanVersion !== undefined && (nodeEnv !== "test" || c4PlanVersion !== 1)) {
    fail("test harness C4 plan version is invalid");
  }
  const c4TestPlan = nodeEnv === "test" && c4PlanVersion === 1;
  const testRoles = harness?.["roles"];
  if (c4TestPlan && testRoles !== undefined && (!Array.isArray(testRoles) || testRoles.length === 0 ||
    testRoles.some((role) => role !== "scheduler" && role !== "dispatcher") || new Set(testRoles).size !== testRoles.length)) {
    fail("test harness C4 roles are invalid");
  }
  const c4TraceDir = (() => {
    if (!c4TestPlan || harnessPath === undefined) return undefined;
    const planDir = resolve(dirname(resolve(harnessPath)));
    return resolve(planDir, "trace");
  })();
  const registryMode = typeof harness?.["registry"] === "string" ? harness["registry"] : undefined;
  if (registryMode !== undefined && !(REGISTRY_MODES as readonly string[]).includes(registryMode)) {
    fail(`${harnessName} registry must be one of ${REGISTRY_MODES.join(", ")}`);
  }
  const line = infra.startupConfigLine(config, process.env);
  const logger = infra.createLogger({
    sink: {
      write(text: string): void {
        process.stdout.write(`${text}\n`);
      },
    },
    known: knownSecrets,
    level: config.log_level,
  });
  const startupConfigLogger = infra.createLogger({
    sink: {
      write(text: string): void {
        process.stdout.write(`${text}\n`);
      },
    },
    known: knownSecrets,
    level: "info",
  });
  const telemetry = infra.createTelemetry(config.flags["telemetry.otlp"] ? "console" : "none", {
    sink: {
      write(text: string): void {
        process.stdout.write(`${text}\n`);
      },
    },
    known: knownSecrets,
  });
  const flushLoggerBounded = async (): Promise<void> => {
    await Promise.race([
      logger.flush(),
      new Promise<void>((resolveWait) => setTimeout(resolveWait, 500)),
    ]);
  };
  // R17-04 / R18-04 / R10-03: preload & validate C5 prompt/script/provider resources BEFORE emitting ready line.
  if (harness === undefined) {
    const reasoningBoot = (await import("./reasoning/index.js")) as {
      createPromptStore?: () => { load(): Promise<unknown> };
      createFileTrustedLockReader?: (fixturesRoot: string, repoRoot?: string) => unknown;
      createBreakerRegistry?: () => unknown;
      AgentRuntimeFactory?: {
        create(kind: string, cfg: Record<string, unknown>): {
          start(): Promise<void>;
          dispose(): Promise<void>;
        };
      };
      LLMProviderFactory?: {
        create(kind: string, cfg: Record<string, unknown>): {
          start(): Promise<void>;
          dispose(): Promise<void>;
        };
      };
    };
    const isRealC5 = "BreakerRegistry" in reasoningBoot;
    let loadedPromptStore: { load(): Promise<unknown> } | undefined;
    if (isRealC5 && typeof reasoningBoot.createPromptStore === "function") {
      try {
        loadedPromptStore = reasoningBoot.createPromptStore();
        await loadedPromptStore.load();
      } catch (error) {
        fail(error instanceof Error ? error.message : "prompt startup failed");
      }
    }
    if (isRealC5 && typeof reasoningBoot.createFileTrustedLockReader === "function") {
      const stubUnavailable = async (): Promise<never> => {
        throw new Error("store_unavailable");
      };
      const stubGoalView = {
        getGoal: stubUnavailable,
        listTasks: stubUnavailable,
        getTaskResult: stubUnavailable,
        readPointer: stubUnavailable,
        readEvent: stubUnavailable,
        listEvents: stubUnavailable,
      };
      const stubTurnIndex = {
        countTurnsStartedBefore: stubUnavailable,
        targetOf: stubUnavailable,
      };
      try {
        if (
          config.llm_provider === "scripted" &&
          reasoningBoot.AgentRuntimeFactory !== undefined &&
          reasoningBoot.createBreakerRegistry !== undefined
        ) {
          const fixturesRoot = resolve(DEPLOYMENT_REPO_ROOT, config.fixtures_root);
          const trustedLock = reasoningBoot.createFileTrustedLockReader(fixturesRoot, DEPLOYMENT_REPO_ROOT);
          const silentLogger = {
            debug: () => undefined,
            info: () => undefined,
            warn: () => undefined,
            error: () => undefined,
            flush: async () => undefined,
            child() {
              return silentLogger;
            },
          };
          const scriptedCfg: Record<string, unknown> = {
            trusted_lock: trustedLock,
            goalView: stubGoalView,
            turnIndex: stubTurnIndex,
            secrets: secretProvider,
            logger: silentLogger,
            promptStore: loadedPromptStore,
            breakers: reasoningBoot.createBreakerRegistry(),
            clock: { now: () => (globalThis as unknown as { performance: { now(): number } }).performance.now() },
          };
          if (config.script_path) {
            scriptedCfg["script_path"] = resolve(runtimeProcess.cwd(), config.script_path);
          }
          if (preloadedScriptHandoff !== undefined) {
            startupHandoff.attachStartupScriptHandoff(scriptedCfg, preloadedScriptHandoff);
          }
          const rt = reasoningBoot.AgentRuntimeFactory.create("scripted", scriptedCfg);
          await rt.start();
          await rt.dispose();
        } else if (config.llm_provider !== "scripted" && reasoningBoot.LLMProviderFactory !== undefined) {
          const providerCfg: Record<string, unknown> = { model: config.llm_model ?? "" };
          if (config.test_llm_base_url) {
            providerCfg["base_url"] = config.test_llm_base_url;
          }
          const prov = reasoningBoot.LLMProviderFactory.create(config.llm_provider, providerCfg);
          await prov.start();
          await prov.dispose();
        }
      } catch (error) {
        fail(error instanceof Error ? error.message : "script startup failed");
      }
    }
  }
  startupConfigLogger.info({ detail: line.detail }, "config");
  await startupConfigLogger.flush();
  const rawTestFault = nodeEnv === "test" ? process.env["CIMEDIC_TEST_FAULT"] : undefined;
  const c7SubmitAfterPutFault = rawTestFault === "submit.after_put";
  // This C7 HTTP crash point sits after the artifact write and before GoalService commits the
  // submission. Keep its test-only route separate from the frozen C4 FaultsFactory vocabulary.
  const testFault = c7SubmitAfterPutFault ? undefined : rawTestFault;
  const testPauseDir = nodeEnv === "test" ? process.env["CIMEDIC_TEST_PAUSE_DIR"] : undefined;
  const faultsKind = nodeEnv === "test" && (testFault !== undefined || testPauseDir !== undefined) ? "env" : "none";
  const { bootTestHooks } = await import("./orchestration/application/factories/boot.js");
  const { resolveUpstreamPorts } = await import("./orchestration/application/upstream.js");
  const { hostTickIntervalMs, publishStartupFailure, readTimeScale, serveUntilSignal, startHostTicker, wireLiveHost } =
    await import("./orchestration/application/host.js");
  const scrubFailure = orchestration.scrubPublicFailure;
  // A context entry that cannot be loaded is an upstream that is not there yet.
  const loadEntry = async (specifier: string, name: string): Promise<unknown> => {
    try {
      return await import(specifier);
    } catch {
      process.stderr.write(`${publishStartupFailure(new Error(`NotImplemented: ${name}`), knownSecrets)}\n`);
      exitProcess(11);
    }
  };
  const [store, domain, reasoning, execution, review] = await Promise.all([
    loadEntry("./infra/index.js", "infra"),
    loadEntry("./orchestration/index.js", "orchestration"),
    loadEntry("./reasoning/index.js", "reasoning"),
    loadEntry("./execution/index.js", "execution"),
    loadEntry("./review/index.js", "review"),
  ]);
  const c4PlanKeys = [
    "runtime", "context", "store", "executors", "runaway", "cascade", "doorbell", "global_kill",
    "bulkhead", "registry", "hard_deadline_ms", "pid_start_unverifiable", "runner_timeout_ms",
  ] as const;
  const c4Harness: Record<string, unknown> | undefined = c4TestPlan && c4TraceDir !== undefined && harness !== undefined
    ? {
        c4_plan_version: 1,
        trace_dir: c4TraceDir,
        ...Object.fromEntries(c4PlanKeys.flatMap((key) => Object.hasOwn(harness, key) ? [[key, harness[key]]] : [])),
      }
    : undefined;
  const c4Runtime = c4Harness === undefined
    ? undefined
    : (await import("../tests/helpers/c4/runtime.js")).createC4Runtime(c4Harness as unknown as import("../tests/helpers/c4/harness.js").HarnessSpec);
  const c4ContextBuilder = (() => {
    if (c4Harness === undefined || c4TraceDir === undefined || c4Harness["context"] === undefined) return undefined;
    return (async () => {
      const reasoningRecord = reasoning as Record<string, unknown>;
      const create = (await import("../tests/helpers/c4/context.js")).createC4ContextBuilder;
      return create(reasoningRecord["ContextBuilder"], c4Harness["context"] as import("../tests/helpers/c4/context.js").C4ContextPlan, c4TraceDir);
    })();
  })();
  const resolvedC4ContextBuilder = c4ContextBuilder === undefined ? undefined : await c4ContextBuilder;
  const c4WorkerRunner = (() => {
    if (c4Harness === undefined || c4TraceDir === undefined) return undefined;
    const executionEntry = execution as unknown as {
      WorkerRunnerFactory?: { create(kind: string, cfg: unknown): { port: unknown } };
    };
    const factory = executionEntry.WorkerRunnerFactory;
    if (factory === undefined) throw new Error("NotImplemented: WorkerRunnerFactory");
    const executors = c4Harness["executors"] as Record<string, unknown> | undefined;
    const start = executors?.["start_worker"] as Record<string, unknown> | undefined;
    const input = start?.["worker"] as Record<string, unknown> | undefined;
    const runnerTimeoutMs = c4Harness["runner_timeout_ms"];
    if (runnerTimeoutMs !== undefined && (!Number.isSafeInteger(runnerTimeoutMs) || (runnerTimeoutMs as number) <= 10_000 || (runnerTimeoutMs as number) > 30_000)) {
      throw new Error("invalid C4 runner timeout");
    }
    const behavior: Record<string, unknown> = { trace_dir: c4TraceDir };
    for (const key of ["run_ms", "ignore_sigterm", "exit_code", "output_lines", "progress_every_ms", "detach_from_launcher"] as const) {
      const value = input?.[key];
      if (typeof value === "number" && Number.isFinite(value)) behavior[key] = value;
      else if (typeof value === "boolean") behavior[key] = value;
    }
    const fakeWorker = resolve(DEPLOYMENT_REPO_ROOT, "tests/helpers/c4/fake-worker.mjs");
    const runner = factory.create("fake", {
      executable: process.execPath,
      args: [fakeWorker, JSON.stringify(behavior)],
      dataDir: resolve(runtimeProcess.cwd(), config.data_dir),
    }).port;
    if (runnerTimeoutMs === undefined) return runner;
    if (typeof runner !== "object" || runner === null) throw new Error("NotImplemented: WorkerRunner");
    const runnerRecord = runner as Record<string, unknown>;
    if (typeof runnerRecord["start"] !== "function") throw new Error("NotImplemented: WorkerRunner.start");
    return new Proxy(runnerRecord, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property === "start" && typeof value === "function") {
          return (request: unknown, ...rest: unknown[]) => {
            if (typeof request !== "object" || request === null || Array.isArray(request)) {
              throw new Error("invalid C4 worker launch request");
            }
            return Reflect.apply(value, target, [{ ...request, workerTimeoutMs: runnerTimeoutMs }, ...rest]);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  })();
  // R25-05: the composition root owns the environment read; the application layer receives the
  // validated test-env decisions (C1-ARCH-01a env, C1-CFG-01).
  const ports = resolveUpstreamPorts({
    store,
    domain,
    reasoning: c4Runtime === undefined && resolvedC4ContextBuilder === undefined ? reasoning : {
      ...(reasoning as Record<string, unknown>),
      ...(c4Runtime !== undefined ? { AgentRuntime: c4Runtime } : {}),
      ...(resolvedC4ContextBuilder !== undefined ? { ContextBuilder: resolvedC4ContextBuilder } : {}),
    },
    execution,
    review,
  }, { allowTestExecutors: nodeEnv === "test" });
  const c4WrapStoreFaults = c4TestPlan && c4Harness !== undefined && Object.hasOwn(c4Harness, "store")
    ? (await import("../tests/helpers/c4/store-faults.js")).wrapStoreFaults
    : undefined;
  const c4Domain = (() => {
    if (c4Harness === undefined || c4WrapStoreFaults === undefined) return ports.domain;
    const storePlan = c4Harness["store"] as Record<string, unknown> | undefined;
    if (storePlan === undefined) throw new Error("invalid C4 store fault plan");
    if (typeof storePlan !== "object" || storePlan === null || Array.isArray(storePlan)) {
      throw new Error("invalid C4 store fault plan");
    }
    if (!Object.hasOwn(storePlan, "faults")) return ports.domain;
    const factory = ports.domain.EventStoreFactory as Record<string, unknown> | undefined;
    const create = factory?.["create"];
    if (factory === undefined || typeof create !== "function") throw new Error("NotImplemented: EventStoreFactory");
    return {
      ...ports.domain,
      EventStoreFactory: {
        ...factory,
        create(kind: unknown, configValue: unknown, options?: unknown): unknown {
          const args = options === undefined ? [kind, configValue] : [kind, configValue, options];
          const rawStore = Reflect.apply(create, factory, args);
          return c4WrapStoreFaults(rawStore as object, storePlan["faults"] as import("../tests/helpers/c4/harness.js").StoreFault[]).store;
        },
      },
    };
  })();
  const c4RunawayDomain = c4Harness === undefined
    ? c4Domain
    : (await import("../tests/helpers/c4/runaway.js")).withC4RunawayPlan(
      c4Domain,
      c4Harness["runaway"] as import("../tests/helpers/c4/runaway.js").C4RunawayPlan | undefined,
    );
  // Under the test harness the configured adapters are the test kinds; otherwise they are the
  // real ones. Nothing below asks for `fake` on its own.
  const implementation = harness !== undefined ? "fake" : "real";
  const hooked = bootTestHooks(
    {
      nodeEnv,
      executorImplementation: implementation,
      ...(testFault !== undefined ? { testFault } : {}),
      ...(testPauseDir !== undefined ? { testPauseDir } : {}),
    },
    faultsKind,
  );
  if (!hooked.ok) {
    process.stderr.write(`${publishStartupFailure(new Error(hooked.stderr), knownSecrets)}\n`);
    exitProcess(hooked.exitCode);
  }
  if (hooked.faults === undefined) {
    process.stderr.write(`${publishStartupFailure(new Error("NotImplemented: FaultsFactory"), knownSecrets)}\n`);
    exitProcess(11);
  }
  const timeScale = readTimeScale(nodeEnv, process.env);
  const configRecord = config as unknown as Record<string, unknown>;
  const configuredFixtureSource = configRecord["fixture_source"] ?? configRecord["fixtureSource"];
  const STEP_DIFF_RE = /^step-([1-9][0-9]*)\.diff$/;
  const SAFE_SEG_RE = /^[a-z0-9-]{1,64}$/;
  const liveBinding: {
    store?: {
      readSnapshot?(goalId: string): Promise<{ events: readonly Record<string, unknown>[] } | null>;
    };
  } = {};
  const intakePublic = harness === undefined || c4TestPlan ? await import("./intake/index.js") : undefined;
  // /tmp is a symlink to /private/tmp on macOS. Review pins the real data dir, then
  // rejects meta paths built from the unresolved prefix as escaping that root.
  const canonicalDataDir = (dataDir: string): string => {
    const absolute = resolve(runtimeProcess.cwd(), dataDir);
    try {
      return realpathSync(absolute);
    } catch {
      return absolute;
    }
  };
  const liveConfig = harness === undefined || c4TestPlan
    ? { ...config, data_dir: canonicalDataDir(config.data_dir) }
    : config;

  function scenarioPatchPaths(fixturesRoot: string, fixture: string, scenario: string): string[] {
    if (!SAFE_SEG_RE.test(fixture) || !SAFE_SEG_RE.test(scenario)) {
      throw new Error("invalid fixture or scenario name");
    }
    const scenarioDir = resolve(fixturesRoot, fixture, "scenarios", scenario);
    const names = readdirSync(scenarioDir).filter((name) => STEP_DIFF_RE.test(name));
    const mockPath = resolve(scenarioDir, "mock.json");
    try {
      const mock = JSON.parse(readFileSync(mockPath, "utf8")) as { patch?: unknown; patches?: unknown };
      const extras: string[] = [];
      if (typeof mock.patch === "string") extras.push(mock.patch);
      if (Array.isArray(mock.patches)) {
        for (const item of mock.patches) {
          if (typeof item === "string") extras.push(item);
        }
      }
      for (const rel of extras) {
        const base = rel.split("/").pop() ?? "";
        if (STEP_DIFF_RE.test(base) && !names.includes(base)) names.push(base);
      }
    } catch {
      // step-*.diff on disk is enough when mock.json has no patch list
    }
    names.sort((a, b) => Number(STEP_DIFF_RE.exec(a)?.[1] ?? 0) - Number(STEP_DIFF_RE.exec(b)?.[1] ?? 0));
    if (names.length === 0) throw new Error("no verified step diffs for scenario");
    return names.map((name) => `fixtures/${fixture}/scenarios/${scenario}/${name}`);
  }

  const trustedFixturesRoot = resolve(DEPLOYMENT_REPO_ROOT, c4TestPlan ? "fixtures" : liveConfig.fixtures_root);

  const liveFixtureSource = {
    async materializeBase(fixture: string, scenario: string) {
      if (intakePublic === undefined) throw new Error("intake unavailable");
      const materialized = intakePublic.resetFixture(fixture, scenario, {
        repoRoot: DEPLOYMENT_REPO_ROOT,
        dataDir: liveConfig.data_dir,
        fixturesRoot: trustedFixturesRoot,
      });
      return {
        path: materialized.path,
        baseCommit: materialized.base_commit,
        baseTree: materialized.base_tree,
        async dispose() {
          rmSync(materialized.path, { recursive: true, force: true });
        },
      };
    },
  };

  async function applyLiveFixturePatches(input: {
    workspaceDir: string;
    fixture: string;
    scenario: string;
    signal: { aborted: boolean };
    timeoutMs: number;
  }): Promise<void> {
    if (input.signal.aborted) throw new Error("aborted");
    if (intakePublic === undefined) throw new Error("intake unavailable");
    const repoRoot = DEPLOYMENT_REPO_ROOT;
    const fixturesRoot = trustedFixturesRoot;
    const trustedLockPath = resolve(fixturesRoot, "TRUSTED.lock");
    const lockStat = lstatSync(trustedLockPath);
    if (lockStat.isSymbolicLink() || !lockStat.isFile()) throw new Error("trusted lock is not a regular file");
    const patches = scenarioPatchPaths(fixturesRoot, input.fixture, input.scenario);
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("applyFixturePatches timed out")), Math.max(1, input.timeoutMs));
    });
    try {
      await Promise.race([
        new Promise<void>((resolveApply, rejectApply) => {
          setImmediate(() => {
            try {
              intakePublic.applyFixturePatches(input.workspaceDir, patches, { repoRoot, fixturesRoot });
              resolveApply();
            } catch (err) {
              rejectApply(err instanceof Error ? err : new Error("applyFixturePatches failed"));
            }
          });
        }),
        timeout,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (Date.now() - started > input.timeoutMs) throw new Error("applyFixturePatches timed out");
    if (input.signal.aborted) throw new Error("aborted");
  }

  async function readGoalActivity(goalId: string): Promise<
    | {
        status: "ok";
        starts: Array<{ taskId: string; outboxId: string; started: boolean }>;
        openOutboxIds: string[];
      }
    | { status: "unreadable"; detail: string }
  > {
    const storeRef = liveBinding.store;
    if (storeRef === undefined || typeof storeRef.readSnapshot !== "function") {
      return { status: "unreadable", detail: "goal event store unavailable" };
    }
    try {
      const snap = await storeRef.readSnapshot(goalId);
      const events = snap?.events ?? [];
      const byOutbox = new Map<string, { taskId: string; outboxId: string; started: boolean }>();
      const exited = new Set<string>();
      for (const ev of events) {
        const type = typeof ev["type"] === "string" ? ev["type"] : "";
        const payload = ev["payload"] !== null && typeof ev["payload"] === "object" && !Array.isArray(ev["payload"])
          ? (ev["payload"] as Record<string, unknown>)
          : {};
        const taskId = (typeof payload["task_id"] === "string" ? payload["task_id"] : "")
          || (typeof ev["task_id"] === "string" ? ev["task_id"] : "");
        const outboxId = typeof payload["outbox_id"] === "string" ? payload["outbox_id"] : "";
        const kind = typeof payload["kind"] === "string" ? payload["kind"] : "";
        if ((type === "outbox.enqueued" && kind === "start_worker") || type === "task.started" || type === "worker.started") {
          if (taskId.length > 0 && outboxId.length > 0 && !byOutbox.has(outboxId)) {
            byOutbox.set(outboxId, { taskId, outboxId, started: type !== "outbox.enqueued" });
          } else if (taskId.length > 0 && outboxId.length > 0 && type !== "outbox.enqueued") {
            const row = byOutbox.get(outboxId);
            if (row) row.started = true;
          }
        }
        if (type === "worker.exited" && outboxId.length > 0) exited.add(outboxId);
      }
      const starts = [...byOutbox.values()];
      return {
        status: "ok",
        starts,
        openOutboxIds: starts.filter((row) => row.started && !exited.has(row.outboxId)).map((row) => row.outboxId),
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : "read failed";
      return { status: "unreadable", detail: kernel.redact(detail, knownSecrets).text.slice(0, 200) };
    }
  }

  async function authoritativeTaskStarts(goalId: string) {
    const activity = await readGoalActivity(goalId);
    if (activity.status !== "ok") return { status: "unreadable" as const, detail: activity.detail };
    return { status: "ok" as const, starts: activity.starts };
  }

  async function hasActiveGoalProcess(goalId: string, excludeOutboxId: string): Promise<boolean> {
    const activity = await readGoalActivity(goalId);
    if (activity.status !== "ok") {
      const executionPublic = await import("./execution/index.js");
      const clear = await executionPublic.checkGoalHasNoActiveProcesses({
        dataDir: resolve(runtimeProcess.cwd(), liveConfig.data_dir),
        goalId,
        excludeOutboxId,
      });
      return !clear;
    }
    return activity.openOutboxIds.some((id) => id !== excludeOutboxId);
  }

  const liveAdapterConfig: Record<string, unknown> = {
    ...liveConfig,
    repoRoot: DEPLOYMENT_REPO_ROOT,
    fixturesRoot: trustedFixturesRoot,
    trustedLockPath: resolve(trustedFixturesRoot, "TRUSTED.lock"),
    knownSecrets,
    ...(timeScale !== undefined ? { testTimeScale: timeScale } : {}),
    ...(testPauseDir !== undefined ? { testPauseDir } : {}),
    fixtureSource: configuredFixtureSource ?? liveFixtureSource,
    applyFixturePatches: applyLiveFixturePatches,
    authoritativeTaskStarts,
    hasActiveGoalProcess,
  };
  const adapterConfig: Record<string, unknown> = harness === undefined
    ? liveAdapterConfig
    : c4TestPlan
      ? {
          ...liveAdapterConfig,
          ...c4Harness,
          trace_dir: c4TraceDir,
          ...(c4WorkerRunner !== undefined ? { runner: c4WorkerRunner } : {}),
          // The C4 plan supplies runtime/executor/fault behavior only. Trust paths and process state
          // stay deployment-anchored and cannot be overridden by the JSON harness.
          data_dir: liveConfig.data_dir,
          repoRoot: DEPLOYMENT_REPO_ROOT,
          fixturesRoot: trustedFixturesRoot,
          trustedLockPath: resolve(trustedFixturesRoot, "TRUSTED.lock"),
          knownSecrets,
          ...(timeScale !== undefined ? { testTimeScale: timeScale } : {}),
          ...(testPauseDir !== undefined ? { testPauseDir } : {}),
          fixtureSource: liveFixtureSource,
          applyFixturePatches: applyLiveFixturePatches,
          authoritativeTaskStarts,
          hasActiveGoalProcess,
        }
      : harness;
  // R16-02 / C5-SCR-02a: the production scripted runtime takes the deployment-anchored trusted lock
  // and the single-read script handoff from the composition root; wireLiveHost honors both when
  // they are already present in the runtime config.
  if (harness === undefined && config.llm_provider === "scripted") {
    const reasoningEntry = reasoning as {
      createFileTrustedLockReader?: (fixturesRoot: string, repoRoot?: string) => unknown;
    };
    if (typeof reasoningEntry.createFileTrustedLockReader === "function") {
      adapterConfig["trusted_lock"] = reasoningEntry.createFileTrustedLockReader(
        resolve(DEPLOYMENT_REPO_ROOT, config.fixtures_root),
        DEPLOYMENT_REPO_ROOT,
      );
    }
    if (preloadedScriptHandoff !== undefined) {
      startupHandoff.attachStartupScriptHandoff(adapterConfig, preloadedScriptHandoff);
    }
  }
  // No resource is opened after a signal that arrived while configuration was loading.
  if (startupStopRequested) exitProcess(startupExit(0));

  let httpServer: { listen(opts: { host: string; port: number }): Promise<string>; close(): Promise<void> } | undefined;
  let upgradeHttpPorts: ((store: unknown) => void) | undefined;
  const startHttpControlPlane = async (): Promise<void> => {
    const control = await import("./control/index.js");
    const orchestrationPublic = await import("./orchestration/index.js");
    const auditPublic = await import("./audit/index.js");
    if (
      typeof orchestrationPublic.createGoalEventStorePort !== "function" ||
      typeof orchestrationPublic.createGoalService !== "function"
    ) {
      return;
    }
    const failClosed = control.createFailClosedHostPorts();
    const liveHostPorts = await import("./live-host-ports.js");
    let activePorts = failClosed;
    let activeGoalStore = failClosed.store;
    let activeIdentityStore: { getInstanceId?: () => Promise<string> | string } = failClosed.store;
    upgradeHttpPorts = (store: unknown) => {
      activePorts = liveHostPorts.createLiveHostHttpPorts({
        store: store as never,
        fixturesRoot: config.fixtures_root,
        repoRoot: DEPLOYMENT_REPO_ROOT,
      });
      activeGoalStore = orchestrationPublic.createGoalEventStorePort(
        store as unknown as Parameters<typeof orchestrationPublic.createGoalEventStorePort>[0],
      );
      activeIdentityStore = store as { getInstanceId?: () => Promise<string> | string };
    };
    const proxyOf = <K extends keyof typeof failClosed>(key: K): (typeof failClosed)[K] =>
      new Proxy(failClosed[key] as object, {
        get(_target, prop) {
          const target = activePorts[key] as unknown as Record<PropertyKey, unknown>;
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }) as (typeof failClosed)[K];
    const goalStoreProxy = new Proxy(failClosed.store as object, {
      get(_target, prop) {
        const target = activeGoalStore as unknown as Record<PropertyKey, unknown>;
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as typeof failClosed.store;

    const baseArtifactStore = proxyOf("artifactStore");
    const artifactStore = c7SubmitAfterPutFault
      ? new Proxy(baseArtifactStore, {
          get(target, property) {
            const value = Reflect.get(target, property, target) as unknown;
            if (property === "putBlob" && typeof value === "function") {
              return async (...args: unknown[]) => {
                const stored = await Reflect.apply(value, target, args) as unknown;
                process.kill(process.pid, "SIGKILL");
                return stored;
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          },
        })
      : baseArtifactStore;
    const goalService = orchestrationPublic.createGoalService({
      store: goalStoreProxy,
      artifactStore,
      fixtureLoader: proxyOf("fixtureLoader"),
      flags: flagClient.flagsSnapshot(),
      knownSecrets,
      maxActiveGoals: config.max_active_goals,
      ...(process.env["NODE_ENV"] !== undefined ? { nodeEnv: process.env["NODE_ENV"] } : {}),
      ...(config.flags["worker.real"] === true &&
      (config.worker_kind === "claude-code" || config.worker_kind === "codex")
        ? { workerKind: config.worker_kind }
        : {}),
      ...liveHostPorts.liveGoalServiceLimits(),
    });
    const traceService = auditPublic.createTraceService({
      reader: proxyOf("eventReader"),
      clock: { now: () => new Date().toISOString() },
    });
    const resolveRoleToken = (env: Record<string, string | undefined>, key: string): string => {
      const val = env[key];
      if (typeof val === "string" && val.length > 0) return val;
      return randomBytes(32).toString("hex");
    };
    let initialStoreIdentity: string | undefined;
    if (!startupStopRequested && config.store === "sqlite") {
      const ac = new AbortController();
      const prevAbort = startupAbort;
      startupAbort = () => {
        ac.abort();
        prevAbort?.();
      };
      const t = setTimeout(() => ac.abort(), 3_000);
      try {
        initialStoreIdentity = await resolveHostStoreIdentity(
          { store: activeIdentityStore },
          config,
          runtimeProcess.cwd(),
          { createIfMissing: true, signal: ac.signal },
        );
      } catch {
        // `/healthz` omits instance id when store identity init fails or is aborted.
      } finally {
        clearTimeout(t);
      }
    }
    if (startupStopRequested) return;
    const openApiYaml = readFileSync(resolve(DEPLOYMENT_REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
    httpServer = control.createHttpServer({
      openApiYaml,
      tokens: {
        viewer: resolveRoleToken(process.env, "CIMEDIC_TOKEN_VIEWER"),
        operator: resolveRoleToken(process.env, "CIMEDIC_TOKEN_OPERATOR"),
        admin: resolveRoleToken(process.env, "CIMEDIC_TOKEN_ADMIN"),
      },
      knownSecrets,
      allowNonLoopback: config.allow_non_loopback,
      logger: logger as unknown as Parameters<typeof control.createHttpServer>[0]["logger"],
      telemetry: telemetry as unknown as Parameters<typeof control.createHttpServer>[0]["telemetry"],
      goalService,
      traceService,
      readiness: proxyOf("readiness"),
      auditSink: proxyOf("auditSink"),
      ...(initialStoreIdentity !== undefined ? { initialStoreIdentity } : {}),
      ...(buildSha !== undefined ? { buildSha } : {}),
      storeIdentity: (signal) =>
        resolveHostStoreIdentity({ store: activeIdentityStore }, config, runtimeProcess.cwd(), {
          createIfMissing: false,
          ...(signal ? { signal } : {}),
        }),
    });
    httpEnabled = true;
    const explicitApiPort =
      (typeof process.env["CIMEDIC_API_PORT"] === "string" && process.env["CIMEDIC_API_PORT"].length > 0) ||
      (typeof process.env["CIMEDIC_API_URL"] === "string" && process.env["CIMEDIC_API_URL"].length > 0);
    try {
      await httpServer.listen({ host: config.api_bind, port: config.api_port });
    } catch (listenErr) {
      const errCode = (listenErr as { code?: unknown })?.code;
      if (!explicitApiPort && errCode === "EADDRINUSE") {
        await httpServer.listen({ host: config.api_bind, port: 0 });
      } else {
        throw listenErr;
      }
    }
  };

  const closeHttpSafely = async (): Promise<void> => {
    // Only a started HTTP server drains; otherwise a startup-cleanup SIGTERM must still count (R40-07).
    if (!httpEnabled) return;
    drainingHttp = true;
    try {
      await httpServer?.close();
    } catch {
      // Best-effort HTTP drain.
    }
  };

  if (harness === undefined && config.store === "sqlite") {
    await startHttpControlPlane();
    if (!startupStopRequested) {
      await startupSignal;
    }
    await closeHttpSafely();
    await flushLoggerBounded();
    process.off("SIGINT", onStartupInt);
    process.off("SIGTERM", onStartupTerm);
    exitProcess(0);
  }

  const wired = wireLiveHost({
    domain: c4RunawayDomain,
    executorFactories: ports.executorFactories,
    executor: {
      implementation,
      config: adapterConfig,
      ...(registryMode !== undefined ? { mode: registryMode } : {}),
    },
    runtime: { kind: runtimeKind(harness, config), config: adapterConfig },
    faults: hooked.faults,
    holder: config.host_id,
    maxWorkers: config.max_workers,
    schedulerConcurrency: config.scheduler_concurrency,
    ...(c4TestPlan && Array.isArray(testRoles)
      ? { testRoles: testRoles as Array<"scheduler" | "dispatcher"> }
      : {}),
    storeKind: config.store,
    storeConfig: (() => {
      const databaseUrl = secretProvider.get("DATABASE_URL");
      const base = config as unknown as Record<string, unknown>;
      if (config.store !== "postgres") return base;
      // C2 store wiring: without these the engine falls back to maxRunning=1000 and an empty
      // redaction list, dropping the configured bulkhead cap and store-log secret scrubbing.
      return {
        ...base,
        tenant_id: "default",
        max_running_start_worker: loaded.config.max_workers,
        known_secrets: knownSecrets,
        ...(databaseUrl !== undefined ? { database_url: databaseUrl } : {}),
      };
    })(),
    knownSecrets,
    onExecutorError(line) {
      logger.info({ detail: scrubFailure(line, knownSecrets) }, "executor.error");
    },
    executorLogger: {
      info(obj: unknown, msg?: string) {
        if (typeof obj === "string") logger.info({ detail: scrubFailure(obj, knownSecrets) }, "executor");
        else logger.info(obj as Record<string, unknown>, msg ?? "executor");
      },
      warn(obj: unknown, msg?: string) {
        if (typeof obj === "string") logger.info({ detail: scrubFailure(obj, knownSecrets) }, "executor.warn");
        else logger.warn(obj as Record<string, unknown>, msg ?? "executor.warn");
      },
      error(obj: unknown, msg?: string) {
        if (typeof obj === "string") logger.info({ detail: scrubFailure(obj, knownSecrets) }, "executor.error");
        else logger.error(obj as Record<string, unknown>, msg ?? "executor.error");
      },
    },
    executorTelemetry: {
      event(name: string, fields?: Record<string, unknown>) {
        const span = telemetry.startSpan(name, fields);
        span.end();
      },
    },
    secretProvider,
    logger,
    allowTestLlmBaseUrl: nodeEnv === "test",
    ...(timeScale !== undefined ? { timeScale } : {}),
    ...(nodeEnv === "test" && c4TestPlan && loaded.config.test_inprocess_turn_timeout_factor !== undefined
      ? { testInprocessTurnTimeoutFactor: loaded.config.test_inprocess_turn_timeout_factor }
      : {}),
    ...(testPauseDir !== undefined && testPauseDir.length > 0 ? { testPauseDir } : {}),
  });
  let liveHost: OrchestrationHost | undefined;
  if (!wired.ok) {
    process.stderr.write(`${publishStartupFailure(new Error(wired.detail), knownSecrets)}\n`);
    await wired.cleanup?.();
    exitProcess(startupExit(wired.exitCode ?? 11));
  }
  liveBinding.store = wired.store as NonNullable<typeof liveBinding.store>;
  startupAbort = () => wired.abortStartup();
  if (harness === undefined || c4TestPlan) {
    await startHttpControlPlane();
  }
  try {
    const raced = await Promise.race([
      wired.started.then(() => "ready" as const),
      startupSignal.then(() => "signal" as const),
    ]);
    if (raced === "signal") {
      await Promise.allSettled([wired.cleanup(), closeHttpSafely()]);
      await flushLoggerBounded();
      process.off("SIGINT", onStartupInt);
      process.off("SIGTERM", onStartupTerm);
      exitProcess(startupExit(0));
    } else {
      liveHost = wired.host;
      upgradeHttpPorts?.(wired.store);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "startup failed";
    wired.abortStartup();
    await Promise.allSettled([wired.cleanup(), closeHttpSafely()]);
    const isMigrationRefused = error instanceof Error && error.name === "MigrationRefused";
    if ((error instanceof Error && error.name === "Aborted") || (startupStopRequested && !isMigrationRefused)) {
      await flushLoggerBounded();
      process.off("SIGINT", onStartupInt);
      process.off("SIGTERM", onStartupTerm);
      exitProcess(0);
    }
    if (message.startsWith("NotImplemented")) {
      process.stderr.write(`${publishStartupFailure(error, knownSecrets)}\n`);
      exitProcess(startupExit(11));
    }
    if (harness === undefined && config.store === "postgres") {
      await flushLoggerBounded();
      const failureLine = infra.hostFailureLine ? infra.hostFailureLine(error) : "store unavailable";
      if (failureLine === "store unavailable") fail("store unavailable");
      fail(failureLine);
    }
    if (harness === undefined && isStoreConnectFailure(error)) {
      process.stderr.write(`${publishStartupFailure(error, knownSecrets)}\n`);
    } else {
      throw error;
    }
  }

  let servingExit = 0;
  if (liveHost) {
    const servingPromise = serveUntilSignal({
      nodeEnv,
      signals: process,
      host: liveHost,
      schedule(tick) {
        return startHostTicker({
          intervalMs: hostTickIntervalMs(nodeEnv, process.env),
          setTimer(fn, ms) {
            return setTimeout(fn, ms) as unknown as number;
          },
          clearTimer(handle) {
            clearTimeout(handle);
          },
          tick() {
            tick(Date.now());
          },
          onError(line) {
            process.stderr.write(`${scrubFailure(line, knownSecrets)}\n`);
          },
          knownSecrets,
        });
      },
    });
    serving = true;
    process.off("SIGINT", onStartupInt);
    process.off("SIGTERM", onStartupTerm);
    servingExit = await servingPromise;
  } else if (!startupStopRequested) {
    await startupSignal;
    await wired.cleanup();
    servingExit = startupExit(0);
  }
  await closeHttpSafely();
  await flushLoggerBounded();
  exitProcess(servingExit);
} catch (error) {
  const host = await import("./orchestration/application/host.js");
  const settled = host.settleStartupError(error, startupKnownSecrets);
  if (settled.action === "rethrow") throw error;
  process.stderr.write(`${settled.line}\n`);
  exitProcess(settled.code);
}
