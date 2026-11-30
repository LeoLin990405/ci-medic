// C1-GATE-01..08 runner. Docker is reached only through `deps.exec`.
// Candidate package scripts, Makefile, and gate/** are never spawned on the host.
// Host work is git (hooks disabled), file reads, and this driver's own checks.
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { auditRun, candidateRun, containerUser, HARDEN_FLAGS, networkCreate, NODE_IMAGE, npmConfigArgs, NPM_GLOBAL_CONFIG, NPM_USER_CONFIG, POSTGRES_IMAGE, postgresRun, prepareRun, RESOURCE_FLAGS, runLabel } from "./docker-args.mjs";
import { baselineOf, checkoutDetached, git, gitHost, gitText, lockRunIdentity, mergeReceiptBase, nameStatus, resolveBase, resolveRunBaseline, setHostGitDeadlineMono } from "./git-util.mjs";
import { proveCollected, readRegular, reportToCollected } from "./red-green.mjs";
import { checkGlossary } from "./glossary.mjs";
import { licenseReportProblems } from "./licenses.mjs";
import { checkSecrets } from "./secrets.mjs";
import { doneRecord, sha256 } from "./receipt.mjs";
import { checkScenarioMap, externalNames, readIssuedExternal } from "./scenario.mjs";
import { checkClosedSurface, checkCoreTouch } from "./surface.mjs";
import { reportCountsMatch } from "./report-counts.mjs";
import { treeHashOf } from "./tree-hash.mjs";
import { vitestContainerInheritedFdArgs } from "./inherited-fd-report.mjs";
import { commandBoundPaths } from "./command-bind.mjs";
import { parentPermissionArgs } from "./permission-args.mjs";

const STEPS = [
  "secrets", "lint", "typecheck", "arch", "glossary", "schema", "closed-surface", "core-touch", "deps",
  "test:unit", "test:contract", "test:acceptance", "test:scenario", "test:chaos", "scenario-map", "red-green", "sbom",
];
const SUITES = ["unit", "contract", "acceptance", "scenario", "chaos"];
const NEEDS_PREPARE = new Set([
  "lint", "typecheck", "arch", "schema", "deps",
  "test:unit", "test:contract", "test:acceptance", "test:scenario", "test:chaos",
  "scenario-map", "red-green", "sbom",
]);
const CANDIDATE_STEPS = new Set([
  "lint", "typecheck", "arch", "schema", "deps",
  "test:unit", "test:contract", "test:acceptance", "test:scenario", "test:chaos",
  "red-green", "sbom",
]);
const PIN = /^\d+\.\d+\.\d+([-.][0-9A-Za-z.-]+)?$/;
const MAX_EVIDENCE_BYTES = 32 * 1024 * 1024;
const EVIDENCE_BUDGET_MS = 5000;

function hostExecEnv() {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "/tmp",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
  };
}
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function defaultExec(argv, opts = {}) {
  const timeout = opts.timeoutMs === undefined ? undefined : Math.floor(opts.timeoutMs);
  if (timeout !== undefined && !(timeout > 0)) {
    return {
      status: null, stdout: "", stderr: "timeout",
      error: { message: "timeout", code: "ETIMEDOUT" },
      signal: "SIGKILL", timedOut: true,
    };
  }
  const result = spawnSync(argv[0], argv.slice(1), {
    encoding: "utf8",
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    killSignal: "SIGKILL",
  });
  const timedOut = result.error?.code === "ETIMEDOUT";
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ? { message: result.error.message, code: result.error.code } : undefined,
    signal: result.signal ?? undefined,
    timedOut,
  };
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function firstLine(text, fallback = "docker info failed") {
  const line = String(text ?? "").split("\n").map((row) => row.trim()).find(Boolean);
  return line || fallback;
}

function ulid(ms = Date.now()) {
  let time = "";
  let t = ms;
  for (let i = 0; i < 10; i += 1) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let value = 0n;
  for (const byte of randomBytes(10)) value = (value << 8n) | BigInt(byte);
  let random = "";
  for (let i = 0; i < 16; i += 1) {
    random = CROCKFORD[Number(value & 31n)] + random;
    value >>= 5n;
  }
  return time + random;
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function processStartMs(pid) {
  if (pid === process.pid) {
    const started = Date.now() - process.uptime() * 1000;
    return Number.isFinite(started) ? started : null;
  }
  const result = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 5000 });
  if (result.error || result.status !== 0) return null;
  const parsed = Date.parse(String(result.stdout ?? "").trim());
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 0777 lets container uid 65534 write when chown is not permitted.
 * After a successful chown, 0755 keeps the directory owner-writable and runner-readable.
 */
export function grantContainerWrite(dir) {
  mkdirSync(dir, { recursive: true });
  spawnSync("chmod", ["0777", dir], { encoding: "utf8" });
  const chown = spawnSync("chown", ["65534:65534", dir], { encoding: "utf8" });
  if (chown.status === 0) spawnSync("chmod", ["0755", dir], { encoding: "utf8" });
  return dir;
}

function safeRead(path, root) {
  const started = Date.now();
  try {
    const info = lstatSync(path);
    if (Date.now() - started > EVIDENCE_BUDGET_MS) return null;
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_EVIDENCE_BYTES) return null;
    const fileReal = realpathSync(path);
    const rootReal = realpathSync(root);
    if (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep)) return null;
    if (Date.now() - started > EVIDENCE_BUDGET_MS) return null;
    return readFileSync(path);
  } catch {
    return null;
  }
}

function readCloneText(clone, rel) {
  const bytes = safeRead(join(clone, rel), clone);
  return bytes === null ? null : bytes.toString("utf8");
}

export function makeScratch(exec, prefix = "c1-gate-", cacheRoot) {
  // Real Docker on Darwin only sees /Users. Host /tmp and os.tmpdir() mount empty.
  // A unit-test double never mounts the cache. An audit sandbox can refuse
  // mkdtemp inside ~/Library/Caches even when that directory already exists:
  // mkdir on an existing directory does not throw, so both calls share one try.
  const delegated = typeof exec === "function" && exec !== defaultExec;
  if (!delegated && process.platform === "darwin") {
    const root = typeof cacheRoot === "string" && cacheRoot.length > 0
      ? cacheRoot
      : join(homedir(), "Library", "Caches", "cimedic-gate");
    try {
      mkdirSync(root, { recursive: true });
      return mkdtempSync(join(realpathSync(root), prefix));
    } catch (error) {
      const code = error?.code;
      if (code !== "EPERM" && code !== "EACCES") throw error;
    }
  }
  return mkdtempSync(join(process.env.TMPDIR || tmpdir(), prefix));
}

function emptyNpmConfigs(dir) {
  const userHost = join(dir, "npmrc-user");
  const globalHost = join(dir, "npmrc-global");
  writeFileSync(userHost, "");
  writeFileSync(globalHost, "");
  return { userHost, globalHost };
}

/**
 * @param {string} repo
 * @param {string} sha
 * @param {string[]} args
 * @param {{ exec?: Function, stdout?: { write(s: string): void, fd?: number }, stderr?: { write(s: string): void, fd?: number }, driverDir?: string, kill?: Function, testMode?: boolean }} [deps]
 */
