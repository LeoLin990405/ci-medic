// C1-GATE-06. New acceptance cases must be red on R and green on S.
// Case identity is the collected file path, describe chain, and title.
// Vitest runs in a permission-restricted process, not as the caller's shell.
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parentPermissionArgs } from "./permission-args.mjs";

export { parentPermissionArgs };
import { fileURLToPath } from "node:url";
import { checkoutDetached, git, resolveBase, resolveRunBaseline } from "./git-util.mjs";
import { countLine, reportCountsMatch } from "./report-counts.mjs";
import { caseFullName, externalNames, isScenarioCase, knownDefectNames } from "./scenario.mjs";
import { NODE_IMAGE } from "./docker-args.mjs";

const DRIVER_DIR = dirname(fileURLToPath(import.meta.url));

/** Red evidence is a failed case. skipped, todo, and pending were not executed. */
export function redHitDisposition(status) {
  if (status === "passed") return "green-on-baseline";
  if (status === "failed") return "evidence";
  return "not-executed";
}

/** Vitest on the host sees only PATH and a private home. Host secrets stay out. */
export function redGreenChildEnv(home, tmp) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: tmp,
  };
}

/**
 * Host Node is not an isolation boundary. Public red-green runs only in a
 * verified container. A missing container returns null and the caller fails closed.
 * @param {{ dest: string, scratch: string, modules: string, driverDir: string }} _input
 * @returns {string[] | null}
 */
export function isolationArgv(_input) {
  return null;
}

/** @param {string} file @param {{ ancestorTitles?: string[], title?: string }} test */
export function caseIdentity(file, test) {
  const chain = Array.isArray(test?.ancestorTitles) ? test.ancestorTitles.map(String) : [];
  const title = String(test?.title ?? "");
  return { file, chain, title, key: JSON.stringify([file, chain, title]) };
}

/**
 * A case belongs to one of these scenarios, whether it sits at the top level or
 * inside a `describe`. The same rule the scenario map uses.
 */
function caseIsScenario(caseLike, names) {
  const chain = Array.isArray(caseLike?.chain)
    ? caseLike.chain
    : Array.isArray(caseLike?.ancestors)
      ? caseLike.ancestors
      : Array.isArray(caseLike?.ancestorTitles)
        ? caseLike.ancestorTitles
        : [];
  return names.some((name) => isScenarioCase(name, caseLike?.title, chain));
}

/**
 * @param {string} repo
 * @param {string} sha
 * @param {{ base?: string | null, r?: string, collect?: (ref: string) => { exit: number, collectionErrors: number, cases: Array<{ key: string, status: string, failure?: string }> } | null }} [deps]
 */
export function checkRedGreen(repo, sha, deps = {}) {
  try {
    if (deps && Object.prototype.hasOwnProperty.call(deps, "base")) {
      if (typeof deps.base !== "string" || !/^[0-9a-f]{40}$/.test(deps.base)) {
        return { ok: false, lines: ["base unresolved"] };
      }
    }
    if (deps && deps.roleReports) return judgeSupplied(repo, sha, deps);
    if (typeof deps.collect === "function") return proveCollected(repo, sha, deps);
    return prove(repo, sha);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, lines: [message || "git diff failed"] };
  }
}

/**
 * N = 0 is not a pass. When N > 0, R's process exit must be non-zero.
 * A red commit that is not the receipt base is named on both the failure
 * (empty set) and the success path so a bootstrap receipt can keep it.
 * @param {number} freshCount
 * @param {number | null | undefined} redExit
 * @param {string | null | undefined} redRef
 * @param {string | null | undefined} base
 */
function judgeRedRun(freshCount, redExit, redRef, base) {
  const marker = typeof redRef === "string" && typeof base === "string" && redRef !== base
    ? [`red-base ${redRef}`]
    : [];
  if (!(freshCount > 0)) return { ok: false, lines: ["acceptance set empty", ...marker] };
  if (typeof redExit !== "number" || redExit === 0) return { ok: false, lines: ["red evidence requires failed"] };
  return { ok: true, lines: marker };
}

