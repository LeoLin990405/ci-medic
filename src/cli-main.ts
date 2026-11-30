// CLI composition root (C1-ARCH-02 second composition root, C7-CLI-01..05, C7-INT-01..06).
import { register } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const selfPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(selfPath), "..");
// Node 26 prints DEP0205 for module.register() and an experimental warning for
// stripTypeScriptTypes. Trap stderr must stay the fixed .env diagnostic only.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: unknown, type?: unknown, code?: unknown, ctor?: unknown) => {
  const options = typeof type === "object" && type !== null ? (type as { code?: unknown; type?: unknown }) : undefined;
  const warningCode = typeof options?.code === "string" ? options.code : typeof code === "string" ? code : "";
  const text = typeof warning === "string" ? warning : warning instanceof Error ? warning.message : "";
  if (warningCode === "DEP0205" || text.includes("stripTypeScriptTypes")) return;
  emitWarning(warning as string, type as string, code as string, ctor as ErrorConstructor);
}) as typeof process.emitWarning;
await register("./register-ts.mjs", pathToFileURL(selfPath).href);

const infra = (await import("./infra/index.js")) as {
  c1PortFactories: Record<string, { kinds(): string[] }>;
  createSecretProvider(env: Record<string, string | undefined>): { allValues(): string[] };
  loadConfig(
    env: Record<string, string | undefined>,
    fileText?: string | null,
  ):
    | {
        ok: true;
        config: {
          api_url: string;
          flags: Record<string, boolean>;
          fixtures_root: string;
          data_dir: string;
          test_trigger_timeout_s?: number;
        };
      }
    | { ok: false; errors: string[] };
};
const control = await import("./control/index.js");
const intake = await import("./intake/index.js");

interface CliWriteStream {
  write(chunk: string, callback?: (err?: Error | null) => void): boolean;
  isTTY?: boolean;
}

const runtimeProcess = process as unknown as {
  cwd(): string;
  stdout: CliWriteStream;
  stderr: CliWriteStream;
  on(event: "SIGINT" | "SIGTERM", listener: () => void): void;
};