export function executeGate(repo, sha, args, deps = {}) {
  const cap = { out: "", err: "" };
  const stdout = liveWriter(deps.stdout ?? process.stdout, cap, "out");
  const stderr = liveWriter(deps.stderr ?? process.stderr, cap, "err");
  const exec = deps.exec ?? defaultExec;
  // The audited driver is the file that is executing by default. A test may
  // point at an extracted archive; production never supplies this dependency.
  const driverDir = typeof deps.driverDir === "string" && deps.driverDir.length > 0
    ? resolve(deps.driverDir)
    : dirname(fileURLToPath(import.meta.url));
  const auditedTools = resolve(driverDir, "../tools");
  const runnerArg = option(args, "--runner");
  let runner = runnerArg ?? resolve(driverDir, "../..");
  let ownedRunner = "";
  const selfCheck = args.includes("--self-check");
  const done = (code) => ({ code, stdout: cap.out, stderr: cap.err });
  if (process.env.GATE_INTERNAL_TEST_MODE === "1" || args.includes("--test-mode") || args.includes("--test-fault")) {
    stderr.write("test-mode refused\n");
    return done(1);
  }
  const testMode = deps.testMode === true;
  const fault = testMode && typeof deps.testFault === "string" ? deps.testFault : "";
  const bootstrap = option(args, "--bootstrap-tree");
  const timeoutSec = option(args, "--step-timeout-s");
  const gitleaksBin = option(args, "--gitleaks") ?? "gitleaks";
  const gitleaksDigests = deps.gitleaksDigests instanceof Set ? deps.gitleaksDigests : GITLEAKS_DIGESTS;
  const releaseOwned = () => {
    if (!ownedRunner) return;
    const dir = ownedRunner;
    ownedRunner = "";
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* owned scratch only */ }
  };
  const refuse = (message) => {
    stderr.write(`${message}\n`);
    releaseOwned();
    return done(1);
  };

  if (bootstrap) {
    // Bootstrap uses a fresh `git archive` extraction, never a working tree.
    // A checkout must not bootstrap itself: the process would audit the same
    // tree it was loaded from. The initial-merge `main` exception below is
    // unchanged, because an unpacked archive can still be used for it.
    if (!unpackedDriver(driverDir)) return refuse("bootstrap driver not audited");
    if (sameCheckout(driverDir, repo)) return refuse("bootstrap driver not audited");
    const mainCommit = git(repo, ["rev-parse", "--verify", "main"]);
    const onMain = mainCommit.status === 0 && (mainCommit.stdout ?? "").trim() === sha;
    if (!onMain && !mainLacksDriver(repo)) return refuse("bootstrap driver not audited");
    const actual = treeHashOf(driverDir);
    const toolsTree = treeHashOf(auditedTools);
    if (actual !== bootstrap || !toolsTree) return refuse("bootstrap driver not audited");
    const driverAt = git(repo, ["rev-parse", `${sha}:gate/driver`]);
    const toolsAt = git(repo, ["rev-parse", `${sha}:gate/tools`]);
    const driverHash = driverAt.status === 0 ? driverAt.stdout.trim() : "";
    const toolsHash = toolsAt.status === 0 ? toolsAt.stdout.trim() : "";
    if (!/^[0-9a-f]{40}$/.test(driverHash) || !/^[0-9a-f]{40}$/.test(toolsHash)) {
      return refuse("bootstrap driver not audited");
    }
    if (driverHash !== actual || toolsHash !== toolsTree) {
      return refuse("bootstrap driver not audited");
    }
  }
  const status = git(repo, ["status", "--porcelain", "-z"]);
  if (status.status !== 0 || (status.stdout ?? "").trim() !== "") return refuse("dirty working tree");
  if (!bootstrap && !selfCheck && sameCheckout(driverDir, repo)) return refuse("formal runner is the candidate checkout");
  if (fault === "image-missing") return refuse("isolation unavailable: test fault image-missing");
  if (selfCheck) {
    // A self-check stays off the executing repo and off an intact formal
    // runner. The refusal comes before any write and before a test-only
    // host-path exposure, so a production self-check cannot reach `<runner>/runs/`.
    if (!runnerArg) {
      runner = mkdtempSync(join(tmpdir(), "c1-self-"));
      ownedRunner = runner;
    } else if (runnerIntact(runner)) {
      return refuse("self-check cannot target formal runner");
    }
  }
  // Fault injection is a test-entrypoint behaviour only.
  if (testMode && fault === "selfcheck-write-runner-done") {
    mkdirSync(join(runner, "runs"), { recursive: true });
    writeFileSync(join(runner, "runs", `${ulid()}.done`), "self-check\n");
  }
  let toolsDir = join(runner, "gate/tools");
  let toolsTemp = null;
  const dropTools = () => {
    if (!toolsTemp) return;
    rmSync(toolsTemp, { recursive: true, force: true });
    toolsTemp = null;
  };
  let lockDrift = false;
  let toolsCleanupFailed = false;
  let toolsCleanupNote = "";
  let toolsHeld = "";
  const runId = ulid();
  // Birth time is the live process start. A fault may age resource metadata, but
  // it must not rewrite this birth: a live pid whose birth still matches is not
  // a reused pid and must not be reaped (C1-GATE-07a [live-old]).
  const startedAt = new Date(Date.now() - process.uptime() * 1000);
  const recordPid = () => {
    mkdirSync(join(runner, "runs"), { recursive: true });
    writeFileSync(join(runner, "runs", `${runId}.pid`), `${process.pid} ${startedAt.toISOString()}\n`);
    if (fault === "backdate-resources") {
      const aged = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
      writeFileSync(join(runner, "runs", `${runId}.resources-age`), `${aged}\n`);
    }
  };

  const imagesReady = () => {
    const info = exec(["docker", "info"], { env: hostExecEnv(), timeoutMs: 15_000 });
    if (info.error || info.status !== 0) {
      return `isolation unavailable: ${firstLine(info.stderr || info.stdout || info.error?.message)}`;
    }
    for (const image of [NODE_IMAGE, POSTGRES_IMAGE]) {
      const inspect = exec(["docker", "image", "inspect", "--format", "{{.Id}}", image], { env: hostExecEnv(), timeoutMs: 15_000 });
      if (inspect.error || inspect.status !== 0) {
        return `isolation unavailable: ${firstLine(inspect.stderr || inspect.stdout || inspect.error?.message || "image missing")}`;
      }
    }
    return "";
  };
  const takeTools = (prepared) => {
    if (!prepared?.dir) return "gate tools unverified";
    toolsTemp = prepared.dir;
    toolsDir = prepared.dir;
    if (prepared.cleanupFailed) {
      toolsCleanupFailed = true;
      toolsCleanupNote = prepared.note || "tools cleanup failed";
      toolsHeld = prepared.held || "";
    }
    return "";
  };

  // The runner binding owns no state, so it runs before the pid file.
  if (!selfCheck && !bootstrap && !runnerIntact(runner)) return refuse("runner integrity check failed");

  if (!selfCheck && !bootstrap) {
    // Formal runs only. Self-check and bootstrap stay unbound. The process
    // that is executing, the mounted runner tree, and HEAD:gate/driver must match.
    const mounted = join(runner, "gate/driver");
    const executing = treeHashOf(driverDir);
    const recorded = git(runner, ["rev-parse", "HEAD:gate/driver"]);
    const head = recorded.status === 0 ? recorded.stdout.trim() : "";
    if (!executing || !/^[0-9a-f]{40}$/.test(head) || executing !== head || treeHashOf(mounted) !== head) {
      return refuse("runner driver tree mismatch");
    }
    lockDrift = packageLockDrift(repo, sha);
  }

  // Baseline resolution owns no state either. It runs before the pid file, the
  // scratch directories, and the tool install, so an unresolved base leaves
  // nothing behind. The value it returns is the one spec baseline of the run:
  // the closed-surface diff, the red-green N/R, and the receipt header use it.
  let identity;
  let receiptBaseSha = "";
  try {
    identity = lockRunIdentity(repo, sha, selfCheck || bootstrap ? undefined : runner);
    receiptBaseSha = mergeReceiptBase(repo, identity.commitSha, identity.trustedBaseSha);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : "base unresolved");
  }
  const commitSha = identity.commitSha;
  const trustedBaseSha = identity.trustedBaseSha;

  if (bootstrap) {
    recordPid();
    // Image presence is checked before the tool install, and the install uses --pull=never.
    const missing = imagesReady();
    if (missing) return refuse(missing);
    const problem = takeTools(prepareTools(runner, exec, runId, auditedTools));
    if (problem) return refuse(problem);
  } else if (!selfCheck) {
    recordPid();
    // Drift is visible from git show. Do not install tools, and do not docker run, to report it.
    if (!lockDrift) {
      const problem = takeTools(prepareTools(runner, exec, runId));
      if (problem) return refuse(problem);
    }
  } else {
    recordPid();
  }

  // Lockfile drift is visible with git show. Do not start containers to
  // report it, and do not call a missing daemon a prepare failure.
  // Bootstrap already inspected the local images before the tool install.
  const hostDriftOnly = lockDrift && !toolsTemp;
  if (!hostDriftOnly && !bootstrap) {
    const missing = imagesReady();
    if (missing) {
      dropTools();
      return refuse(missing);
    }
  }

  const reapedResult = hostDriftOnly ? { lines: [], failed: false } : reapStale(runner, exec, runId);
  const reaped = toolsCleanupNote ? [toolsCleanupNote, ...reapedResult.lines] : reapedResult.lines;

  const scratch = makeScratch(exec, "c1-gate-");
  const npmConfigs = emptyNpmConfigs(scratch);
  let cleaned = false;
  const clone = join(scratch, "clone");
  const reports = join(scratch, "reports");
  const gateRo = join(scratch, "reports-gate");
  mkdirSync(reports, { recursive: true });
  mkdirSync(gateRo, { recursive: true });
  const resources = { network: "", postgres: "", containers: [] };
  const dbPassword = randomBytes(18).toString("base64url");
  let dbUrl = "";
  const steps = [];
  let prepareFailed = false;
  let prepareNote = "";
  let heldName = toolsHeld;
  if (toolsHeld) resources.containers.push(toolsHeld);

  try {
    const cloned = gitHost(["clone", "--no-local", "--config", "core.hooksPath=/dev/null", repo, clone]);
    if (cloned.status !== 0) return refuse((cloned.stderr || "git clone failed").trim());
    const checked = gitHost(["-C", clone, "checkout", "--detach", commitSha]);
    if (checked.status !== 0) return refuse((checked.stderr || "git checkout failed").trim());

    const secretsDeadline = Date.now() + stepTimeout("secrets", timeoutSec);
    steps.push(runSecrets(exec, gitleaksBin, clone, secretsDeadline, { digests: gitleaksDigests }));
    const untrusted = lockDrift ? false : untrustedResolved(clone);
    if (lockDrift) {
      prepareFailed = true;
      prepareNote = "prepare failed: lockfile drift";
    } else if (untrusted) {
      prepareFailed = true;
      prepareNote = "prepare failed: untrusted resolved url";
    } else if (shrinkwrapPresent(clone)) {
      prepareFailed = true;
      prepareNote = "prepare failed: npm-shrinkwrap.json";
    } else if (heldName) {
      stdout.write("not-run(isolation-held)\n");
    } else {
      const prepName = containerName(runId, "prepare");
      const prepareDeadline = nowMs() + stepTimeout("prepare", timeoutSec);
      const prep = runContainer(exec, prepareRun(prepName, runId, clone, npmConfigs), prepName, Math.max(0, prepareDeadline - nowMs()), prepareDeadline);
      retainContainer(resources, prepName, prep);
      if (prep.held) {
        heldName = heldName || prep.held;
        if (!resources.containers.includes(prep.held)) resources.containers.push(prep.held);
      }
      if (prep.timedOut || prep.status !== 0) {
        prepareFailed = true;
        prepareNote = "prepare failed";
      }
    }

    if (!prepareFailed && !heldName) {
      spawnSync("chmod", ["-R", "a+rX", clone], { encoding: "utf8" });
      resources.network = `c1net-${runId.toLowerCase()}`;
      resources.postgres = `c1pg-${runId.toLowerCase()}`;
      const created = exec(networkCreate(resources.network, runId), { env: hostExecEnv(), timeoutMs: 30_000 });
      if (created.status !== 0) {
        cleanupResources(exec, resources, fault, nowMs() + 15_000);
        cleaned = true;
        return refuse(`isolation unavailable: ${firstLine(created.stderr || created.stdout || "network create failed")}`);
      }
      const pg = exec(postgresRun(resources.postgres, runId, resources.network, dbPassword), { env: hostExecEnv(), timeoutMs: 30_000 });
      if (pg.status !== 0) {
        cleanupResources(exec, resources, fault, nowMs() + 15_000);
        cleaned = true;
        return refuse(`isolation unavailable: ${firstLine(pg.stderr || pg.stdout || "postgres create failed")}`);
      }
      dbUrl = `postgresql://gate:${dbPassword}@${resources.postgres}:5432/gate`;
    }

    const suiteReports = [];
    const evidence = { sbomPath: "", sbomRoot: "" };
    for (const step of STEPS) {
      if (step === "secrets") continue;
      if (prepareFailed && NEEDS_PREPARE.has(step)) {
        steps.push({ step, status: "not-run(prepare-failed)", command: step, output: prepareNote, exit: null, started: new Date(), finished: new Date() });
        continue;
      }
      if (heldName && CANDIDATE_STEPS.has(step)) {
        steps.push({
          step, status: "not-run(isolation-held)", command: step, output: `isolation held: ${heldName}`,
          exit: null, started: new Date(), finished: new Date(),
        });
        continue;
      }
      if (step === "closed-surface") stdout.write("closed-surface\n");
      const row = runStep({
        step, exec, clone, sha: commitSha, base: receiptBaseSha, repo, runner, driverDir, runId, reports, gateRo, resources, dbUrl, dbPassword,
        timeoutSec, fault, suiteReports, toolsDir, expose: testMode && args.includes("--test-expose-host-path"),
        scratch, evidence, selfCheck, npmConfigs, bootstrap, testMode,
      });
      steps.push(row);
      if (row.held) {
        heldName = row.held;
        if (!resources.containers.includes(row.held)) resources.containers.push(row.held);
        try { writeFileSync(join(runner, "runs", `${runId}.held`), `${row.held}\n`); } catch { /* recovery marker is best-effort */ }
      }
    }

    const cleanup = cleanupResources(exec, resources, fault, nowMs() + 15_000);
    cleaned = true;
    const surface = surfaceDiff(repo, commitSha, receiptBaseSha);
    const approved = option(args, "--approve-surface");
    const surfaceFail = surface.changed && approved !== surface.hash && !selfCheck;
    const stepFail = steps.some((row) => row.step !== "core-touch" && row.status !== "pass" && row.status !== "warn");
    const failed = stepFail || surfaceFail || prepareFailed || cleanup.failed || reapedResult.failed || toolsCleanupFailed || Boolean(heldName) || fault === "receipt-scan-hit";
    const verdict = failed ? "FAIL" : "PASS";
    const ending = selfCheck ? "self-check" : "complete";
    const driverTree = runnerTree(runner, driverDir);
    const text = renderReceipt({
      sha: commitSha, base: receiptBaseSha, runId, driverTree, started: new Date(), selfCheck, surface, approved,
      steps, reaped, cleanup: cleanup.lines, prepareNote, verdict, ending, secrets: [dbUrl, dbPassword],
      mode: testMode ? "test-entry" : "",
    });
    const scanned = fault === "receipt-scan-hit" ? plantScan(text) : text;
    const redacted = redact(scanned, [dbUrl, dbPassword]);
    const sbom = readSbom(evidence);
    const scan = scannerState(steps);
    // An unverified scanner must not read the receipt or the SBOM, and its raw
    // candidate output must not be published. The fixed-field summary still is.
    if (!(scan.version && scan.history && scan.worktree)) {
      const summary = redact(renderReceipt({
        sha: commitSha, base: receiptBaseSha, runId, driverTree, started: new Date(), selfCheck, surface, approved,
        steps, reaped, cleanup: cleanup.lines, prepareNote, verdict, ending, secrets: [dbUrl, dbPassword],
        stripOutput: true, scannerNote: true, mode: testMode ? "test-entry" : "",
      }), [dbUrl, dbPassword]);
      if (publishSummary(runner, repo, commitSha, runId, summary) === false) return done(1);
      if (cleanup.failed) return done(1);
      return done(1);
    }
    const receiptDigests = gitleaksDigests instanceof Set ? gitleaksDigests : GITLEAKS_DIGESTS;
    const receiptPin = materializePinnedGitleaks(gitleaksBin, receiptDigests, scratch);
    const receiptOpts = receiptPin.error
      ? { digests: gitleaksDigests }
      : { digests: gitleaksDigests, pinned: receiptPin };
    const sbomLeak = scanHit(sbom) || receiptScanHit(exec, gitleaksBin, sbom, scratch, receiptOpts);
    if (fault === "receipt-scan-hit" || scanHit(redacted) || receiptScanHit(exec, gitleaksBin, redacted, scratch, receiptOpts) || sbomLeak) {
      const dir = join(runner, "quarantine");
      mkdirSync(dir, { recursive: true });
      const quarantined = failedVerdict(redacted, commitSha, ending);
      writeFileSync(join(dir, `${runId}.txt`), quarantined.endsWith("\n") ? quarantined : `${quarantined}\n`);
      return done(1);
    }
    if (publish(runner, repo, commitSha, runId, redacted, sbom, deps, fault) === false) return done(1);
    if (cleanup.failed) return done(1);
    return done(failed ? 1 : 0);
  } finally {
    if (!toolsHeld) dropTools();
    if (!cleaned) cleanupResources(exec, resources, fault, nowMs() + 15_000);
    if (!heldName) rmSync(scratch, { recursive: true, force: true });
    if (ownedRunner) releaseOwned();
    else {
      const pidPath = join(runner, "runs", `${runId}.pid`);
      if (existsSync(pidPath) && !fault) {
        try { rmSync(pidPath, { force: true }); } catch { /* a refused self-check write is not this file */ }
      }
    }
  }
}

/** Monotonic clock. A wall-clock adjustment cannot extend a step deadline. */
function nowMs() {
  return performance.now();
}

function runStep(ctx) {
  const started = new Date();
  const budget = stepTimeout(ctx.step, ctx.timeoutSec);
  ctx.startedMs = nowMs();
  ctx.deadlineMs = ctx.startedMs + (budget <= HANG_CAP_MS ? HANG_CAP_MS : budget);
  setHostGitDeadlineMono(ctx.deadlineMs);
  try {
    return dispatchStep(ctx, started);
  } finally {
    setHostGitDeadlineMono(0);
  }
}

function dispatchStep(ctx, started) {
  const { step } = ctx;
  if (step === "lint") return containerStep(ctx, started, "npx --no-install eslint --max-warnings 0 .", ["npx", "--no-install", "eslint", "--max-warnings", "0", "."]);
  if (step === "typecheck") return typecheckStep(ctx, started);
  if (step === "arch") return containerStep(ctx, started, "npx --no-install depcruise --config .dependency-cruiser.cjs src", ["npx", "--no-install", "depcruise", "--config", ".dependency-cruiser.cjs", "src"]);
  if (step === "glossary") return hostStep(ctx, started, "glossary", () => checkGlossary(ctx.clone));
  if (step === "schema") {
    const base = typeof ctx.base === "string" && /^[0-9a-f]{40}$/.test(ctx.base) ? ctx.base : resolveBase(ctx.repo, ctx.sha);
    return driverStep(ctx, started, "schema", ["node", "/opt/gate/index.mjs", "schema", "--repo", "/work", "--sha", ctx.sha, "--base", base]);
  }
  if (step === "closed-surface") return hostStep(ctx, started, "closed-surface", () => checkClosedSurface(ctx.clone, ctx.sha, ctx.base));
  if (step === "core-touch") return coreStep(ctx, started);
  if (step === "deps") return depsStep(ctx, started);
  if (step.startsWith("test:")) return testStep(ctx, started, step.slice("test:".length));
  if (step === "scenario-map") return scenarioStep(ctx, started);
  if (step === "red-green") return redGreenStep(ctx, started);
  if (step === "sbom") return sbomStep(ctx, started);
  return { step, status: "fail", command: step, output: "unknown step", exit: 1, started, finished: new Date() };
}