/**
 * N is the identity set on S minus the identity set on base.
 * Roles are S, base, and R so a shared commit cannot collapse two reports.
 * Ordinary tests that already exist on base must pass on S. Summary counts
 * are checked on all three roles. A test-body missing module on R is red
 * evidence when every base identity is still present; a file-level collection
 * error, or a missing module that dropped those identities, is not.
 * @param {string} _repo
 * @param {string} sha
 * @param {{ base?: string | null, r?: string, collect: (ref: string, role?: string) => { exit: number, collectionErrors: number, passed?: number, failed?: number, skipped?: number, todo?: number, collected?: number, cases: Array<{ key: string, status: string, failure?: string, title?: string }> } | null }} deps
 */
export function proveCollected(_repo, sha, deps) {
  const base = deps.base;
  const redRef = typeof deps.r === "string" && /^[0-9a-f]{40}$/.test(deps.r) ? deps.r : base;
  const headSet = deps.collect(sha, "S");
  const baseSet = deps.collect(/** @type {string} */ (base), "base");
  const redSet = deps.collect(/** @type {string} */ (redRef), "R");
  if (!headSet || !baseSet || !redSet) return { ok: false, lines: ["acceptance set empty"] };
  if (!summaryCountsOk(headSet) || (headSet.collectionErrors ?? 0) > 0 || headSet.exit !== 0) {
    return { ok: false, lines: ["head: not all passed"] };
  }
  if (!summaryCountsOk(baseSet) || (baseSet.collectionErrors ?? 0) > 0) {
    return { ok: false, lines: ["base: counts"] };
  }
  if (baseSet.exit !== 0) return { ok: false, lines: ["base: not all passed"] };
  if ((redSet.collectionErrors ?? 0) > 0) return { ok: false, lines: ["unclean red (collection error)"] };
  if (!summaryCountsOk(redSet)) return { ok: false, lines: ["red: counts"] };
  const baseKeys = new Set((baseSet.cases ?? []).map((item) => item.key));
  const redKeys = new Set((redSet.cases ?? []).map((item) => item.key));
  const defects = knownDefectNames(_repo);
  const external = externalNames(_repo, sha);
  for (const item of headSet.cases ?? []) {
    if (!baseKeys.has(item.key) || !ordinaryTitle(item, defects, external)) continue;
    if (item.status !== "passed") return { ok: false, lines: ["head: not all passed"] };
  }
  const fresh = (headSet.cases ?? []).filter((item) => {
    if (baseKeys.has(item.key)) return false;
    return !caseIsScenario(item, defects) && !caseIsScenario(item, external);
  });
  if (fresh.length === 0) {
    const onlyDefects = todoDefectNames(headSet.cases ?? [], baseKeys, defects);
    if (onlyDefects) {
      const lines = onlyDefects.map((name) => `known-defect: ${name}`);
      lines.push("N 0");
      lines.push(`R ${redRef}`);
      lines.push(countLine("red", summaryDoc(redSet)));
      lines.push(countLine("head", summaryDoc(headSet)));
      lines.push(countLine("base", summaryDoc(baseSet)));
      lines.push("head: all passed");
      return { ok: true, lines };
    }
  }
  // Empty before a zero exit. Public reports classify green-on-baseline first.
  const verdict = judgeRedRun(fresh.length, redSet.exit, redRef, base);
  if (!verdict.ok) return verdict;
  const lines = [];
  const baseKept = [...baseKeys].every((key) => redKeys.has(key));
  for (const item of fresh) {
    if (item.status !== "passed") return { ok: false, lines: ["head: not all passed"] };
    const onRed = (redSet.cases ?? []).find((row) => row.key === item.key);
    // Absence is not an assertion failure. The identity must actually run on R.
    if (!onRed) return { ok: false, lines: ["absent on R", `red-case ${item.key} absent on R`] };
    if (onRed.status === "passed") return { ok: false, lines: [`green on baseline: ${item.key}`] };
    if (onRed.status !== "failed") return { ok: false, lines: ["red evidence requires failed"] };
    const reason = classify(onRed.failure ?? "");
    if (reason === "timeout" || reason === "crash" || reason === "init") {
      return { ok: false, lines: ["red evidence requires failed"] };
    }
    if (reason === "missing_module" && !baseKept) return { ok: false, lines: ["unclean red (missing_module)"] };
    lines.push(`red-case ${item.key} ${reason}`);
  }
  for (const name of defects) {
    if ((headSet.cases ?? []).some((item) => caseIsScenario(item, [name]))) lines.push(`known-defect: ${name}`);
  }
  lines.push(`N ${fresh.length}`);
  lines.push(`R ${redRef}`);
  for (const line of verdict.lines) lines.push(line);
  lines.push(countLine("red", summaryDoc(redSet)));
  lines.push(countLine("head", summaryDoc(headSet)));
  lines.push(countLine("base", summaryDoc(baseSet)));
  lines.push("head: all passed");
  return { ok: true, lines };
}