// R22-04 (A2 Imp #2): track backpressured stdout/stderr writes and await a bounded drain before
// process.exit so a slow/piped consumer never loses the trailing monitor/kill report lines.
const CLI_STREAM_DRAIN_TIMEOUT_MS = 2_000;
let pendingStreamWrites = 0;
let notifyStreamDrained: (() => void) | null = null;
function trackedWrite(stream: CliWriteStream, chunk: string): void {
  pendingStreamWrites += 1;
  stream.write(chunk, () => {
    pendingStreamWrites -= 1;
    if (pendingStreamWrites === 0) notifyStreamDrained?.();
  });
}
async function drainStreamsBounded(timeoutMs: number): Promise<void> {
  if (pendingStreamWrites === 0) return;
  await Promise.race([
    new Promise<void>((resolve) => {
      notifyStreamDrained = resolve;
    }),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

const sigintCtrl = control.createSigintController({
  exit: (code) => process.exit(code),
  stderr: (chunk) => trackedWrite(runtimeProcess.stderr, chunk),
  interruptedExitCode: control.EXIT_CODES.INTERRUPTED,
  terminatedExitCode: control.EXIT_CODES.INTERRUPTED,
});
runtimeProcess.on("SIGINT", () => {
  sigintCtrl.onSignal("SIGINT");
});
runtimeProcess.on("SIGTERM", () => {
  sigintCtrl.onSignal("SIGTERM");
});

function loadCliC1Config(
  env: Record<string, string | undefined>,
  cwd: string,
  writeStderr: (chunk: string) => void,
):
  | {
      readonly ok: true;
      readonly config: {
        readonly api_url: string;
        readonly flags: Record<string, boolean>;
        readonly fixtures_root: string;
        readonly data_dir: string;
        readonly test_trigger_timeout_s?: number;
      };
    }
  | { readonly ok: false; readonly exitCode: number } {
  // Reuse C1 loadConfig at the CLI composition root (C1-CFG-01, C1-FLAG-01, A1 C5, A2 C6)
  // reading CIMEDIC_CONFIG non-blockingly with O_NOFOLLOW first so FIFOs/symlinks cannot hang.
  let configFileText: string | undefined;
  const rawCfgPath = env["CIMEDIC_CONFIG"];
  if (typeof rawCfgPath === "string" && rawCfgPath.length > 0) {
    const cfgRead = intake.readRegularFileNoFollow(resolve(cwd, rawCfgPath), 1024 * 1024);
    if (!cfgRead.ok) {
      writeStderr("invalid config: config file unreadable\n");
      return { ok: false, exitCode: control.EXIT_CODES.CONFIG_ERROR };
    }
    configFileText = cfgRead.bytes.toString("utf8");
  }
  const cliConfigEnv: Record<string, string | undefined> = {
    ...env,
    DATABASE_URL: env["DATABASE_URL"]?.trim() || "postgres://127.0.0.1/cimedic-cli",
    ...(env["CIMEDIC_LLM_PROVIDER"]?.trim() ? {} : { CIMEDIC_LLM_PROVIDER: "scripted" }),
  };
  // Server-side token length rules belong to the daemon composition root; CLI must still reach
  // the server (or report missing-token auth exit 3) even when a caller passes a short/wrong token.
  delete cliConfigEnv["CIMEDIC_TOKEN_VIEWER"];
  delete cliConfigEnv["CIMEDIC_TOKEN_OPERATOR"];
  delete cliConfigEnv["CIMEDIC_TOKEN_ADMIN"];
  const c1Loaded = infra.loadConfig(cliConfigEnv, configFileText);
  if (!c1Loaded.ok) {
    writeStderr(`invalid config: ${c1Loaded.errors.join("; ")}\n`);
    return { ok: false, exitCode: control.EXIT_CODES.CONFIG_ERROR };
  }
  return { ok: true, config: c1Loaded.config };
}

const cliArgs = process.argv.slice(2);
const firstCmd = cliArgs[0];
if (firstCmd === "trap") {
  const { runTrapCli } = await import("./control/adapters/cli/trap/cli.js");
  const trapArgs = process.argv.slice(3);
  const validateOnly = trapArgs.includes("--validate-only");
  const apiUrl = process.env["CIMEDIC_API_URL"]?.trim() ?? "";
  const tokenOperator = process.env["CIMEDIC_TOKEN_OPERATOR"]?.trim() ?? "";
  const tokenViewer = process.env["CIMEDIC_TOKEN_VIEWER"]?.trim() ?? "";
  let trapExtra: Parameters<typeof runTrapCli>[2];
  if (!validateOnly && trapArgs[0] === "run" && apiUrl.length > 0 && tokenOperator.length > 0 && tokenViewer.length > 0) {
    try {
      const infraLive = await import("./infra/index.js");
      const knownSecrets = infraLive.createSecretProvider(process.env).allValues();
      trapExtra = {
        port: control.createLiveHttpTrapExecutionPort({
          baseUrl: apiUrl,
          token: tokenOperator,
          knownSecrets,
          repoRoot: process.cwd(),
        }),
        knownSecrets,
        baseRepoDir: process.cwd(),
      };
    } catch {
      trapExtra = undefined;
    }
  }
  const result = await runTrapCli(trapArgs, process.env, trapExtra);
  if (result.stdout) trackedWrite(runtimeProcess.stdout, result.stdout);
  if (result.stderr) trackedWrite(runtimeProcess.stderr, result.stderr);
  await drainStreamsBounded(CLI_STREAM_DRAIN_TIMEOUT_MS);
  process.exit(result.exitCode);
}

if (firstCmd === "demo") {
  const { runDemo } = await import("./control/adapters/cli/demo.js");
  const { validatePrivateDataDir } = await import("./control/adapters/cli/safe-path.js");
  const args = process.argv.slice(3);
  let scenario: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--scenario" && args[i + 1]) {
      scenario = args[i + 1];
      i += 1;
    }
  }
  const hasCustomDataDir = typeof process.env["CIMEDIC_DATA_DIR"] === "string" && process.env["CIMEDIC_DATA_DIR"].length > 0;
  const dataDir = resolve(hasCustomDataDir ? process.env["CIMEDIC_DATA_DIR"]! : "./data");
  if (hasCustomDataDir) {
    const privCheck = validatePrivateDataDir(dataDir);
    if (!privCheck.ok) {
      trackedWrite(runtimeProcess.stderr, `${privCheck.error}\n`);
      await drainStreamsBounded(CLI_STREAM_DRAIN_TIMEOUT_MS);
      process.exit(1);
    }
  }
  const tokenOperator = process.env["CIMEDIC_TOKEN_OPERATOR"]?.trim() ?? "";
  const tokenViewer = process.env["CIMEDIC_TOKEN_VIEWER"]?.trim() ?? "";
  let demoPort: NonNullable<Parameters<typeof runDemo>[0]["port"]> | undefined;
  if (tokenOperator.length > 0 && tokenViewer.length > 0) {
    const clientConfig = control.resolveClientCliConfig(process.env, runtimeProcess.cwd(), {
      loadC1Config: infra.loadConfig,
    });
    if (!clientConfig.ok) {
      trackedWrite(runtimeProcess.stderr, `invalid config: ${clientConfig.error}\n`);
      await drainStreamsBounded(CLI_STREAM_DRAIN_TIMEOUT_MS);
      process.exit(control.EXIT_CODES.CONFIG_ERROR);
    }
    const { createLiveDemoPort } = await import("./live-cli-ports.js");
    const infraLive = await import("./infra/index.js");
    const live = await createLiveDemoPort({
      apiUrl: clientConfig.config.api_url,
      tokenOperator,
      tokenViewer,
      knownSecrets: infraLive.createSecretProvider(process.env).allValues(),
      repoRoot: resolve("."),
      ...(typeof process.env["CIMEDIC_FIXTURES_ROOT"] === "string" && process.env["CIMEDIC_FIXTURES_ROOT"].length > 0
        ? { fixturesRoot: process.env["CIMEDIC_FIXTURES_ROOT"] }
        : {}),
    });
    if (live.ok) demoPort = live.port;
  }
  const result = await runDemo({
    dataDir,
    ...(!hasCustomDataDir ? { repoRoot: resolve(".") } : {}),
    ...(scenario ? { scenario } : {}),
    ...(demoPort !== undefined ? { port: demoPort } : {}),
  });
  if (result.stdout) trackedWrite(runtimeProcess.stdout, result.stdout);
  if (result.stderr) trackedWrite(runtimeProcess.stderr, result.stderr);
  await drainStreamsBounded(CLI_STREAM_DRAIN_TIMEOUT_MS);
  process.exit(result.exitCode);
}

const isFactoriesCmd = firstCmd === "factories";
if (isFactoriesCmd && process.env["npm_lifecycle_event"] === "cimedic") {
  for (const [port, factory] of Object.entries(infra.c1PortFactories)) {
    for (const kind of factory.kinds()) {
      trackedWrite(runtimeProcess.stdout, `${port} ${kind}\n`);
    }
  }
  await drainStreamsBounded(CLI_STREAM_DRAIN_TIMEOUT_MS);
  process.exit(control.EXIT_CODES.SUCCESS);
}

const skipStartupConfigLoad =
  !firstCmd || firstCmd === "--help" || firstCmd === "-h" || firstCmd === "help" || isFactoriesCmd;
const isLocalCiCommand = firstCmd === "local-ci";

let startupC1Config:
  | {
      readonly api_url: string;
      readonly flags: Record<string, boolean>;
      readonly fixtures_root: string;
      readonly data_dir: string;
      readonly test_trigger_timeout_s?: number;
    }
  | undefined;
let startupClientConfig:
  | {
      readonly api_url: string;
      readonly data_dir: string;
    }
  | undefined;

if (!skipStartupConfigLoad) {
  if (isLocalCiCommand) {
    const loaded = loadCliC1Config(process.env, runtimeProcess.cwd(), (chunk) => trackedWrite(runtimeProcess.stderr, chunk));
    if (!loaded.ok) {
      await drainStreamsBounded(CLI_STREAM_DRAIN_TIMEOUT_MS);
      process.exit(loaded.exitCode);
    }
    startupC1Config = loaded.config;
  } else {
    // R10-01 / R12-01 (A1 C2 / A2 #1): Client control commands (`kill`, `goal`, `trace`, etc.) validate
    // the full C1 key/flag/testOnly allowlist via `infra.loadConfig` WITHOUT reading server-only
    // `script_path` files on disk so unknown keys exit 78 while missing/FIFO server scripts never block `kill`.
    const clientLoaded = control.resolveClientCliConfig(process.env, runtimeProcess.cwd(), {
      loadC1Config: infra.loadConfig,
    });
    if (!clientLoaded.ok) {
      trackedWrite(runtimeProcess.stderr, `invalid config: ${clientLoaded.error}\n`);
      await drainStreamsBounded(CLI_STREAM_DRAIN_TIMEOUT_MS);
      process.exit(control.EXIT_CODES.CONFIG_ERROR);
    }
    startupClientConfig = clientLoaded.config;
  }
}

const resolvedApiUrl = startupC1Config?.api_url ?? startupClientConfig?.api_url;
const resolvedDataDir = startupClientConfig?.data_dir;

const mainRootFactories: Record<string, { kinds(): string[] }> = { ...infra.c1PortFactories };
if (isFactoriesCmd) {
  const [execution, reasoning] = await Promise.all([
    import("./execution/index.js"),
    import("./reasoning/index.js"),
  ]);
  for (const [name, factory] of Object.entries({ ...execution, ...reasoning })) {
    if (factory && typeof factory === "object" && typeof (factory as { kinds?: unknown }).kinds === "function") {
      mainRootFactories[name] = factory as { kinds(): string[] };
    }
  }
}

const exitCode = await control.runCli(cliArgs, {
  env: process.env,
  cwd: runtimeProcess.cwd(),
  ...(resolvedApiUrl ? { apiUrl: resolvedApiUrl } : {}),
  ...(resolvedDataDir ? { dataDir: resolvedDataDir } : {}),
  ...(skipStartupConfigLoad ? {} : { skipClientConfigValidation: true }),
  io: {
    stdout: (chunk: string) => trackedWrite(runtimeProcess.stdout, chunk),
    stderr: (chunk: string) => trackedWrite(runtimeProcess.stderr, chunk),
    isTTY: runtimeProcess.stdout.isTTY === true,
  },
  compositionRoots: {
    "src/main.ts": mainRootFactories,
    "src/cli-main.ts": {
      ApiClientFactory: control.ApiClientFactory,
      CommandRunnerFactory: intake.CommandRunnerFactory,
    },
  },
  localCiHandler: async (args, ctx) => {
    const c1Loaded = startupC1Config
      ? { ok: true as const, config: startupC1Config }
      : loadCliC1Config(ctx.env, ctx.cwd, (chunk) => ctx.io.stderr(chunk));
    if (!c1Loaded.ok) {
      return c1Loaded.exitCode;
    }
    const localResolved = intake.resolveLocalCiConfig(ctx.env, ctx.cwd);
    if (!localResolved.ok) {
      ctx.io.stderr(`invalid config: ${localResolved.error}\n`);
      return control.EXIT_CODES.CONFIG_ERROR;
    }
    const resolvedConfig = {
      ...localResolved.config,
      sandboxContainer: c1Loaded.config.flags["sandbox.container"] === true,
      ...(c1Loaded.config.test_trigger_timeout_s !== undefined
        ? { testTriggerTimeoutS: c1Loaded.config.test_trigger_timeout_s }
        : {}),
    };

    const token =
      ctx.env["CIMEDIC_TOKEN_OPERATOR"]?.trim() || ctx.env["CIMEDIC_TOKEN_ADMIN"]?.trim() || "";
    sigintCtrl.beginManagedRun();
    try {
      return await intake.runLocalCi(args, {
        repoRoot,
        env: ctx.env,
        cwd: ctx.cwd,
        resolvedConfig,
        knownSecrets: infra.createSecretProvider(ctx.env).allValues(),
        signal: sigintCtrl.signal,
        stdout: (chunk) => ctx.io.stdout(chunk),
        stderr: (chunk) => ctx.io.stderr(chunk),
        submitGoal: async (idempotencyKey, body, signal) => {
          const res = await ctx.getApiClient().submitGoal({ idempotencyKey, body }, token, signal);
          const goalId = String(res.goal["id"] ?? "");
          // R25-05 (A1 #5 / A2 Imp #2): guard the strict Goal ID grammar BEFORE saveLastGoal so a
          // malicious response id can never persist last-goal or flow into runLocalCi stdout.
          if (!control.GOAL_ID_RE.test(goalId)) {
            throw new Error("invalid goal response payload");
          }
          control.saveLastGoal(ctx.dataDir, goalId);
          return { created: res.created, goalId };
        },
        onGoalSubmitted: async (goalId, _created, waitOpts, signal) => {
          if (!waitOpts) return control.EXIT_CODES.SUCCESS;
          const viewTok =
            ctx.env["CIMEDIC_TOKEN_VIEWER"]?.trim() || token;
          return control.waitForGoal(goalId, waitOpts.timeoutSec, viewTok, ctx, signal);
        },
      });
    } finally {
      sigintCtrl.endManagedRun();
    }
  },
});

await drainStreamsBounded(CLI_STREAM_DRAIN_TIMEOUT_MS);
process.exit(exitCode);