function containerStep(ctx, started, command, inner) {
  const outDir = stepOutput(ctx);
  const name = containerName(ctx.runId, ctx.step);
  const result = runContainer(ctx.exec, candidateRun({
    name, runId: ctx.runId, network: ctx.resources.network, mounts: workMounts(ctx, outDir), command: inner, env: candidateEnv(ctx),
  }), name, workBudget(ctx), ctx.deadlineMs);
  retainContainer(ctx.resources, name, result);
  return finishContainer(ctx.step, command, result, started);
}

function typecheckStep(ctx, started) {
  const flags = tsconfigFlags(ctx.clone);
  const ran = containerStep(ctx, started, "npx --no-install tsc --noEmit -p tsconfig.json", ["npx", "--no-install", "tsc", "--noEmit", "-p", "tsconfig.json"]);
  if (!flags.ok) {
    ran.status = "fail";
    ran.output = `${flags.message}\n${ran.output}`;
    ran.exit = ran.exit || 1;
  }
  return ran;
}

function stageCommit(repo, sha, dest) {
  return checkoutDetached(repo, sha, dest);
}

function overlayAcceptance(from, raw, stage) {
  // The raw checkout can contain an ancestor symlink. Never rm or copy through it.
  // Bytes land only in `stage`, a directory this function creates.
  if (!isRealDir(from) || !isRealDir(raw) || pathExists(stage)) return false;
  for (const rel of ["tests", "tests/acceptance", "tests/helpers"]) {
    const kind = classifyPath(raw, rel);
    if (kind === "symlink" || kind === "file" || kind === "other") return false;
  }
  for (const rel of ["tests/acceptance", "tests/helpers"]) {
    const kind = classifyPath(from, rel);
    if (kind === "symlink" || kind === "file" || kind === "other") return false;
    if (kind === "dir" && !treeIsRegular(join(from, rel))) return false;
  }
  mkdirSync(stage);
  if (!copyCheckout(raw, stage, "")) return false;
  for (const rel of ["tests/acceptance", "tests/helpers"]) {
    if (!plantOverlay(from, stage, rel)) return false;
  }
  return chmodNoFollow(stage);
}

function pathExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isRealDir(path) {
  try {
    const info = lstatSync(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

/** lstat each segment. A symlink is reported without opening its target. */
function classifyPath(root, rel) {
  if (!isRealDir(root)) return "other";
  let current = root;
  const parts = rel.split("/").filter(Boolean);
  for (let index = 0; index < parts.length; index += 1) {
    const segment = parts[index];
    if (segment === "." || segment === "..") return "other";
    const next = join(current, segment);
    let info;
    try { info = lstatSync(next); } catch (error) {
      return error?.code === "ENOENT" ? "missing" : "other";
    }
    if (info.isSymbolicLink()) return "symlink";
    if (info.isDirectory()) {
      current = next;
      continue;
    }
    if (index === parts.length - 1 && info.isFile()) return "file";
    return "other";
  }
  return "dir";
}

function treeIsRegular(path) {
  let info;
  try { info = lstatSync(path); } catch { return false; }
  if (info.isSymbolicLink()) return false;
  if (info.isDirectory()) {
    for (const name of readdirSync(path)) {
      if (!treeIsRegular(join(path, name))) return false;
    }
    return true;
  }
  return info.isFile();
}

function copyCheckout(from, to, rel) {
  let info;
  try { info = lstatSync(from); } catch { return false; }
  if (info.isSymbolicLink()) {
    if (rel === "tests" || rel.startsWith("tests/")) return false;
    symlinkSync(readlinkSync(from), to);
    return true;
  }
  if (info.isDirectory()) {
    if (rel !== "") mkdirSync(to);
    for (const name of readdirSync(from)) {
      const child = rel ? `${rel}/${name}` : name;
      if (child === "tests/acceptance" || child === "tests/helpers") continue;
      if (!copyCheckout(join(from, name), join(to, name), child)) return false;
    }
    return true;
  }
  if (info.isFile()) {
    copyFileSync(from, to);
    return true;
  }
  return false;
}

function plantOverlay(from, stage, rel) {
  const kind = classifyPath(from, rel);
  if (kind === "missing") return true;
  if (kind !== "dir") return false;
  const parent = rel.slice(0, rel.lastIndexOf("/"));
  if (!ensureRealDir(stage, parent)) return false;
  return copyRegularTree(join(from, rel), join(stage, rel));
}

function ensureRealDir(stage, rel) {
  if (!isRealDir(stage)) return false;
  let current = stage;
  for (const segment of rel.split("/").filter(Boolean)) {
    if (segment === "." || segment === "..") return false;
    const next = join(current, segment);
    let info = null;
    try { info = lstatSync(next); } catch { info = null; }
    if (!info) mkdirSync(next);
    else if (info.isSymbolicLink() || !info.isDirectory()) return false;
    current = next;
  }
  const rootReal = realpathSync(stage);
  const destReal = realpathSync(current);
  return destReal === rootReal || destReal.startsWith(`${rootReal}${sep}`);
}

function copyRegularTree(from, to) {
  let info;
  try { info = lstatSync(from); } catch { return false; }
  if (info.isSymbolicLink() || !info.isDirectory()) return false;
  mkdirSync(to);
  for (const name of readdirSync(from)) {
    const source = join(from, name);
    const dest = join(to, name);
    let child;
    try { child = lstatSync(source); } catch { return false; }
    if (child.isSymbolicLink()) return false;
    if (child.isDirectory()) {
      if (!copyRegularTree(source, dest)) return false;
    } else if (child.isFile()) copyFileSync(source, dest);
    else return false;
  }
  return true;
}

function chmodNoFollow(path) {
  let info;
  try { info = lstatSync(path); } catch { return false; }
  if (info.isSymbolicLink()) return true;
  const extra = info.isDirectory() || (info.mode & 0o111) ? 0o555 : 0o444;
  try { chmodSync(path, info.mode | extra); } catch { return false; }
  if (!info.isDirectory()) return info.isFile();
  for (const name of readdirSync(path)) {
    if (!chmodNoFollow(join(path, name))) return false;
  }
  return true;
}

function runnerModuleDir(runner) {
  const modules = join(runner, "node_modules");
  // The pinned entry the driver actually loads, not just a package directory.
  return existsSync(join(modules, "vitest", "vitest.mjs")) ? modules : "";
}

/**
 * The locked Vitest tree a formal run must use. An ordinary formal run reads
 * the runner's own install; a bootstrap run has no runner install and uses the
 * clone the prepare step installed from the pinned lockfile. A self-check is
 * not evidence. Anything else is a refusal, never a silent fallback to an
 * unverified candidate install tree.
 */
function lockedRunnerModules(ctx) {
  const runner = runnerModuleDir(ctx.runner);
  if (runner) return runner;
  return ctx.selfCheck || ctx.bootstrap ? "" : null;
}

function tupleLayout(driverDir, modules) {
  const vitest = modules === "/opt/gate-runner-modules"
    ? "/opt/gate-runner-modules/vitest/dist/index.js"
    : modules === "/modules"
      ? "/modules/vitest/dist/index.js"
      : "/work/node_modules/vitest/dist/index.js";
  return {
    mounts: [`${resolve(driverDir, "../tools")}:/opt/tools:ro`, `${driverDir}:/opt/driver:ro`],
    env: {
      GATE_TUPLE_WRAP: "/opt/tools/tuple-vitest-wrap.mjs",
      GATE_VITEST_RESOLVE: vitest,
    },
  };
}

/**
 * A directory, not a single file: the wrapper has to remove the key before it
 * starts the child, and Linux refuses to unlink a bind-mounted file.
 * chown to the container uid must succeed; world-writable fallbacks are refused.
 * @param {string} dir
 * @param {string} label
 * @param {(path: string) => { status: number }} [chownFn]
 * @returns {{ dir: string, key: Buffer } | { error: string }}
 */
export function mintRunKey(dir, label, chownFn) {
  const keyDir = mkdtempSync(join(dir, `run-key-${String(label).replace(/[^A-Za-z0-9_.-]/g, "-")}-`));
  const path = join(keyDir, "run.key");
  const key = randomBytes(32);
  writeFileSync(path, key, { mode: 0o600 });
  chmodSync(keyDir, 0o700);
  // An injected chownFn is a hard ownership probe: refusal fails closed and
  // never widens modes to 0666/0777. The default chown targets 65534, but
  // containerUser() runs the container as the runner uid:gid, so the 0600 key
  // is normally readable. If ownership cannot be retargeted the key stays
  // runner-owned 0600/0700; a container that really runs as another uid then
  // fails report collection rather than receiving a world-writable key.
  if (typeof chownFn === "function") {
    if (chownFn(path)?.status !== 0 || chownFn(keyDir)?.status !== 0) {
      rmSync(keyDir, { recursive: true, force: true });
      return { error: "run key ownership refused" };
    }
    return { dir: keyDir, key };
  }
  const chown = spawnSync("chown", ["65534:65534", path], { encoding: "utf8" });
  if (chown.status === 0) {
    spawnSync("chown", ["65534:65534", keyDir], { encoding: "utf8" });
  }
  return { dir: keyDir, key };
}

/**
 * Docker `-v` right-hand mount strings for formal red-green role containers.
 * When child-process is allowed, the report dir is not mounted at `/report`.
 * @param {{ workDir: string, reportDir: string, driverDir: string, keyDir: string, runnerModules?: string, productModules?: string, allowChildProcess?: boolean }} input
 * @returns {string[]}
 */
export function redGreenMountArgs({ workDir, reportDir, driverDir, keyDir, runnerModules, productModules, allowChildProcess }) {
  const mounts = [
    `${workDir}:/work:ro`,
    allowChildProcess ? `${reportDir}:/opt/gate-envelope` : `${reportDir}:/report`,
    `${driverDir}:/opt/gate:ro`,
    `${keyDir}:/opt/gate-run-keys`,
  ];
  if (runnerModules) mounts.push(`${runnerModules}:/opt/gate-runner-modules:ro`);
  if (productModules) mounts.push(`${productModules}:/work/node_modules:ro`);
  return mounts;
}

function productModulesAt(root) {
  const path = join(root, "node_modules");
  try {
    const info = lstatSync(path);
    if (!info.isSymbolicLink() && info.isDirectory()) return path;
  } catch { /* absent */ }
  return "";
}

function openSignedReport(bytes, key) {
  if (!bytes || !key) return null;
  let parsed;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { return null; }
  const report = parsed?.report;
  const hmac = parsed?.hmac;
  if (!report || typeof report !== "object" || typeof hmac !== "string") return null;
  const expected = createHmac("sha256", key).update(JSON.stringify(report)).digest("hex");
  const left = Buffer.from(hmac);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  return report;
}

function redGreenLaunch(ctx, name, workDir, reportDir, reportName, mountModules, skipPattern, excludedNames = []) {
  // Unit doubles never enter a 65534 container; a no-op owner keeps 0600/0700
  // without the world-writable fallback the auditors rejected.
  const minted = mintRunKey(ctx.scratch, reportName, ctx.testMode ? () => ({ status: 0 }) : undefined);
  if ("error" in minted) return { refused: minted.error };
  const runnerModules = lockedRunnerModules(ctx);
  if (runnerModules === null) return { refused: "locked runner vitest missing" };
  // parentPermissionArgs includes --allow-child-process; keep /report off the mount list.
  const allowChildProcess = true;
  const productModules = productModulesAt(ctx.clone) || undefined;
  const mounts = redGreenMountArgs({
    workDir,
    reportDir,
    driverDir: ctx.driverDir,
    keyDir: minted.dir,
    runnerModules: runnerModules || undefined,
    productModules,
    allowChildProcess,
  });
  if (ctx.toolsDir) mounts.push(`${ctx.toolsDir}:/opt/gate-tools:ro`);
  let modules = "/work/node_modules";
  if (runnerModules) {
    modules = "/opt/gate-runner-modules";
  } else if (mountModules) {
    mounts.push(`${join(ctx.clone, "node_modules")}:/modules:ro`);
    modules = "/modules";
  }
  const acceptance = listTests(workDir, "acceptance");
  const layout = tupleLayout(ctx.driverDir, modules);
  mounts.push(...layout.mounts);
  const child = [
    "node", ...parentPermissionArgs(), "/opt/gate/red-green-run.mjs",
    "--root", "/work",
    "--report", "/dev/fd/3",
    "--modules", modules,
  ];
  if (skipPattern) child.push("--testNamePattern", skipPattern);
  if (excludedNames.length > 0) child.push("--exclude-tuples", JSON.stringify(excludedNames.map((item) => ({ scenario: item }))));
  child.push(...acceptance);
  const envelope = allowChildProcess ? `/opt/gate-envelope/${reportName}` : `/report/${reportName}`;
  const argv = candidateRun({
    name,
    runId: ctx.runId,
    network: "none",
    mounts,
    command: [
      "node", "/opt/gate/trusted-vitest.mjs",
      "--report", envelope,
      "--",
      ...child,
    ],
    env: {
      TMPDIR: "/tmp",
      GATE_OFFLINE: "1",
      GATE_REPORT_FD: "3",
      GATE_RUN_KEY_DIR: "/opt/gate-run-keys",
      GATE_ENVELOPE: envelope,
      ...layout.env,
    },
  });
  const result = runContainer(ctx.exec, argv, name, workBudget(ctx), ctx.deadlineMs);
  if (containerReleased(result)) dropContainer(ctx.resources, name);
  else keepContainer(ctx.resources, name);
  return { result, key: minted.key };
}

function redGreenFail(output, started, held = "") {
  return {
    step: "red-green", status: "fail", command: "red-green", output,
    exit: 1, started, finished: new Date(), ...(held ? { held } : {}),
  };
}

function roleEvidenceProblem(dir, result, report) {
  if (!result || result.timedOut || result.signal || result.status === null || result.status === undefined) {
    return "red-green role terminated";
  }
  const files = listTests(dir, "acceptance");
  if (!report || !sameFiles(files, report)) return "collected set differs from driver listing";
  if (!reportCountsMatch(report)) return "count mismatch";
  return "";
}

function redGreenStep(ctx, started) {
  // The base is the one the run locked, never a value derived from where the
  // candidate worktree happens to point.
  let base = "";
  if (typeof ctx.base === "string" && /^[0-9a-f]{40}$/.test(ctx.base)) base = ctx.base;
  else {
    try { base = String(resolveBase(ctx.repo, ctx.sha) ?? ""); } catch { base = ""; }
  }
  const baseValid = /^[0-9a-f]{40}$/.test(base);
  // Self-check and formal runs both need a real base. An empty container is not evidence.
  if (!baseValid) return redGreenFail("base unresolved", started);
  // Assertion collection runs inside the trusted boundary. A formal run whose
  // locked runner Vitest tree is missing is refused, never resolved from the
  // candidate install tree.
  if (lockedRunnerModules(ctx) === null) return redGreenFail("locked runner vitest missing", started);
  const red = resolveRunBaseline(ctx.repo, ctx.sha, base);
  const roles = [
    { role: "s", roleKey: "S", sha: ctx.sha, dir: "", mountModules: true, overlay: false },
    { role: "b", roleKey: "base", sha: base, dir: "", mountModules: true, overlay: false },
    { role: "r", roleKey: "R", sha: red, dir: "", mountModules: true, overlay: true },
  ];
  const runs = [];
  let sDir = "";
  let skipPattern = "";
  let excludedNames = [];
  for (const role of roles) {
    if (remainingMs(ctx) <= 0) return redGreenFail("timeout", started);
    let dir = role.dir;
    if (!dir) {
      if (role.overlay) {
        const raw = join(ctx.scratch, `rg-${role.role}-raw`);
        if (!stageCommit(ctx.repo, role.sha, raw)) return redGreenFail("red-green tree", started);
        dir = join(ctx.scratch, `rg-${role.role}`);
        if (!overlayAcceptance(sDir, raw, dir)) return redGreenFail("red-green tree", started);
      } else {
        dir = join(ctx.scratch, `rg-${role.role}`);
        if (!stageCommit(ctx.repo, role.sha, dir)) return redGreenFail("red-green tree", started);
      }
    }
    if (role.role === "s") {
      sDir = dir;
      const names = externalNames(sDir, ctx.sha);
      excludedNames = names;
      if (names.length > 0) skipPattern = externalSkipPattern(names);
    }
    const reportDir = grantContainerWrite(join(ctx.scratch, `rg-report-${role.role}`));
    const name = containerName(ctx.runId, `rg-${role.role}`);
    const launched = redGreenLaunch(ctx, name, dir, reportDir, `${role.role}.json`, role.mountModules, skipPattern, excludedNames);
    if (launched.refused) return redGreenFail(launched.refused, started);
    const result = launched.result;
    if (result.held) return redGreenFail(`isolation held: ${result.held}`, started, result.held);
    if (!containerReleased(result)) {
      const left = remainingMs(ctx);
      if (left <= 0) return redGreenFail(`isolation held: ${name}`, started, name);
      if (!confirmRemoved(ctx.exec, name, Math.max(1, Math.min(15_000, left)))) {
        return redGreenFail(`isolation held: ${name}`, started, name);
      }
    }
    dropContainer(ctx.resources, name);
    runs.push({ ...role, dir, result, key: launched.key, reportPath: join(reportDir, `${role.role}.json`) });
  }
  // The final role can consume the whole step. Evidence that is read after the
  // deadline is not a pass, even when every container was removed cleanly.
  if (remainingMs(ctx) <= 0) return redGreenFail("timeout", started);
  const parsed = [];
  for (const row of runs) {
    const bytes = readRegular(row.reportPath, MAX_EVIDENCE_BYTES);
    if (!bytes) return redGreenFail("red-green report missing", started);
    const report = openSignedReport(bytes, row.key);
    if (!report) return redGreenFail("report unverified", started);
    parsed.push(report);
  }
  for (let index = 0; index < runs.length; index += 1) {
    const problem = roleEvidenceProblem(runs[index].dir, runs[index].result, parsed[index]);
    if (problem) return redGreenFail(problem, started);
  }
  const byRole = new Map(runs.map((row, index) => [row.roleKey, reportToCollected(parsed[index], row.result.status ?? 1)]));
  let judged;
  try {
    judged = proveCollected(sDir, ctx.sha, {
      base,
      r: red,
      collect(_ref, role) { return byRole.get(role) ?? null; },
    });
  } catch (error) {
    return redGreenFail(error instanceof Error ? error.message : String(error), started);
  }
  // N = 0 is not a pass for a self-check either. The spec's explicit
  // `Known defect` path is inside proveCollected; it is the only accepted
  // empty-new-case shape, and it still blocks archiving (C1-GATE-04).
  return {
    step: "red-green",
    status: judged.ok ? "pass" : "fail",
    command: "red-green",
    output: (judged.lines ?? []).join("\n"),
    exit: judged.ok ? 0 : 1,
    started,
    finished: new Date(),
  };
}

function driverStep(ctx, started, command, inner) {
  const name = containerName(ctx.runId, ctx.step);
  const mounts = [...workMounts(ctx, stepOutput(ctx)), `${ctx.driverDir}:/opt/gate:ro`];
  if (ctx.step === "schema") mounts.push(`${ctx.toolsDir}:/opt/gate-tools:ro`);
  const result = runContainer(ctx.exec, candidateRun({
    name, runId: ctx.runId, network: ctx.resources.network, mounts, command: inner,
    env: {
      ...candidateEnv(ctx),
      ...(ctx.step === "schema" ? { GATE_OFFLINE: "1" } : {}),
    },
  }), name, workBudget(ctx), ctx.deadlineMs);
  retainContainer(ctx.resources, name, result);
  return finishContainer(ctx.step, command, result, started);
}

function hostStep(ctx, started, command, fn) {
  if (remainingMs(ctx) <= 0) {
    return { step: ctx.step, status: "fail", command, output: "timeout", exit: 124, started, finished: new Date() };
  }
  try {
    const result = fn();
    if (remainingMs(ctx) <= 0) {
      return { step: ctx.step, status: "fail", command, output: "timeout", exit: 124, started, finished: new Date() };
    }
    const output = (result?.lines ?? []).filter((line) => line !== "" && line !== "pass").join("\n");
    return { step: ctx.step, status: result?.ok === false ? "fail" : "pass", command, output, exit: result?.ok === false ? 1 : 0, started, finished: new Date() };
  } catch (error) {
    return { step: ctx.step, status: "fail", command, output: error instanceof Error ? error.message : String(error), exit: 1, started, finished: new Date() };
  }
}

function coreStep(ctx, started) {
  try {
    const result = checkCoreTouch(ctx.clone, ctx.sha, ctx.base);
    const warn = (result.lines ?? [])[0] === "warn";
    const output = (result.lines ?? []).filter((line) => line !== "pass" && line !== "warn").join("\n");
    return { step: "core-touch", status: warn ? "warn" : "pass", command: "core-touch", output, exit: 0, started, finished: new Date() };
  } catch (error) {
    return { step: "core-touch", status: "warn", command: "core-touch", output: error instanceof Error ? error.message : String(error), exit: 0, started, finished: new Date() };
  }
}

function depsStep(ctx, started) {
  const pins = checkPins(ctx.clone);
  const network = ctx.fault === "registry-unreachable" ? "none" : "bridge";
  const auditName = containerName(ctx.runId, "deps-audit");
  const audit = runContainer(ctx.exec, auditRun(auditName, ctx.runId, ctx.clone, network, ctx.npmConfigs), auditName, workBudget(ctx), ctx.deadlineMs);
  retainContainer(ctx.resources, auditName, audit);
  const problems = [];
  if (!pins.ok) problems.push(...pins.lines);
  if (ctx.fault === "registry-unreachable" || audit.timedOut || audit.status !== 0) problems.push(firstLine(audit.stderr || audit.stdout, "registry unreachable"));
  let license = { status: 0, stdout: "", stderr: "", held: "" };
  if (!audit.held) {
    license = licenseContainer(ctx);
    if (license.status !== 0) problems.push(firstLine(license.stderr || license.stdout, "licence check failed"));
    else problems.push(...licenseReportProblems(license.stdout ?? "", ctx.clone));
  }
  const held = audit.held || license.held || "";
  const output = problems.join("\n");
  return {
    step: "deps",
    status: problems.length === 0 && !held ? "pass" : "fail",
    command: "npm audit --audit-level=high",
    output: held ? `${output}\nisolation held: ${held}`.trim() : output,
    exit: problems.length === 0 && !held ? 0 : 1,
    started,
    finished: new Date(),
    held,
  };
}

function licenseContainer(ctx) {
  const tools = ctx.toolsDir ?? join(ctx.runner, "gate/tools");
  if (!existsSync(tools)) return { status: 1, stdout: "", stderr: "gate tools missing", held: "" };
  const outDir = stepOutput(ctx);
  const name = containerName(ctx.runId, "deps-license");
  const result = runContainer(ctx.exec, candidateRun({
    name, runId: ctx.runId, network: "none",
    mounts: [`${ctx.clone}:/work:ro`, `${tools}:/opt/gate-tools:ro`, `${outDir}:${outDir}`],
    command: ["/opt/gate-tools/node_modules/.bin/license-checker-rseidelsohn", "--start", "/work", "--json"],
    env: { HOME: "/tmp" },
  }), name, workBudget(ctx), ctx.deadlineMs);
  retainContainer(ctx.resources, name, result);
  return result;
}

export function externalSkipPattern(names) {
  // Vitest only sees the joined name, so a scenario whose own name contains
  // " > " cannot be excluded here: `describe("Scenario: A")` + `it("B")` joins
  // to the same string as a literal scenario `A > B`. Those stay in the run
  // and are classified by the `(ancestorTitles, title)` tuple instead.
  const safe = names.filter((name) => !String(name).includes(" > "));
  if (safe.length === 0) return "";
  const alt = safe.map((name) => String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return `^(?!(?:^|.* > )Scenario: (?:${alt})(?: \\[[^\\]]*\\])?(?: > .*)?$).*$`;
}

function testStep(ctx, started, suite) {
  const files = listCommitTests(ctx.repo, ctx.sha, suite);
  const required = requiredSuites(ctx);
  const command = `npx --no-install vitest run tests/${suite} --reporter=json --outputFile=<random>`;
  if (files.length === 0) {
    if (required.includes(suite)) {
      return { step: `test:${suite}`, status: "fail", command, output: `required suite ${suite} executed 0 tests`, exit: 1, started, finished: new Date() };
    }
    return { step: `test:${suite}`, status: "pass", command, output: `suite ${suite} empty (not required)`, exit: 0, started, finished: new Date() };
  }
  if (candidateDropsListed(ctx.clone, files)) {
    return { step: `test:${suite}`, status: "fail", command, output: "collected set differs from driver listing", exit: 1, started, finished: new Date() };
  }
  const outDir = stepOutput(ctx);
  const reportPath = join(outDir, "report.json");
  const name = containerName(ctx.runId, `test-${suite}`);
  const runnerModules = lockedRunnerModules(ctx);
  if (runnerModules === null) {
    return { step: `test:${suite}`, status: "fail", command, output: "locked runner vitest missing", exit: 1, started, finished: new Date() };
  }
  const mounts = [...workMounts(ctx, outDir), `${ctx.driverDir}:/opt/gate:ro`];
  const env = candidateEnv(ctx);
  const minted = mintRunKey(ctx.scratch, `test-${suite}`, ctx.testMode ? () => ({ status: 0 }) : undefined);
  if ("error" in minted) {
    return { step: `test:${suite}`, status: "fail", command, output: minted.error, exit: 1, started, finished: new Date() };
  }
  mounts.push(`${minted.dir}:/opt/gate-run-keys`);
  env.GATE_RUN_KEY_DIR = "/opt/gate-run-keys";
  env.GATE_ENVELOPE = reportPath;
  env.GATE_REPORT_FD = "3";
  if (suite === "acceptance") {
    if (ctx.toolsDir) mounts.push(`${ctx.toolsDir}:/opt/gate-tools:ro`);
    env.GATE_OFFLINE = "1";
  }
  const vitestBin = runnerModules
    ? ["node", "/opt/gate-runner-modules/vitest/vitest.mjs"]
    : ["npx", "--no-install", "vitest"];
  if (runnerModules) mounts.push(`${runnerModules}:/opt/gate-runner-modules:ro`);
  const modules = runnerModules ? "/opt/gate-runner-modules" : "/work/node_modules";
  const layout = tupleLayout(ctx.driverDir, modules);
  mounts.push(...layout.mounts);
  Object.assign(env, layout.env);
  const child = [...vitestBin, "run", `tests/${suite}`, ...vitestContainerInheritedFdArgs()];
  // Q-C1-GATE01A-BLACKBOX-EXTERNAL: acceptance must not re-enter MODE: external scenarios.
  if (suite === "acceptance") {
    const excluded = externalNames(ctx.clone, ctx.sha);
    if (excluded.length > 0) {
      const pattern = externalSkipPattern(excluded);
      if (pattern) child.push("--testNamePattern", pattern);
      env.GATE_EXCLUDE_TUPLES = JSON.stringify(excluded.map((name) => ({ scenario: name })));
    }
  }
  const result = runContainer(ctx.exec, candidateRun({
    name, runId: ctx.runId, network: ctx.resources.network, mounts,
    command: ["node", "/opt/gate/trusted-vitest.mjs", "--", ...child],
    env,
  }), name, workBudget(ctx), ctx.deadlineMs);
  retainContainer(ctx.resources, name, result);
  const stopped = heldStep(`test:${suite}`, command, result, started);
  if (stopped) return stopped;
  if (result.timedOut || result.signal) {
    const output = ["timeout", result.stdout ?? "", result.stderr ?? ""].filter((part) => part !== "").join("\n");
    return {
      step: `test:${suite}`, status: "fail", command, output, exit: 124, started, finished: result.gone ?? new Date(),
      held: "",
    };
  }
  const reportBytes = safeRead(reportPath, outDir);
  const report = reportBytes ? openSignedReport(reportBytes, minted.key) : null;
  const output = [result.stdout ?? "", result.stderr ?? "", reportText(report)].filter(Boolean).join("\n");
  if (!reportBytes) return { step: `test:${suite}`, status: "fail", command, output: output || "missing report", exit: result.status ?? 1, started, finished: new Date() };
  if (!report) return { step: `test:${suite}`, status: "fail", command, output: [output, "report unverified"].filter(Boolean).join("\n"), exit: result.status ?? 1, started, finished: new Date() };
  ctx.suiteReports.push(report);
  if (ctx.fault === "count-mismatch" || !countsMatch(report)) {
    return { step: `test:${suite}`, status: "fail", command, output: `count mismatch\n${output}`, exit: 1, started, finished: new Date() };
  }
  if (!sameFiles(files, report)) {
    return { step: `test:${suite}`, status: "fail", command, output: `collected set differs from driver listing\n${output}`, exit: 1, started, finished: new Date() };
  }
  const executed = (report.numPassedTests ?? 0) + (report.numFailedTests ?? 0);
  if (required.includes(suite) && executed === 0) {
    return { step: `test:${suite}`, status: "fail", command, output: `required suite ${suite} executed 0 tests\n${output}`, exit: 1, started, finished: new Date() };
  }
  const failed = result.status !== 0 || (report.numFailedTests ?? 0) > 0 || report.success === false;
  return { step: `test:${suite}`, status: failed ? "fail" : "pass", command, output, exit: result.status ?? 1, started, finished: new Date() };
}

function scenarioIdentity(report) {
  return (report?.testResults ?? []).map((file) => ({
    name: file?.name,
    assertionResults: (file?.assertionResults ?? []).map((test) => ({
      title: test?.title,
      fullName: test?.fullName,
      ancestorTitles: test?.ancestorTitles,
      status: test?.status,
    })),
  }));
}

function scenarioStep(ctx, started) {
  if (ctx.suiteReports.length === 0) {
    return hostStep(ctx, started, "scenario-map", () => ({ ok: false, lines: ["unmapped: no report"] }));
  }
  // Identity only. Raw failure text stays out of <runner>/runs and is removed with the scratch file.
  const merged = join(ctx.scratch, "scenario-map.json");
  const testResults = ctx.suiteReports.flatMap((report) => scenarioIdentity(report));
  writeFileSync(merged, JSON.stringify({ testResults }));
  try {
    return hostStep(ctx, started, "scenario-map", () => checkScenarioMap(ctx.clone, merged, {
      sha: ctx.sha,
      issued: readIssuedExternal(ctx.runner),
      runner: ctx.runner,
    }));
  } finally {
    rmSync(merged, { force: true });
  }
}

function sbomStep(ctx, started) {
  const tools = ctx.toolsDir ?? join(ctx.runner, "gate/tools");
  const command = "@cyclonedx/cyclonedx-npm";
  if (!existsSync(tools)) {
    return { step: "sbom", status: "fail", command, output: "gate tools missing", exit: 1, started, finished: new Date() };
  }
  const outDir = stepOutput(ctx);
  const sbomPath = join(outDir, "sbom.json");
  if (ctx.evidence) {
    ctx.evidence.sbomPath = sbomPath;
    ctx.evidence.sbomRoot = outDir;
  }
  const name = containerName(ctx.runId, "sbom");
  const result = runContainer(ctx.exec, candidateRun({
    name, runId: ctx.runId, network: "none",
    mounts: [`${ctx.clone}:/work:ro`, `${tools}:/opt/gate-tools:ro`, `${outDir}:${outDir}`],
    command: ["/opt/gate-tools/node_modules/.bin/cyclonedx-npm", "--output-file", sbomPath, "--output-format", "JSON"],
    env: { HOME: "/tmp" },
  }), name, workBudget(ctx), ctx.deadlineMs);
  retainContainer(ctx.resources, name, result);
  const stopped = heldStep("sbom", command, result, started);
  if (stopped) return stopped;
  if (result.timedOut || result.signal) {
    const output = ["timeout", result.stderr || result.stdout || ""].filter((part) => part !== "").join("\n");
    return {
      step: "sbom", status: "fail", command, output, exit: 124, started, finished: result.gone ?? new Date(),
      held: "",
    };
  }
  let doc = null;
  const sbomBytes = safeRead(sbomPath, outDir);
  if (sbomBytes) {
    try { doc = JSON.parse(sbomBytes.toString("utf8")); } catch { doc = null; }
  }
  const ok = result.status === 0 && Array.isArray(doc?.components) && doc.components.length > 0;
  return { step: "sbom", status: ok ? "pass" : "fail", command, output: ok ? "" : (result.stderr || result.stdout || "sbom components empty"), exit: ok ? 0 : 1, started, finished: new Date(), held: "" };
}

const GITLEAKS_CONFIG = fileURLToPath(new URL("./gitleaks.toml", import.meta.url));
const GITLEAKS_ALLOW = fileURLToPath(new URL("./gitleaks.allow", import.meta.url));
const HANG_CAP_MS = 8_000;
const CLEANUP_RESERVE_MS = 3_000;

function scannerEnv() {
  return {
    PATH: process.env.PATH ?? "",
    HOME: "/nonexistent",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
  };
}

const GITLEAKS_DIGESTS = new Set([
  // Executables extracted after verifying the official v8.30.1 release archives.
  "ba52fb1bfabbcde42f032afad3d6e0b19dff8ed105229a16e7caa338bbc0e84f", // darwin_arm64
  "88f91962aa2f93ac6ab281d553b9e125f5197bbbce38f9f2437f7299c32e5509", // linux_x64
  "00e91bbe655bd7c47753e8cfe61cb76ea1a5d7e7702fe161ee40102b46b3823b", // linux_arm64
]);

/**
 * Resolve the exact executable object the scanner will run. A non-executable
 * PATH hit is skipped, exactly as the shell would, and the regular file that
 * actually wins is the one hashed and passed to every later exec. The device,
 * inode, and digest are kept so the execution boundary can re-verify that the
 * object it is about to run is the object it hashed.
 * @param {string} bin
 * @param {Set<string>} [digests]
 * @returns {{ path: string, error?: string, explicit?: boolean, dev?: number, ino?: number, digest?: string }}
 */
export function gitleaksExecutable(bin, digests = GITLEAKS_DIGESTS) {
  const name = String(bin ?? "");
  if (name.length === 0) return { path: "", error: "gitleaks: not found" };
  const explicit = name.includes("/") || name.includes("\\");
  const candidates = explicit ? [name] : (process.env.PATH ?? "").split(":").filter(Boolean).map((dir) => join(dir, name));
  for (const candidate of candidates) {
    let resolved;
    let st;
    try {
      const info = lstatSync(candidate);
      if (info.isSymbolicLink()) resolved = realpathSync(candidate);
      else if (info.isFile()) resolved = candidate;
      else continue;
      st = statSync(resolved);
      if (!st.isFile()) continue;
      accessSync(resolved, constants.X_OK);
    } catch {
      continue;
    }
    let digest = "";
    try { digest = sha256(readFileSync(resolved)); } catch { continue; }
    if (!digests.has(digest)) return { path: resolved, error: "gitleaks: unpinned", explicit };
    return { path: resolved, explicit, dev: st.dev, ino: st.ino, digest };
  }
  return { path: "", error: explicit ? "gitleaks: unpinned" : "gitleaks: not found" };
}

/**
 * Re-verify the pinned object at the execution boundary. A path whose device,
 * inode, or bytes changed since resolution is refused, so a swap between the
 * hash and `execFileSync` cannot choose a different binary.
 * @param {{ path: string, dev: number, ino: number, digest: string }} pinned
 */
export function verifyPinnedBinary(pinned) {
  if (!pinned || typeof pinned.path !== "string" || pinned.path.length === 0) return false;
  if (!Number.isInteger(pinned.dev) || !Number.isInteger(pinned.ino) || typeof pinned.digest !== "string") return false;
  try {
    const info = lstatSync(pinned.path);
    if (info.isSymbolicLink() || !info.isFile()) return false;
    if (info.dev !== pinned.dev || info.ino !== pinned.ino) return false;
    return sha256(readFileSync(pinned.path)) === pinned.digest;
  } catch {
    return false;
  }
}

/**
 * Copy a digest-verified gitleaks binary into a private scratch directory and
 * return the copy's identity. Every later exec must use this object.
 * @param {string} bin
 * @param {Set<string>} digests
 * @param {string} scratch
 * @returns {{ path: string, dev: number, ino: number, digest: string } | { error: string, path?: string, dev?: number, ino?: number, digest?: string }}
 */
export function materializePinnedGitleaks(bin, digests, scratch) {
  const resolved = gitleaksExecutable(bin, digests);
  if (resolved.error) return { error: resolved.error, path: resolved.path ?? "" };
  const pinDir = join(scratch, `gitleaks-pin-${randomBytes(8).toString("hex")}`);
  try {
    mkdirSync(pinDir, { mode: 0o700 });
    chmodSync(pinDir, 0o700);
    const dest = join(pinDir, "gitleaks");
    copyFileSync(resolved.path, dest);
    chmodSync(dest, 0o755);
    const info = lstatSync(dest);
    if (info.isSymbolicLink() || !info.isFile()) return { error: "gitleaks: unpinned", path: dest };
    const digest = sha256(readFileSync(dest));
    if (!digests.has(digest)) return { error: "gitleaks: unpinned", path: dest };
    return { path: dest, dev: info.dev, ino: info.ino, digest };
  } catch {
    return { error: "gitleaks: unpinned", path: "" };
  }
}

function runSecrets(exec, bin, clone, deadlineMs, opts = {}) {
  const started = new Date();
  const command = `${bin} detect --source <clone> --redact --log-opts=--all`;
  const left = () => deadlineMs - Date.now();
  const digests = opts.digests instanceof Set ? opts.digests : GITLEAKS_DIGESTS;
  const stub = exec !== defaultExec && !bin.includes("/") && !bin.includes("\\") && digests === GITLEAKS_DIGESTS;
  if (stub) {
    return runSecretsWithTool(exec, bin, clone, deadlineMs, command, started, left, () => true);
  }
  const pinScratch = mkdtempSync(join(tmpdir(), "c1-gitleaks-pin-"));
  try {
    const pinned = materializePinnedGitleaks(bin, digests, pinScratch);
    if (pinned.error) {
      const output = pinned.error === "gitleaks: not found" ? "gitleaks: not found" : "gitleaks: unpinned";
      return { step: "secrets", status: "fail", command, output, exit: pinned.error === "gitleaks: not found" ? 127 : 1, started, finished: new Date(), scan: { version: false, history: false, worktree: false } };
    }
    const pinnedNow = () => verifyPinnedBinary(pinned);
    if (!pinnedNow()) {
      return { step: "secrets", status: "fail", command, output: "gitleaks: unpinned", exit: 1, started, finished: new Date(), scan: { version: false, history: false, worktree: false } };
    }
    return runSecretsWithTool(exec, pinned.path, clone, deadlineMs, command, started, left, pinnedNow);
  } finally {
    rmSync(pinScratch, { recursive: true, force: true });
  }
}

function runSecretsWithTool(exec, toolPath, clone, deadlineMs, command, started, left, pinnedNow) {
  if (left() <= 0) {
    return { step: "secrets", status: "fail", command, output: "timeout", exit: 124, started, finished: new Date(), scan: { version: false, history: false, worktree: false } };
  }
  const version = pinnedNow()
    ? exec([toolPath, "version"], { timeoutMs: Math.min(30_000, left()), env: scannerEnv() })
    : { status: 1, stdout: "", stderr: "gitleaks: unpinned", error: { code: null } };
  if (version.error?.code === "ENOENT") {
    return { step: "secrets", status: "fail", command, output: "gitleaks: not found", exit: 127, started, finished: new Date(), scan: { version: false, history: false, worktree: false } };
  }
  const versionText = `${version.stdout ?? ""}\n${version.stderr ?? ""}`;
  if (version.error || version.status !== 0 || !/(?:^|[^0-9])8\.30\.1(?:[^0-9]|$)/.test(versionText)) {
    const output = versionText.trim() || "secret scan failed";
    return { step: "secrets", status: "fail", command: `${toolPath} version`, output, exit: version.status ?? 1, started, finished: new Date(), scan: { version: false, history: false, worktree: false } };
  }
  const reportDir = mkdtempSync(join(tmpdir(), "c1-gitleaks-"));
  const reportPath = join(reportDir, "report.json");
  try {
    const detectBudget = left();
    if (detectBudget <= 0) {
      return { step: "secrets", status: "fail", command, output: "timeout", exit: 124, started, finished: new Date(), scan: { version: true, history: false, worktree: false } };
    }
    if (!pinnedNow()) {
      return { step: "secrets", status: "fail", command, output: "gitleaks: unpinned", exit: 1, started, finished: new Date(), scan: { version: true, history: false, worktree: false } };
    }
    const result = exec(gitleaksDetectArgs(toolPath, [
      "--source", ".", "--log-opts=--all", "--report-format", "json", "--report-path", reportPath,
    ]), { timeoutMs: detectBudget, env: scannerEnv(), cwd: clone });
    const workReport = join(reportDir, "worktree.json");
    const workScan = left() > 0 && pinnedNow()
      ? exec(gitleaksDetectArgs(toolPath, [
        "--no-git", "--source", ".", "--report-format", "json", "--report-path", workReport,
      ]), { timeoutMs: left(), env: scannerEnv(), cwd: clone })
      : { status: null, error: { code: "ETIMEDOUT" }, timedOut: true, stdout: "", stderr: "timeout" };
    const worktree = checkSecrets(clone, { includeUntracked: true, deadlineMs });
    const history = gitleaksMetadata(reportPath, result.status);
    const workMeta = gitleaksMetadata(workReport, workScan.status);
    const historyDone = !result.error && !result.signal && history.ok;
    const enumerationFailed = Array.isArray(worktree?.lines) && worktree.lines.includes("secret scan failed");
    const worktreeDone = !workScan.error && !workScan.signal && workMeta.ok && (worktree?.ok === true || worktree?.ok === false) && !enumerationFailed;
    const timedOut = Boolean(result.timedOut || workScan.timedOut || result.error?.code === "ETIMEDOUT" || workScan.error?.code === "ETIMEDOUT" || (worktree.lines ?? []).includes("timeout") || left() <= 0);
    const output = timedOut ? "timeout" : [...(historyDone ? history.lines : []), ...(workMeta.ok ? workMeta.lines : []), ...(worktree.lines ?? [])].filter(Boolean).join("\n");
    const ok = !timedOut && result.status === 0 && workScan.status === 0 && historyDone && worktreeDone && worktree.ok === true && history.lines.length === 0 && workMeta.lines.length === 0;
    return {
      step: "secrets", status: ok ? "pass" : "fail", command, output, exit: ok ? 0 : (timedOut ? 124 : (result.status ?? 1)), started, finished: new Date(),
      scan: { version: true, history: historyDone, worktree: worktreeDone },
    };
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}

/** Structured gitleaks rows only. Stdout and stderr are not findings. */
function gitleaksDetectArgs(bin, extra) {
  return [
    bin, "detect", ...extra, "--no-banner", "--redact", "--exit-code", "1",
    "--config", GITLEAKS_CONFIG, "--gitleaks-ignore-path", GITLEAKS_ALLOW, "--ignore-gitleaks-allow",
  ];
}

function gitleaksMetadata(reportPath, status) {
  if (status !== 0 && status !== 1) return { ok: false, lines: [] };
  let raw = null;
  try { raw = readFileSync(reportPath, "utf8"); } catch { raw = null; }
  if (raw === null) return { ok: false, lines: [] };
  let rows;
  try { rows = JSON.parse(raw); } catch { return { ok: false, lines: [] }; }
  if (!Array.isArray(rows)) return { ok: false, lines: [] };
  const lines = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const rule = typeof row.RuleID === "string" ? row.RuleID : "";
    const file = typeof row.File === "string" ? row.File.replaceAll("\\", "/") : "";
    const lineNo = Number(row.StartLine);
    const commit = typeof row.Commit === "string" && /^[0-9a-f]{40}$/.test(row.Commit) ? row.Commit : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(rule)) continue;
    if (!file || file.includes("\0") || file.includes("\n") || !Number.isInteger(lineNo) || lineNo < 1) continue;
    lines.push(commit ? `${rule} ${file}:${lineNo} commit ${commit}` : `${rule} ${file}:${lineNo}`);
  }
  return { ok: true, lines };
}

function scannerState(steps) {
  const scan = steps.find((row) => row.step === "secrets")?.scan;
  return {
    version: scan?.version === true,
    history: scan?.history === true,
    worktree: scan?.worktree === true,
  };
}

function heldStep(step, command, result, started) {
  if (!result?.held) return null;
  const timed = Boolean(result.timedOut || result.signal);
  const output = [timed ? "timeout" : "", result.stdout ?? "", result.stderr ?? "", `isolation held: ${result.held}`].filter((part) => part !== "").join("\n");
  return {
    step, status: "fail", command, output,
    exit: timed ? 124 : (result.status ?? 1),
    started, finished: result.gone ?? new Date(), held: result.held,
  };
}

function finishContainer(step, command, result, started) {
  const stopped = heldStep(step, command, result, started);
  if (stopped) return stopped;
  if (result.timedOut || result.signal) {
    const output = ["timeout", result.stdout ?? "", result.stderr ?? ""].filter((part) => part !== "").join("\n");
    return {
      step, status: "fail", command, output, exit: 124, started, finished: result.gone ?? new Date(), held: "",
    };
  }
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  return { step, status: result.status === 0 ? "pass" : "fail", command, output, exit: result.status ?? 1, started, finished: new Date(), held: "" };
}

function keepContainer(resources, name) {
  if (!resources.containers.includes(name)) resources.containers.push(name);
}

function retainContainer(resources, name, result) {
  keepContainer(resources, name);
  if (containerReleased(result)) dropContainer(resources, name);
}

function dropContainer(resources, name) {
  resources.containers = resources.containers.filter((item) => item !== name);
}

function containerReleased(result) {
  return Boolean(result) && !result.held && Boolean(result.gone);
}

function resourceGone(exec, name, timeoutMs = 15_000) {
  const inspected = exec(["docker", "inspect", name], { env: hostExecEnv(), timeoutMs });
  if (inspected.error || inspected.status === 0) return false;
  return /No such object/i.test(`${inspected.stderr ?? ""}\n${inspected.stdout ?? ""}`);
}

function removalAlreadyAbsent(removed) {
  return /No such (?:container|object|network)/i.test(`${removed?.stderr ?? ""}\n${removed?.stdout ?? ""}`);
}

function removalSettled(exec, removed, name, timeoutMs = 15_000) {
  // A non-zero rm is clean only when Docker's own message says the object is
  // already gone and a follow-up inspect agrees. "rm failed" stays a failure
  // even if a stub inspect also reports "No such object".
  if (removed?.error || removed?.status === null || removed?.status === undefined) return false;
  if (removed.status !== 0 && !removalAlreadyAbsent(removed)) return false;
  return resourceGone(exec, name, timeoutMs);
}

/**
 * Remove one container against a single monotonic deadline. The rm call gets
 * the budget that is left now, and the disappearance check gets a fresh slice:
 * a slow rm cannot hand the same full budget to inspect.
 */
export function confirmRemoved(exec, name, timeoutMs = 15_000) {
  const until = nowMs() + Math.max(1, timeoutMs);
  const left = () => until - nowMs();
  const removeSlice = Math.floor(left());
  if (removeSlice <= 0) return false;
  exec(["docker", "rm", "-f", name], { env: hostExecEnv(), timeoutMs: removeSlice });
  const inspectSlice = Math.floor(left());
  if (inspectSlice <= 0) return false;
  return resourceGone(exec, name, inspectSlice);
}

function remainingMs(ctx) {
  if (ctx && typeof ctx.deadlineMs === "number") return ctx.deadlineMs - nowMs();
  return stepTimeout(ctx?.step, ctx?.timeoutSec);
}

function workBudget(ctx) {
  const step = stepTimeout(ctx?.step, ctx?.timeoutSec);
  const untilStep = (ctx?.startedMs ?? nowMs()) + step - nowMs();
  return Math.max(0, Math.min(untilStep, remainingMs(ctx)));
}

function runContainer(exec, argv, name, timeoutMs, deadlineMs) {
  const now = nowMs();
  const until = typeof deadlineMs === "number" ? deadlineMs : now + timeoutMs;
  if (!(timeoutMs > 0) || now >= until) {
    return { status: null, stdout: "", stderr: "timeout", timedOut: true, name, held: name };
  }
  const reserve = Math.min(CLEANUP_RESERVE_MS, Math.max(0, until - now - 1));
  const runFor = Math.floor(Math.min(timeoutMs, Math.max(1, until - now - reserve)));
  const result = exec(argv, { env: hostExecEnv(), timeoutMs: runFor });
  const unclean = Boolean(result?.error) || Boolean(result?.timedOut) || Boolean(result?.signal) || result?.status !== 0;
  if (!unclean) return { ...result, name, held: "" };
  const left = () => until - nowMs();
  if (left() <= 0) {
    return { ...result, name, timedOut: true, held: name, stderr: result.stderr || "timeout" };
  }
  // Stop, remove, and disappearance each get a bounded slice of the same step
  // deadline. A hung `docker kill` cannot consume the budget for rm/inspect.
  const stopSlice = Math.floor(Math.max(1, Math.min(left(), Math.floor(left() * 0.25))));
  exec(["docker", "kill", name], { env: hostExecEnv(), timeoutMs: stopSlice });
  if (left() <= 0) {
    return { ...result, name, timedOut: true, held: name, stderr: result.stderr || "timeout" };
  }
  const rmSlice = Math.floor(Math.max(1, Math.min(left(), Math.floor(left() * 0.5))));
  const removed = exec(["docker", "rm", "-f", name], { env: hostExecEnv(), timeoutMs: rmSlice });
  const inspectSlice = Math.floor(left());
  const confirmed = inspectSlice > 0 && removalSettled(exec, removed, name, Math.max(1, inspectSlice));
  return {
    ...result,
    name,
    timedOut: Boolean(result?.timedOut || result?.signal),
    gone: confirmed ? new Date() : undefined,
    held: confirmed ? "" : name,
  };
}

function stepOutput(ctx) {
  return grantContainerWrite(join(ctx.scratch, "out", String(ctx.step).replace(/:/g, "-")));
}

function workMounts(ctx, outputDir) {
  // /work is read-only. A nested mount needs a directory that a clean checkout
  // does not have, and Docker cannot create that directory on a :ro mount.
  // Evidence lives at /gate-reports, which is writable and outside /work.
  const mounts = [`${ctx.clone}:/work:ro`, `${ctx.gateRo}:/gate-reports`];
  if (outputDir) mounts.push(`${outputDir}:${outputDir}`);
  return mounts;
}

function candidateEnv(ctx) {
  // UID 65534 cannot trust a root-owned /work. Every container git sees this
  // as `-c safe.directory=/work` (GIT_CONFIG_* is the container-wide form).
  const env = {
    HOME: "/tmp",
    TMPDIR: "/tmp",
    GATE_SAFE_DIRECTORY: "/work",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "/work",
  };
  if (ctx.dbUrl) env.GATE_DATABASE_URL = ctx.dbUrl;
  if (ctx.expose) env.GATE_TEST_HOST_REPO = ctx.repo;
  return env;
}

function containerName(runId, step) {
  return `c1-${runId.toLowerCase()}-${step}`.replace(/[^a-z0-9_.-]/g, "-").slice(0, 63);
}

function stepTimeout(step, overrideSec) {
  const override = Number(overrideSec);
  if (Number.isFinite(override) && override > 0) return override * 1000;
  if (step === "test:contract" || step === "test:chaos") return 20 * 60 * 1000;
  return 10 * 60 * 1000;
}

function tsconfigFlags(clone) {
  const text = readCloneText(clone, "tsconfig.json");
  if (text === null) return { ok: false, message: "tsconfig.json missing" };
  let doc;
  try { doc = JSON.parse(text); } catch { return { ok: false, message: "tsconfig.json unreadable" }; }
  const options = doc.compilerOptions ?? {};
  for (const flag of ["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes"]) {
    if (options[flag] !== true) return { ok: false, message: `tsconfig ${flag} is not true` };
  }
  return { ok: true, message: "" };
}

function checkPins(dir) {
  const lines = [];
  let pkg;
  try {
    const text = readCloneText(dir, "package.json");
    if (text === null) return { ok: false, lines: ["package.json unreadable"] };
    pkg = JSON.parse(text);
  } catch { return { ok: false, lines: ["package.json unreadable"] }; }
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const table = pkg[section];
    if (!table || typeof table !== "object") continue;
    for (const [name, version] of Object.entries(table)) if (!PIN.test(String(version))) lines.push(`${name} unpinned`);
  }
  return { ok: lines.length === 0, lines };
}

function registryUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "registry.npmjs.org" && (url.port === "" || url.port === "443");
  } catch {
    return false;
  }
}