function todoDefectNames(cases, beforeKeys, defects) {
  const added = [];
  for (const name of defects) {
    const rows = cases.filter((item) => caseIsScenario(item, [name]) && !beforeKeys.has(item.key));
    if (rows.length === 0) continue;
    if (!rows.every((item) => item.status === "todo")) return null;
    added.push(name);
  }
  return added.length > 0 ? added : null;
}

function summaryCountsOk(set) {
  const counted = (set.passed ?? 0) + (set.failed ?? 0) + (set.skipped ?? 0) + (set.todo ?? 0);
  const collected = set.collected ?? (set.cases ?? []).length;
  return counted === collected;
}

function summaryDoc(set) {
  return {
    numPassedTests: set.passed ?? 0,
    numFailedTests: set.failed ?? 0,
    numPendingTests: set.skipped ?? 0,
    numTodoTests: set.todo ?? 0,
  };
}

function ordinaryTitle(item, defects, external) {
  return !caseIsScenario(item, defects) && !caseIsScenario(item, external);
}

/** Map one Vitest JSON report into the identity set `proveCollected` judges. */
export function reportToCollected(report, exitCode) {
  const cases = [];
  for (const file of report?.testResults ?? []) {
    const name = String(file?.name ?? "").replaceAll("\\", "/");
    for (const test of file?.assertionResults ?? []) {
      const id = caseIdentity(name, test);
      cases.push({
        key: id.key,
        chain: id.chain,
        title: id.title,
        status: String(test?.status ?? ""),
        failure: Array.isArray(test?.failureMessages) ? test.failureMessages.join("\n") : "",
      });
    }
  }
  const passed = Number(report?.numPassedTests ?? cases.filter((row) => row.status === "passed").length);
  const failed = Number(report?.numFailedTests ?? cases.filter((row) => row.status === "failed").length);
  const skipped = Number(report?.numPendingTests ?? 0);
  const todo = Number(report?.numTodoTests ?? 0);
  const collected = Number(report?.numTotalTests ?? cases.length);
  const suiteErrors = (report?.testResults ?? []).filter((file) => {
    const rows = file?.assertionResults ?? [];
    return rows.length === 0 && file?.status === "failed";
  }).length;
  return {
    exit: exitCode,
    collectionErrors: suiteErrors,
    passed,
    failed,
    skipped,
    todo,
    collected,
    cases,
  };
}

/**
 * The public subcommand and the full gate must judge the same roles: the new
 * case set N is S minus the initial base, while the red role runs on the
 * bootstrap baseline when one exists. B0 must never replace the base set.
 * @param {string} base
 * @param {string} runBaseline
 */
export function redGreenRefs(base, runBaseline) {
  return { before: base, red: runBaseline };
}