function collectResolved(node, urls) {
  if (!node || typeof node !== "object") return;
  if (typeof node.resolved === "string") urls.push(node.resolved);
  for (const value of Object.values(node)) collectResolved(value, urls);
}

/**
 * A direct dependency in package.json has no lock
 * `packages["node_modules/<name>"]` entry. Missing files, invalid JSON,
 * or a lock with no `packages` object are not drift.
 */
function packageLockDrift(repo, rev) {
  const pkgText = gitText(repo, rev, "package.json");
  const lockText = gitText(repo, rev, "package-lock.json");
  if (pkgText === null || lockText === null) return false;
  let pkg;
  let lock;
  try {
    pkg = JSON.parse(pkgText);
    lock = JSON.parse(lockText);
  } catch {
    return false;
  }
  const packages = lock?.packages;
  if (!packages || typeof packages !== "object") return false;
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const table = pkg?.[section];
    if (!table || typeof table !== "object" || Array.isArray(table)) continue;
    for (const name of Object.keys(table)) {
      const meta = packages[`node_modules/${name}`];
      if (!meta || typeof meta !== "object") return true;
    }
  }
  return false;
}

function untrustedResolved(clone) {
  const path = join(clone, "package-lock.json");
  let info;
  try { info = lstatSync(path); } catch { return false; }
  if (info.isSymbolicLink() || !info.isFile()) return true;
  const text = readCloneText(clone, "package-lock.json");
  if (text === null) return true;
  let lock;
  try {
    lock = JSON.parse(text);
  } catch {
    return true;
  }
  const urls = [];
  collectResolved(lock, urls);
  return urls.some((entry) => !registryUrl(entry));
}

function requiredSuites(ctx) {
  const text = gitText(ctx.repo, ctx.sha, "gate/required-suites.json");
  if (text === null) return ["unit", "contract", "acceptance"];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.map(String) : ["unit", "contract", "acceptance"];
  } catch {
    return ["unit", "contract", "acceptance"];
  }
}

function shrinkwrapPresent(clone) {
  try {
    lstatSync(join(clone, "npm-shrinkwrap.json"));
    return true;
  } catch {
    return false;
  }
}

function listCommitTests(repo, sha, suite) {
  const listed = git(repo, ["ls-tree", "-r", "-z", sha, "--", `tests/${suite}`]);
  if (listed.status !== 0) return [];
  const out = [];
  for (const row of (listed.stdout ?? "").split("\0")) {
    if (!row) continue;
    const tab = row.indexOf("\t");
    if (tab < 0) continue;
    const meta = row.slice(0, tab);
    const name = row.slice(tab + 1);
    if (meta.startsWith("120000 ")) continue;
    if (/\.(?:test|spec)\.(?:ts|mts|js|mjs)$/.test(name)) out.push(name);
  }
  return out.sort();
}

function listTests(root, suite) {
  const dir = join(root, "tests", suite);
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (current, rel) => {
    for (const name of readdirSync(current)) {
      const abs = join(current, name);
      const next = rel ? `${rel}/${name}` : name;
      const info = lstatSync(abs);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) walk(abs, next);
      else if (/\.(?:test|spec)\.(?:ts|mts|js|mjs)$/.test(name)) out.push(`tests/${suite}/${next}`);
    }
  };
  walk(dir, "");
  return out.sort();
}