function prove(repo, sha) {
  const base = resolveBase(repo, sha);
  const baseline = resolveRunBaseline(repo, sha, base);
  const diff = changedAcceptance(repo, base, sha);
  if (diff.error) return { ok: false, lines: ["git diff failed"] };
  const files = listAcceptanceFiles(repo, sha);
  if (diff.error || files.length === 0) return { ok: false, lines: [diff.error ? "git diff failed" : "acceptance set empty"] };
  const vitest = lockedVitest();
  if (!vitest) return { ok: false, lines: ["locked runner vitest missing"] };

  const defects = knownDefectNames(repo);
  const external = externalNames(repo, sha);
  const skipPattern = externalSkipPattern(external);
  const exclusion = { excludedNames: external, skipPattern };
  const refs = redGreenRefs(base, baseline);
  const beforeList = listAcceptanceFiles(repo, refs.before);
  const before = beforeList.length === 0
    ? { collection: false, report: emptyReport(), isolation: false, exit: 0 }
    : runArchive(repo, refs.before, beforeList, vitest, exclusion);
  if (before.isolation) return { ok: false, lines: ["isolation unavailable"] };
  if (before.collection || !reportCountsMatch(before.report)) {
    return { ok: false, lines: ["unclean red (collection error)"] };
  }
  const beforeKeys = new Set(identities(before.report, beforeList).map((item) => item.key));

  const red = runOverlay(repo, baseline, sha, files, vitest, exclusion);
  if (red.isolation) return { ok: false, lines: ["isolation unavailable"] };
  if (red.collection || !reportCountsMatch(red.report)) {
    return { ok: false, lines: ["unclean red (collection error)"] };
  }

  const head = runArchive(repo, sha, files, vitest, exclusion);
  if (head.isolation) return { ok: false, lines: ["isolation unavailable"] };
  return judgeReports({ head, red, files, defects, external, beforeKeys, base, baseline });
}

function judgeSupplied(repo, sha, deps) {
  const reports = deps.roleReports ?? {};
  const files = Array.isArray(reports.files) ? reports.files.map(String) : [];
  if (reports.base?.collection || !reportCountsMatch(reports.base?.report)) {
    return { ok: false, lines: ["unclean red (collection error)"] };
  }
  if (reports.red?.collection || !reportCountsMatch(reports.red?.report)) {
    return { ok: false, lines: ["unclean red (collection error)"] };
  }
  const beforeKeys = new Set(identities(reports.base?.report, files).map((item) => item.key));
  const baseline = typeof deps.r === "string" && /^[0-9a-f]{40}$/.test(deps.r) ? deps.r : deps.base;
  return judgeReports({
    head: {
      exit: reports.head?.exit ?? 1,
      report: reports.head?.report,
      collection: Boolean(reports.head?.collection),
    },
    red: { report: reports.red?.report, exit: reports.red?.exit },
    files,
    defects: knownDefectNames(repo),
    external: externalNames(repo, sha),
    beforeKeys,
    base: deps.base,
    baseline,
  });
}