function countsMatch(report) {
  return reportCountsMatch(report);
}

function sameFiles(files, report) {
  const found = new Set();
  for (const row of report.testResults ?? []) {
    const name = String(row.name ?? "").replaceAll("\\", "/");
    const hit = files.find((file) => name === file || name.endsWith(`/${file}`));
    if (!hit) return false;
    found.add(hit);
  }
  return found.size === files.length;
}

function reportText(report) {
  if (!report) return "";
  const lines = [];
  for (const file of report.testResults ?? []) {
    for (const test of file.assertionResults ?? []) {
      if (test.status === "failed") lines.push(String(test.fullName || test.title || ""));
    }
  }
  return lines.join("\n");
}

function globMatch(pattern, file) {
  const norm = file.replaceAll("\\", "/");
  const body = pattern.replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${body}$`).test(norm);
}

function candidateDropsListed(clone, files) {
  const names = ["vitest.config.ts", "vitest.config.mts", "vitest.config.mjs", "vitest.config.js", "vitest.config.cjs", "vite.config.ts", "vite.config.mjs", "vite.config.js"];
  for (const name of names) {
    const text = readCloneText(clone, name);
    if (!text) continue;
    const exclude = /exclude\s*:\s*\[([\s\S]*?)\]/.exec(text);
    if (!exclude) continue;
    const patterns = [...exclude[1].matchAll(/["'`]([^"'`]+)["'`]/g)].map((match) => match[1]);
    if (files.some((file) => patterns.some((pattern) => globMatch(pattern, file)))) return true;
  }
  return false;
}

function driverRoot(driverDir) {
  return resolve(driverDir, "../..");
}

function unpackedDriver(driverDir) {
  try { return !existsSync(join(driverRoot(driverDir), ".git")); } catch { return false; }
}

/** The bootstrap admission predicate. Exported so the archive rule is testable. */
export function bootstrapDriverUnpacked(driverDir) {
  return unpackedDriver(driverDir);
}

function sameCheckout(driverDir, repo) {
  try { return realpathSync(driverRoot(driverDir)) === realpathSync(repo); } catch { return false; }
}

function mainLacksDriver(repo) {
  const main = git(repo, ["rev-parse", "--verify", "main:gate/driver"]);
  if (main.status !== 0) return true;
  const parents = git(repo, ["rev-list", "--parents", "-n", "1", "main"]);
  const parts = (parents.stdout ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length > 2) {
    const first = git(repo, ["rev-parse", "--verify", `${parts[1]}:gate/driver`]);
    if (first.status !== 0) return true;
  }
  return false;
}

export function runnerMainIntact(runner) {
  return runnerIntact(runner);
}

function runnerIntact(runner) {
  const status = git(runner, ["status", "--porcelain", "-z"]);
  if (status.status !== 0 || (status.stdout ?? "").trim() !== "") return false;
  const branch = git(runner, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if ((branch.stdout ?? "").trim() !== "main") return false;
  const head = git(runner, ["rev-parse", "HEAD:gate/driver"]);
  const main = git(runner, ["rev-parse", "main:gate/driver"]);
  if (head.status !== 0 || main.status !== 0) return false;
  return head.stdout.trim() === main.stdout.trim();
}

/**
 * Fresh `npm ci --ignore-scripts` into a run-private directory.
 * Every non-root lock entry must already carry a `sha512-` integrity.
 * Returns `{ dir, cleanupFailed, note }`. `dir` is null when the lock or the install is not acceptable.
 * Does not reuse `runner/gate/tools/node_modules`. A failed `docker rm` after a successful install is a cleanup failure, not an unverified tool tree.
 */
function prepareTools(runner, exec, runId, sourceRoot) {
  const none = { dir: null, cleanupFailed: false, note: "", held: "" };
  const root = sourceRoot ?? join(runner, "gate/tools");
  const audited = join(root, "package-lock.json");
  const pkg = join(root, "package.json");
  if (!existsSync(audited) || !existsSync(pkg)) return none;
  let lock;
  try {
    lock = JSON.parse(readFileSync(audited, "utf8"));
  } catch {
    return none;
  }
  if (!lockIntegrityOk(lock)) return none;
  const dest = makeScratch(exec, "c1-gate-tools-");
  const cfgDir = makeScratch(exec, "c1-gate-npmrc-");
  const configs = emptyNpmConfigs(cfgDir);
  try {
    writeFileSync(join(dest, "package.json"), readFileSync(pkg));
    writeFileSync(join(dest, "package-lock.json"), readFileSync(audited));
    const name = `c1-tools-${dest.slice(-12).toLowerCase().replace(/[^a-z0-9_.-]/g, "x")}`;
    const user = containerUser();
    const installed = exec([
      "docker", "run", "--name", name, "--pull", "never", "--label", runLabel(runId),
      ...(user ? ["--user", user] : []),
      ...RESOURCE_FLAGS,
      ...HARDEN_FLAGS,
      "--tmpfs", "/tmp:rw,nosuid,size=1g",
      "-e", "HOME=/tmp",
      ...npmConfigArgs(configs),
      "-v", `${dest}:/work`,
      "-v", "/dev/null:/work/.npmrc:ro",
      "-w", "/work",
      "--network", "bridge",
      NODE_IMAGE,
      "npm", "ci", "--ignore-scripts",
      "--registry=https://registry.npmjs.org/",
      `--userconfig=${NPM_USER_CONFIG}`,
      `--globalconfig=${NPM_GLOBAL_CONFIG}`,
    ], {
      cwd: dest,
      env: hostExecEnv(),
      timeoutMs: 10 * 60 * 1000,
    });
    const removed = exec(["docker", "rm", "-f", name], { env: hostExecEnv(), timeoutMs: 15_000 });
    if (installed.error || installed.status !== 0) {
      rmSync(dest, { recursive: true, force: true });
      return none;
    }
    spawnSync("chmod", ["-R", "a+rX", dest], { encoding: "utf8" });
    const cleanupFailed = removed.status !== 0 || !resourceGone(exec, name);
    return {
      dir: dest,
      cleanupFailed,
      note: cleanupFailed ? `tools cleanup failed: ${name}` : "",
      held: cleanupFailed ? name : "",
    };
  } catch {
    rmSync(dest, { recursive: true, force: true });
    return none;
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
  }
}

function lockIntegrityOk(lock) {
  const packages = lock?.packages;
  if (!packages || typeof packages !== "object") return false;
  for (const [name, meta] of Object.entries(packages)) {
    if (name === "") continue;
    if (!meta || typeof meta !== "object") return false;
    const integrity = meta.integrity;
    if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) return false;
  }
  return true;
}

function runnerTree(runner, driverDir) {
  const parsed = git(runner, ["rev-parse", "HEAD:gate/driver"]);
  if (parsed.status === 0 && /^[0-9a-f]{40}$/.test(parsed.stdout.trim())) return parsed.stdout.trim();
  return treeHashOf(driverDir) ?? "unresolved";
}

function blobOf(repo, rev, path, opts) {
  if (!/^[0-9a-f]{40}$/.test(rev)) return "-";
  const blob = git(repo, ["rev-parse", `${rev}:${path}`], opts);
  return blob.status === 0 ? (blob.stdout ?? "").trim() : "-";
}

/** The tree mode is part of the binding: 100644 and 100755 execute differently. */
function modeOf(repo, rev, path, opts) {
  if (!/^[0-9a-f]{40}$/.test(rev)) return "-";
  const listed = git(repo, ["ls-tree", "-z", rev, "--", path], opts);
  if (listed.status !== 0) return "-";
  const row = (listed.stdout ?? "").split("\0").find((line) => line.endsWith(`\t${path}`));
  return row ? (row.split(" ")[0] ?? "-") : "-";
}

function commandResolutionPaths(repo, rev, opts) {
  const paths = new Set();
  const text = gitText(repo, rev, "gate/external.json", opts);
  if (text === null) return paths;
  let rows = [];
  try {
    const parsed = JSON.parse(text);
    rows = Array.isArray(parsed.commands) ? parsed.commands : Array.isArray(parsed.scenarios) ? parsed.scenarios : [];
  } catch {
    return paths;
  }
  const read = (path) => gitText(repo, rev, path, opts);
  for (const row of rows) {
    const argv = Array.isArray(row?.argv) ? row.argv.map(String) : [];
    for (const path of commandBoundPaths(argv, read).paths) paths.add(path);
  }
  return paths;
}

export function surfaceDiff(repo, sha, trustedBase, opts = {}) {
  const base = baselineOf(repo, sha, trustedBase, opts);
  const diffRows = [];
  let scriptsChanged = false;
  try { scriptsChanged = scriptsOf(repo, base, opts) !== scriptsOf(repo, sha, opts); } catch { scriptsChanged = true; }
  for (const row of nameStatus(repo, base, sha, opts)) {
    if (!isSurface(row.path, scriptsChanged)) continue;
    diffRows.push({
      status: row.status,
      path: row.path,
      mainBlob: blobOf(repo, base, row.path, opts),
      blob: blobOf(repo, sha, row.path, opts),
    });
  }
  const bound = new Set([...commandResolutionPaths(repo, base, opts), ...commandResolutionPaths(repo, sha, opts)]);
  const bindRows = [];
  for (const path of bound) {
    if (diffRows.some((row) => row.path === path)) continue;
    const mainBlob = blobOf(repo, base, path, opts);
    const blob = blobOf(repo, sha, path, opts);
    const mainMode = modeOf(repo, base, path, opts);
    const mode = modeOf(repo, sha, path, opts);
    bindRows.push({
      status: mainBlob === blob && mainMode === mode ? "=" : "M",
      path, mainBlob, blob, mainMode, mode,
    });
  }
  const rows = [...diffRows, ...bindRows].sort((a, b) => a.path.localeCompare(b.path) || a.status.localeCompare(b.status));
  const changed = diffRows.length > 0 || bindRows.some((row) => row.status !== "=");
  const body = rows.map((row) => `${row.status}\t${row.path}\t${row.mainBlob}\t${row.blob}\t${row.mainMode ?? "-"}\t${row.mode ?? "-"}`).join("\n");
  const canon = [`main ${base}`, `candidate ${sha}`, body].filter((line) => line !== "").join("\n");
  return { changed, paths: rows.filter((row) => row.status !== "=").map((row) => row.path), hash: sha256(`${canon}\n`) };
}

function scriptsOf(repo, rev, opts = {}) {
  const text = gitText(repo, rev, "package.json", opts);
  if (text === null) return "";
  try { return JSON.stringify(JSON.parse(text).scripts ?? {}); } catch { return text; }
}

function isSurface(path, scriptsChanged) {
  if (!path) return false;
  if (path === "gate" || path.startsWith("gate/")) return true;
  if (/^vitest\.config\./.test(path)) return true;
  if (/^eslint\.config\./.test(path)) return true;
  if (path === ".dependency-cruiser.cjs") return true;
  if (/^tsconfig.*\.json$/.test(path)) return true;
  if (path === "tests/helpers" || path.startsWith("tests/helpers/")) return true;
  return path === "package.json" && scriptsChanged;
}

function reapStale(runner, exec, current) {
  const lines = [];
  let failed = false;
  const grouped = new Map();
  const ps = exec(["docker", "ps", "-a", "--filter", "label=cimedic-gate-run", "--format", "{{.ID}}\t{{.Label \"cimedic-gate-run\"}}\t{{.CreatedAt}}"], { env: hostExecEnv(), timeoutMs: 15_000 });
  const nets = exec(["docker", "network", "ls", "--filter", "label=cimedic-gate-run", "--format", "{{.ID}}\t{{.Label \"cimedic-gate-run\"}}\t{{.CreatedAt}}"], { env: hostExecEnv(), timeoutMs: 15_000 });
  if (ps.error || ps.status !== 0 || nets.error || nets.status !== 0) failed = true;
  absorb(grouped, ps.stdout, "containers");
  absorb(grouped, nets.stdout, "networks");
  for (const [id, bucket] of grouped) {
    if (!id || id === current) continue;
    const aged = resourceAgeInput(runner, id, bucket.created);
    if (aged.source === "file" && olderThan(aged.iso, 2 * 60 * 60 * 1000) && livePidKept(runner, id)) {
      lines.push(`live-old kept ${id} ${aged.iso}`);
      continue;
    }
    if (!shouldReap(runner, id, bucket.created)) continue;
    const names = [...bucket.containers, ...bucket.networks];
    let removedOk = true;
    if (bucket.containers.length > 0) {
      const removed = exec(["docker", "rm", "-f", ...bucket.containers], { env: hostExecEnv(), timeoutMs: 30_000 });
      if (removed.status !== 0) removedOk = false;
    }
    if (bucket.networks.length > 0) {
      const removed = exec(["docker", "network", "rm", ...bucket.networks], { env: hostExecEnv(), timeoutMs: 30_000 });
      if (removed.status !== 0) removedOk = false;
    }
    if (removedOk && names.every((name) => resourceGone(exec, name))) lines.push(`reaped stale run ${id}`);
    else failed = true;
  }
  return { lines, failed };
}

function absorb(grouped, text, key) {
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    const [id, runId, ...rest] = line.split("\t");
    if (!runId) continue;
    const bucket = grouped.get(runId) ?? { containers: [], networks: [], created: rest.join("\t") };
    bucket[key].push(id);
    if (!bucket.created) bucket.created = rest.join("\t");
    grouped.set(runId, bucket);
  }
}

export function resourceAgeInput(runner, id, dockerCreated) {
  const path = join(runner, "runs", `${id}.resources-age`);
  try {
    const text = readFileSync(path, "utf8").trim();
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return { source: "file", iso: new Date(parsed).toISOString() };
  } catch { /* docker CreatedAt is the age when the runner did not record one */ }
  return { source: "docker", iso: String(dockerCreated ?? "") };
}

function livePidKept(runner, id) {
  const pidPath = join(runner, "runs", `${id}.pid`);
  let info;
  try { info = lstatSync(pidPath); } catch { return false; }
  if (info.isSymbolicLink() || !info.isFile()) return false;
  const tokens = readFileSync(pidPath, "utf8").trim().split(/\s+/);
  const pid = Number(tokens[0]);
  if (!processAlive(pid)) return false;
  const recorded = Date.parse(tokens[1] ?? "");
  const actual = processStartMs(pid);
  if (!Number.isFinite(recorded) || actual === null) return false;
  return Math.abs(actual - recorded) <= 120_000;
}

function shouldReap(runner, id, created) {
  const age = resourceAgeInput(runner, id, created);
  const pidPath = join(runner, "runs", `${id}.pid`);
  let info;
  try { info = lstatSync(pidPath); } catch { return olderThan(age.iso, 2 * 60 * 60 * 1000); }
  if (info.isSymbolicLink() || !info.isFile()) return false;
  const tokens = readFileSync(pidPath, "utf8").trim().split(/\s+/);
  const pid = Number(tokens[0]);
  if (!processAlive(pid)) return true;
  const recorded = Date.parse(tokens[1] ?? "");
  const actual = processStartMs(pid);
  if (!Number.isFinite(recorded) || actual === null) return false;
  return Math.abs(actual - recorded) > 120_000;
}

function olderThan(text, ms) {
  const parsed = Date.parse(String(text ?? "").replace(" UTC", "").replace(" +0000", "Z"));
  if (!Number.isFinite(parsed)) return false;
  return Date.now() - parsed > ms;
}

function cleanupResources(exec, resources, fault, deadline = nowMs() + 15_000) {
  const lines = [];
  let failed = false;
  const budget = () => Math.max(1, Math.min(15_000, deadline - nowMs()));
  for (const name of resources.containers) {
    const removed = exec(["docker", "rm", "-f", name], { env: hostExecEnv(), timeoutMs: budget() });
    if (!removalSettled(exec, removed, name, budget())) {
      lines.push(`cleanup failed: ${name}`);
      failed = true;
    }
  }
  if (resources.postgres) {
    if (fault === "cleanup-postgres-fail") {
      lines.push(`cleanup failed: ${resources.postgres}`);
      failed = true;
    } else {
      const removed = exec(["docker", "rm", "-f", resources.postgres], { env: hostExecEnv(), timeoutMs: budget() });
      if (!removalSettled(exec, removed, resources.postgres, budget())) {
        lines.push(`cleanup failed: ${resources.postgres}`);
        failed = true;
      }
    }
  }
  if (resources.network) {
    const removed = exec(["docker", "network", "rm", resources.network], { env: hostExecEnv(), timeoutMs: budget() });
    if (!removalSettled(exec, removed, resources.network, budget())) {
      lines.push(`cleanup failed: ${resources.network}`);
      failed = true;
    }
  }
  return { failed, lines };
}

const PREPARE_STATUS = [
  "prepare failed: lockfile drift",
  "prepare failed: untrusted resolved url",
  "prepare failed: npm-shrinkwrap.json",
  "prepare failed",
];

function fixedPrepareStatus(note) {
  const text = typeof note === "string" ? note : "";
  if (!text) return "";
  return PREPARE_STATUS.find((token) => text.includes(token)) ?? "prepare failed";
}

function renderReceipt(fields) {
  const lines = [
    `gate sha=${fields.sha} base=${fields.base} run=${fields.runId} driver-tree=${fields.driverTree} started=${fields.started.toISOString()}`,
  ];
  if (fields.selfCheck) lines.push("bootstrap: unaudited");
  else if (fields.surface.changed && fields.approved !== fields.surface.hash) lines.push(`GATE SURFACE CHANGED vs ${fields.base}`);
  if (fields.mode === "test-entry") lines.push("mode=test-entry");
  if (fields.scannerNote) lines.push("scanner unverified");
  if (fields.surface.changed) {
    lines.push(...fields.surface.paths);
    lines.push(`surface sha256=${fields.surface.hash}`);
  }
  const prepareLine = fields.stripOutput ? fixedPrepareStatus(fields.prepareNote) : fields.prepareNote;
  if (prepareLine && (fields.stripOutput || !fields.steps.some((step) => step.output?.includes("untrusted resolved url")))) lines.push(prepareLine);
  lines.push(...fields.reaped, ...fields.cleanup);
  for (const step of fields.steps) {
    lines.push(`${step.step} ${step.status}`);
    lines.push(`command: ${step.command}`);
    lines.push(`started: ${step.started.toISOString()}`);
    lines.push(`finished: ${step.finished.toISOString()}`);
    if (step.exit !== null && step.exit !== undefined) lines.push(`exit: ${step.exit}`);
    if (step.output && !fields.stripOutput) lines.push(step.output);
  }
  lines.push(`GATE ${fields.verdict} ${fields.sha} ${fields.ending}`);
  return `${lines.join("\n")}\n`;
}

function redact(text, secrets) {
  let out = text;
  const ranked = secrets.filter((secret) => typeof secret === "string" && secret.length >= 4).sort((a, b) => b.length - a.length);
  for (const secret of ranked) out = out.split(secret).join("[REDACTED:url_credential]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:secret]");
  out = out.replace(/postgres(?:ql)?:\/\/[^\s:@/]+:[^\s@/]+@/gi, (match) => match.replace(/:\/\/([^:]+):[^@]+@/, "://$1:[REDACTED:url_credential]@"));
  out = out.replace(/sentinel-[A-Za-z0-9_-]+/gi, "[REDACTED:secret]");
  return out;
}

function scanHit(text) {
  return /\bsk-ant-[A-Za-z0-9_-]{8,}\b/.test(text) || /postgres(?:ql)?:\/\/[^\s:@/]+:[^\s@[\]]+@/.test(text);
}

function failedVerdict(text, sha, ending) {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const lines = body.split("\n");
  const last = lines.length - 1;
  if (/^GATE (?:PASS|FAIL) /.test(lines[last] ?? "")) lines[last] = `GATE FAIL ${sha} ${ending}`;
  else lines.push(`GATE FAIL ${sha} ${ending}`);
  return `${lines.join("\n")}\n`;
}

export function receiptScanHit(exec, bin, text, scratch, opts = {}) {
  const digests = opts.digests instanceof Set ? opts.digests : GITLEAKS_DIGESTS;
  const stub = exec !== defaultExec && !bin.includes("/") && !bin.includes("\\") && digests === GITLEAKS_DIGESTS;
  let tool = "";
  if (opts.pinned) {
    if (!verifyPinnedBinary(opts.pinned)) return true;
    tool = opts.pinned.path;
  } else if (stub) {
    tool = bin;
  } else {
    const pinned = materializePinnedGitleaks(bin, digests, scratch);
    if (pinned.error || !pinned.path) return true;
    if (!verifyPinnedBinary(pinned)) return true;
    tool = pinned.path;
  }
  const dir = mkdtempSync(join(scratch, "receipt-scan-"));
  try {
    const file = join(dir, "receipt.txt");
    writeFileSync(file, text);
    const result = exec(gitleaksDetectArgs(tool, ["--no-git", "--source", file]), { env: scannerEnv(), timeoutMs: 60_000 });
    if (result.error || result.status !== 0) return true;
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function plantScan(text) {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const nl = body.lastIndexOf("\n");
  const planted = "secret sk-ant-scantrigger";
  if (nl < 0) return `${planted}\n${body}\n`;
  return `${body.slice(0, nl)}\n${planted}\n${body.slice(nl + 1)}\n`;
}

function readSbom(evidence) {
  const empty = `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [] })}\n`;
  if (!evidence?.sbomPath || !evidence?.sbomRoot) return empty;
  const bytes = safeRead(evidence.sbomPath, evidence.sbomRoot);
  if (bytes === null) return empty;
  const text = bytes.toString("utf8");
  return text.endsWith("\n") ? text : `${text}\n`;
}

function publishSummary(runner, repo, sha, runId, text) {
  const txt = Buffer.from(text.endsWith("\n") ? text : `${text}\n`);
  const runs = join(runner, "runs");
  mkdirSync(runs, { recursive: true });
  writeFileSync(join(runs, `${runId}.txt`), txt);
  const dir = safeReportDir(repo, sha);
  if (!dir) return false;
  writeFileSync(join(dir, `${runId}.txt`), txt, { flag: "wx" });
  return true;
}

function publish(runner, repo, sha, runId, text, sbom, deps, fault) {
  const txt = Buffer.from(text.endsWith("\n") ? text : `${text}\n`);
  const sbomBytes = Buffer.from(sbom.endsWith("\n") ? sbom : `${sbom}\n`);
  const runs = join(runner, "runs");
  mkdirSync(runs, { recursive: true });
  writeFileSync(join(runs, `${runId}.txt`), txt);
  writeFileSync(join(runs, `${runId}.sbom.json`), sbomBytes);
  writeFileSync(join(runs, `${runId}.done`), doneRecord(txt, sbomBytes));
  if (fault === "sigkill-before-repo-sbom") {
    const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
    kill(process.pid, "SIGKILL");
    return;
  }
  const dir = safeReportDir(repo, sha);
  if (!dir) return false;
  writeFileSync(join(dir, `${runId}.txt`), txt, { flag: "wx" });
  writeFileSync(join(dir, `${runId}.sbom.json`), sbomBytes, { flag: "wx" });
  return true;
}

function safeReportDir(repo, sha) {
  let current = repo;
  try {
    if (lstatSync(current).isSymbolicLink() || !lstatSync(current).isDirectory()) return null;
  } catch {
    return null;
  }
  for (const part of ["reports", "gate", sha]) {
    const next = join(current, part);
    let info;
    try {
      info = lstatSync(next);
    } catch {
      info = null;
    }
    if (!info) {
      mkdirSync(next);
      info = lstatSync(next);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    current = next;
  }
  return current;
}

function liveWriter(stream, cap, key) {
  return {
    write(chunk) {
      const text = String(chunk);
      cap[key] += text;
      if (typeof stream.fd === "number") {
        try {
          writeSync(stream.fd, text);
          return;
        } catch { /* use the stream */ }
      }
      stream.write(text);
    },
    fd: stream.fd,
  };
}