function judgeReports(input) {
  const { head, red, files, defects, external, beforeKeys, base, baseline } = input;
  if (head.collection || !reportCountsMatch(head.report) || head.exit !== 0 || !casesPassed(head.report, files, defects, external)) {
    return { ok: false, lines: ["head: not all passed"] };
  }
  const redItems = identities(red.report, files);
  const headItems = identities(head.report, files);
  const redByKey = new Map(redItems.map((item) => [item.key, item]));
  // Hierarchical identities, so a scenario nested in a `describe` still counts.
  const seenCases = [...redItems, ...headItems];
  const fresh = [];
  for (const item of headItems) {
    if (caseIsScenario(item, defects) || caseIsScenario(item, external)) continue;
    if (!beforeKeys.has(item.key)) fresh.push(item);
  }
  const greens = [];
  const counts = new Map();
  for (const item of fresh) {
    const onRed = redByKey.get(item.key);
    if (!onRed) return { ok: false, lines: ["absent on R", `red-case ${item.fullName || item.title} absent on R`] };
    const disposition = redHitDisposition(onRed.status);
    if (disposition === "green-on-baseline") {
      greens.push(onRed.fullName || onRed.title || item.title);
      continue;
    }
    if (disposition !== "evidence") return { ok: false, lines: ["red evidence requires failed"] };
    const reason = classify((onRed.failureMessages ?? []).join("\n"));
    if (reason === "timeout" || reason === "crash" || reason === "init") {
      return { ok: false, lines: ["red evidence requires failed"] };
    }
    item.reason = reason;
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  if (greens.length > 0) return { ok: false, lines: greens.map((name) => `green on baseline: ${name}`) };
  if (fresh.length === 0) {
    const onlyDefects = todoDefectNames(headItems, beforeKeys, defects);
    if (onlyDefects) {
      const lines = onlyDefects.map((name) => `known-defect: ${name}`);
      lines.push("N 0");
      lines.push(`R ${baseline}`);
      lines.push(countLine("head", head.report));
      lines.push("head: all passed");
      return { ok: true, lines };
    }
  }
  const verdict = judgeRedRun(fresh.length, red.exit, baseline, base);
  if (!verdict.ok) return verdict;
  const lines = [...counts.entries()].map(([reason, count]) => `new ${count}: ${reason}`);
  for (const item of fresh) lines.push(`red-case ${item.fullName || item.title} ${item.reason}`);
  for (const name of defects) {
    if (seenCases.some((item) => caseIsScenario(item, [name]))) lines.push(`known-defect: ${name}`);
  }
  for (const name of external) {
    if (seenCases.some((item) => caseIsScenario(item, [name]))) lines.push(`external: ${name}`);
  }
  lines.push(`N ${fresh.length}`);
  lines.push(`R ${baseline}`);
  for (const line of verdict.lines) lines.push(line);
  lines.push(countLine("red", red.report));
  lines.push(countLine("head", head.report));
  lines.push("head: all passed");
  return { ok: true, lines };
}

function emptyReport() {
  return {
    numTotalTests: 0,
    numPassedTests: 0,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [],
  };
}

export function listAcceptanceFiles(repo, rev) {
  const listed = git(repo, ["ls-tree", "-r", "--name-only", "-z", rev, "--", "tests/acceptance"]);
  if (listed.status !== 0) return [];
  return (listed.stdout ?? "").split("\0").filter((file) => /\.(?:test|spec)\.[cm]?[jt]s$/.test(file));
}

function changedAcceptance(repo, _base, sha) {
  // C1-GATE-06 judges the acceptance files on S, not only the paths the diff added or modified.
  const probe = git(repo, ["ls-tree", "-r", "--name-only", sha, "--", "tests/acceptance"]);
  if (probe.status !== 0) return { error: true, files: [] };
  return { error: false, files: listAcceptanceFiles(repo, sha) };
}

function identities(report, files) {
  const out = [];
  for (const file of report?.testResults ?? []) {
    const name = String(file.name ?? "").replaceAll("\\", "/");
    const rel = files.find((item) => name === item || name.endsWith(`/${item}`));
    if (!rel) continue;
    for (const test of file.assertionResults ?? []) {
      const id = caseIdentity(rel, test);
      out.push({
        ...id,
        status: String(test.status ?? ""),
        fullName: String(test.fullName ?? test.title ?? ""),
        failureMessages: test.failureMessages ?? [],
      });
    }
  }
  return out;
}

function classify(text) {
  const body = String(text ?? "");
  if (/Test timed out|timed out in \d+|hook timed out|ERR_TEST_TIMEOUT/i.test(body)) return "timeout";
  if (/SIGSEGV|SIGABRT|SIGBUS|SIGILL|heap out of memory|Worker exited unexpectedly/i.test(body)) return "crash";
  if (body.includes("NotImplemented")) return "not_implemented";
  if (body.includes("missing export")) return "missing_export";
  if (body.includes("Cannot find module") || body.includes("missing module") || body.includes("ERR_MODULE_NOT_FOUND")) {
    return "missing_module";
  }
  if (/AssertionError|\bexpected\b|assertion failed/i.test(body)) return "assertion";
  return "init";
}

function runOverlay(repo, baseline, sha, files, vitest, exclusion = {}) {
  return withTree(repo, baseline, (dest) => {
    extract(repo, sha, dest, ["tests/acceptance", "tests/helpers"]);
    return execute(dest, files, vitest, exclusion);
  });
}

function runArchive(repo, sha, files, vitest, exclusion = {}) {
  return withTree(repo, sha, (dest) => execute(dest, files, vitest, exclusion));
}

function withTree(repo, sha, run) {
  const dest = mkdtempSync(join(tmpdir(), "c1-gate-rg-"));
  let retain = false;
  try {
    extract(repo, sha, dest, []);
    const result = run(dest);
    retain = result?.held === true;
    return result;
  } finally {
    if (!retain) rmSync(dest, { recursive: true, force: true });
  }
}

function extract(repo, sha, dest, paths) {
  if (!checkoutDetached(repo, sha, dest, paths)) throw new Error("git checkout failed");
}

function stageWorkspaceMarker(dest) {
  const workspace = join(dest, "pnpm-workspace.yaml");
  let info = null;
  try { info = lstatSync(workspace); } catch { info = null; }
  if (info?.isSymbolicLink()) return false;
  const trusted = mkdtempSync(join(realpathSync(tmpdir()), "c1-rg-ws-"));
  try {
    writeFileSync(join(trusted, "pnpm-workspace.yaml"), "packages: []\n");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(trusted, { recursive: true, force: true });
  }
}

/**
 * One run key, deleted by the trusted parent before the candidate starts.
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
  // Injected chownFn is a hard probe: refuse without ever widening to 0666/0777.
  // Default chown is best-effort toward 65534; containerUser() normally runs
  // the container as the runner uid:gid, so the 0600 key is readable. A real
  // uid mismatch fails report collection instead of exposing a world-writable key.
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
 * Vitest skip pattern for MODE: external scenarios. Duplicated from execute.mjs
 * to avoid an import cycle (execute imports this module).
 * @param {string[]} names
 */
function externalSkipPattern(names) {
  const safe = names.filter((name) => !String(name).includes(" > "));
  if (safe.length === 0) return "";
  const alt = safe.map((name) => String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return `^(?!(?:^|.* > )Scenario: (?:${alt})(?: \\[[^\\]]*\\])?(?: > .*)?$).*$`;
}

/**
 * Docker `-v` right-hand mount strings for the public red-green container.
 * When child-process is allowed, the report dir is not mounted at `/report`.
 * @param {{ dest: string, reportDir: string, modules: string, keyDir: string, productModules?: string, allowChildProcess?: boolean }} input
 * @returns {string[]}
 */
export function redGreenMountArgs({ dest, reportDir, modules, keyDir, productModules, allowChildProcess }) {
  const mounts = [
    `${dest}:/work:ro`,
    allowChildProcess ? `${reportDir}:/opt/gate-envelope` : `${reportDir}:/report`,
    `${modules}:/opt/gate-runner-modules:ro`,
    `${keyDir}:/opt/gate-run-keys`,
  ];
  if (productModules) mounts.push(`${productModules}:/work/node_modules:ro`);
  return mounts;
}

/**
 * Argv for `red-green-run.mjs` (script path through file list).
 * @param {{ files: string[], modules: string, excludedNames?: string[], skipPattern?: string }} input
 * @returns {string[]}
 */
export function redGreenChildArgv({ files, modules, excludedNames = [], skipPattern = "" }) {
  const argv = [
    "/opt/gate/red-green-run.mjs",
    "--root", "/work",
    "--report", "/dev/fd/3",
    "--modules", modules,
  ];
  if (skipPattern) argv.push("--testNamePattern", skipPattern);
  if (excludedNames.length > 0) {
    argv.push("--exclude-tuples", JSON.stringify(excludedNames.map((name) => ({ scenario: name }))));
  }
  argv.push(...files);
  return argv;
}

function productModulesAt(root) {
  const path = join(root, "node_modules");
  try {
    const info = lstatSync(path);
    if (!info.isSymbolicLink() && info.isDirectory()) return path;
  } catch { /* absent */ }
  return "";
}

/** Verify the HMAC envelope the trusted parent wrote after the child exited. */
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

function execute(dest, files, vitest, exclusion = {}) {
  const modules = realpathSync(dirname(dirname(vitest)));
  // Never follow a candidate symlink and never create the marker inside the
  // candidate tree. The check runs before any container availability probe.
  if (!stageWorkspaceMarker(dest)) {
    return { collection: false, report: emptyReport(), isolation: true, exit: null };
  }
  if (files.length === 0) return { collection: false, report: emptyReport(), isolation: false, exit: 0 };
  const scratch = mkdtempSync(join(tmpdir(), "c1-rg-tmp-"));
  const reportDir = mkdtempSync(join(tmpdir(), "c1-rg-out-"));
  const key = mintRunKey(tmpdir(), "rg");
  if ("error" in key) {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(reportDir, { recursive: true, force: true });
    return { collection: false, report: emptyReport(), isolation: true, exit: null };
  }
  const destReal = realpathSync(dest);
  const reportPath = join(reportDir, "result.json");
  let held = false;
  try {
    spawnSync("chmod", ["-R", "a+rX", destReal], { encoding: "utf8" });
    grantReportDir(reportDir);
    const container = containerArgv({
      dest: destReal,
      scratch,
      modules,
      files,
      reportDir,
      keyDir: key.dir,
      excludedNames: exclusion.excludedNames ?? [],
      skipPattern: exclusion.skipPattern ?? "",
    });
    if (!container) return { collection: false, report: emptyReport(), isolation: true, exit: null };
    const result = spawnSync(container[0], container.slice(1), {
      cwd: destReal,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 180_000,
    });
    const unclean = Boolean(result?.error) || Boolean(result?.signal) || result?.status == null;
    if (unclean) held = !containerGone(container);
    if (held) return { collection: false, report: emptyReport(), isolation: true, held: true, exit: null };
    if (!result || result.error) return { collection: false, report: emptyReport(), isolation: true, exit: null };
    // The candidate never writes this path through Node permissions; the
    // trusted parent writes a signed envelope after the child exits.
    const report = openSignedReport(readRegular(reportPath, 32 * 1024 * 1024), key.key);
    if (!report && (result.status === null || /isolation unavailable|ERR_ACCESS_DENIED/.test(`${result.stderr ?? ""}`))) {
      return { collection: false, report: emptyReport(), isolation: true, exit: null };
    }
    if (!report) return { collection: false, report: emptyReport(), isolation: true, exit: null };
    const stderr = `${result.stderr ?? ""}\n${result.stdout ?? ""}`;
    const exit = result.status === null || result.status === undefined ? 1 : result.status;
    return { collection: isCollection(report, stderr, files), report, isolation: false, exit };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(key.dir, { recursive: true, force: true });
    if (!held) rmSync(reportDir, { recursive: true, force: true });
  }
}

/**
 * Linux hosts with a verified local image run Vitest as uid 65534 with no network.
 * Any other host fails closed. This function does not call docker unless the
 * platform is linux, so a darwin caller never touches the daemon.
 * @param {{ dest: string, scratch: string, modules: string, files: string[], reportDir: string, keyDir: string, excludedNames?: string[], skipPattern?: string }} input
 * @returns {string[] | null}
 */
function containerArgv(input) {
  if (process.platform !== "linux") return null;
  const info = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 8_000 });
  if (info.status !== 0) return null;
  const image = spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", NODE_IMAGE], { encoding: "utf8", timeout: 8_000 });
  if (image.status !== 0) return null;
  const name = `c1-rg-${randomBytes(4).toString("hex")}`;
  // parentPermissionArgs includes --allow-child-process; keep /report off the mount list.
  const allowChildProcess = true;
  const productModules = productModulesAt(input.dest);
  const mounts = redGreenMountArgs({
    dest: input.dest,
    reportDir: input.reportDir,
    modules: input.modules,
    keyDir: input.keyDir,
    productModules: productModules || undefined,
    allowChildProcess,
  });
  const envelope = allowChildProcess ? "/opt/gate-envelope/result.json" : "/report/result.json";
  const argv = [
    "docker", "run", "--name", name, "--pull", "never", "--rm",
    "--user", "65534:65534", "--network", "none",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
  ];
  for (const mount of mounts) argv.push("-v", mount);
  argv.push(
    "-v", `${realpathSync(DRIVER_DIR)}:/opt/gate:ro`,
    "-w", "/work",
    "-e", "HOME=/tmp",
    "-e", "TMPDIR=/tmp",
    "-e", "GATE_OFFLINE=1",
    "-e", "GATE_REPORT_FD=3",
    "-e", "GATE_RUN_KEY_DIR=/opt/gate-run-keys",
    "-e", `GATE_ENVELOPE=${envelope}`,
    "-e", "CIMEDIC_RG_ROOT=/work",
    "-e", "CIMEDIC_RG_MODULES=/opt/gate-runner-modules",
    "-e", "GATE_TUPLE_WRAP=/opt/tools/tuple-vitest-wrap.mjs",
    "-e", "GATE_VITEST_RESOLVE=/opt/gate-runner-modules/vitest/dist/index.js",
    "-v", `${join(DRIVER_DIR, "..", "tools")}:/opt/tools:ro`,
    "-v", `${realpathSync(DRIVER_DIR)}:/opt/driver:ro`,
    NODE_IMAGE,
    // The trusted parent holds the key and writes the signed envelope. The
    // permission-restricted child writes its raw report on inherited fd 3.
    "node", "/opt/gate/trusted-vitest.mjs", "--report", envelope, "--",
    "node", ...parentPermissionArgs(),
    ...redGreenChildArgv({
      files: input.files,
      modules: "/opt/gate-runner-modules",
      excludedNames: input.excludedNames ?? [],
      skipPattern: input.skipPattern ?? "",
    }),
  );
  return argv;
}

function grantReportDir(dir) {
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o777);
  const chown = spawnSync("chown", ["65534:65534", dir], { encoding: "utf8" });
  if (chown.status === 0) chmodSync(dir, 0o755);
}

function containerGone(container) {
  const nameAt = container.indexOf("--name");
  const name = nameAt >= 0 ? container[nameAt + 1] : "";
  if (!name) return true;
  spawnSync("docker", ["rm", "-f", name], { encoding: "utf8", timeout: 15_000 });
  const inspected = spawnSync("docker", ["inspect", name], { encoding: "utf8", timeout: 15_000 });
  if (inspected.status === 0) return false;
  return /No such object/i.test(`${inspected.stderr ?? ""}\n${inspected.stdout ?? ""}`);
}

/** Regular file bytes, or null for a symlink, a directory, or an oversized path. */
export function readRegular(path, max) {
  if (!reportAncestors(path)) return null;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > max) return null;
    const listed = lstatSync(path);
    if (listed.isSymbolicLink() || !listed.isFile() || listed.dev !== info.dev || listed.ino !== info.ino) return null;
    return readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function reportAncestors(path) {
  let current = dirname(path);
  const seen = new Set();
  while (current && !seen.has(current)) {
    seen.add(current);
    try {
      if (lstatSync(current).isSymbolicLink()) {
        if (current !== "/var" && current !== "/tmp" && current !== "/etc") return false;
        if (realpathSync(current) !== `/private${current}`) return false;
      }
    } catch {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
  return false;
}

function isCollection(report, stderr, files) {
  const results = report?.testResults ?? [];
  if (results.length === 0) {
    return /Cannot find module|Failed to resolve import|Failed to load url|does not provide an export/i.test(stderr);
  }
  for (const file of files) {
    const hit = results.find((row) => String(row.name ?? "").endsWith(file));
    if (!hit) return true;
    if ((hit.assertionResults ?? []).length === 0) return true;
  }
  return false;
}

function casesPassed(report, files, defects, external = []) {
  if (files.length === 0) return false;
  for (const file of files) {
    const hit = (report?.testResults ?? []).find((row) => String(row.name ?? "").endsWith(file));
    if (!hit) return false;
    const tests = hit.assertionResults ?? [];
    if (tests.length === 0) return false;
    const required = tests.filter((test) => !caseIsScenario(test, defects) && !caseIsScenario(test, external));
    if (required.length === 0) continue;
    if (required.some((test) => test.status !== "passed")) return false;
  }
  return true;
}

/**
 * The Vitest tree the executing driver was installed with. A candidate-side
 * `node_modules` is never used as red-green evidence.
 */
function lockedVitest() {
  const modules = join(DRIVER_DIR, "..", "..", "node_modules");
  const vitest = join(modules, "vitest", "vitest.mjs");
  return existsSync(vitest) ? vitest : null;
}
