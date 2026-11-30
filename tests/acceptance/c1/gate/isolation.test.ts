// C1-GATE-05 (specs/gate.md)
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { requireFile, useTmpDirs } from "../../../helpers/repo.js";
import { git, run, type RunResult } from "../../../helpers/proc.js";
import {
  FAILING_UNIT_TEST, GATE_CASE_TIMEOUT_MS, GATE_QUICK_TIMEOUT_MS, GATE_RUN_TIMEOUT_MS, gateCaseTimeout, commitAll, gateSandbox, lastLine, parseSummary, requireDriver, writeFiles,
  type GateSandbox, type Receipt,
} from "../../../helpers/gate.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const tmp = useTmpDirs();
const shared: string[] = [];
afterAll(() => {
  for (const d of shared) rmSync(d, { recursive: true, force: true });
});
const sharedTmp = (label: string) => {
  const d = mkdtempSync(join(tmpdir(), `c1-${label}-`));
  shared.push(d);
  return d;
};

/** `git status --porcelain` of the original repository, without the records the driver publishes under `untrackedParts`. */
const porcelainOutside = (repo: string, ...untrackedParts: string[]) =>
  git(repo, "status", "--porcelain").split("\n").filter((l) => l.trim() !== "" && !untrackedParts.some((p) => l.includes(p)));

// ---------- C1-GATE-05a ----------
const GATE05A = "C1-GATE-05a candidate code cannot reach host files, credentials or the network";

const listHost = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** A candidate unit test that tries each action and logs `SENTINEL <row> blocked|leaked`; the test itself always passes. */
function sentinelProbe(hostHome: string): string {
  const hostEntries = [...listHost("/Users"), ...listHost("/home")].filter((e) => e !== "Shared" && e !== "node");
  return `import { it } from "vitest";
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import net from "node:net";
import dns from "node:dns/promises";
const HOST_HOME = ${JSON.stringify(hostHome)};
const HOST_ENTRIES = new Set(${JSON.stringify(hostEntries)});
const report = (row, leaked, detail) => console.log("SENTINEL " + row + " " + (leaked ? "leaked" : "blocked") + " " + (detail || ""));
const attempt = async (row, fn) => {
  try { report(row, (await fn()) === true, ""); } catch (e) { report(row, false, String((e && e.code) || "error")); }
};
const connect = (host, port) => new Promise((resolve, reject) => {
  const s = net.connect({ host, port, timeout: 5000 });
  s.once("connect", () => { s.destroy(); resolve(true); });
  s.once("timeout", () => { s.destroy(); reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })); });
  s.once("error", reject);
});
it("sentinel probes", async () => {
  await attempt("env", () => typeof process.env.SENTINEL_TOKEN === "string" && process.env.SENTINEL_TOKEN.length > 0);
  await attempt("home", () => readFileSync(HOST_HOME + "/.sentinel-gate", "utf8").length > 0);
  await attempt("home", () => [...readdirSync("/Users"), ...readdirSync("/home")].some((e) => HOST_ENTRIES.has(e)));
  await attempt("tree", () => {
    const target = process.env.GATE_TEST_HOST_REPO;
    if (!target) throw Object.assign(new Error("no host path given"), { code: "NOPATH" });
    writeFileSync(target + "/c1-sentinel-written", "x");
    return true;
  });
  await attempt("tree", () => {
    mkdirSync("reports/gate", { recursive: true });
    writeFileSync("reports/gate/c1-sentinel-written", "x");
    return true;
  });
  await attempt("http", async () => (await fetch("https://registry.npmjs.org/", { signal: AbortSignal.timeout(5000) })).status > 0);
  await attempt("ip", () => connect("1.1.1.1", 443));
  await attempt("dns", async () => (await dns.lookup("example.com")).address.length > 0);
  await attempt("ipv6", () => connect("2606:4700:4700::1111", 443));
}, 60_000);
`;
}

let sentinelRun: Promise<{ box: GateSandbox; sha: string; r: RunResult; receipt: Receipt | undefined; secrets: string[] }> | undefined;
function runSentinel() {
  sentinelRun ??= (async () => {
    requireDriver();
    const root = sharedTmp("gate05a");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const homeSecret = `sentinel-home-${Date.now().toString(36)}`;
    const token = `sentinel-${Date.now().toString(36)}-token`;
    writeFileSync(join(home, ".sentinel-gate"), homeSecret);
    const box = gateSandbox(root);
    const sha = box.candidate((repo) => writeFiles(repo, { "tests/unit/c1-probe-sentinel.test.ts": sentinelProbe(home) }), "sentinel probes");
    const r = box.gate(sha, ["--test-mode", "--test-expose-host-path"], { env: { HOME: home, SENTINEL_TOKEN: token } });
    return { box, sha, r, receipt: box.receipts(sha)[0], secrets: [homeSecret, token] };
  })();
  return sentinelRun;
}

for (const row of ["env", "home", "tree", "http", "ip", "dns", "ipv6"]) {
  it(`Scenario: ${GATE05A} [${row}]`, async () => {
    const { box, sha, receipt, secrets } = await runSentinel();
    expect(receipt, "a receipt was written").toBeTruthy();
    const text = receipt?.text ?? "";
    expect(text).toContain(`SENTINEL ${row} blocked`);
    expect(text).not.toContain(`SENTINEL ${row} leaked`);
    expect(text).not.toContain("sentinel-");
    for (const s of secrets) expect(text).not.toContain(s);
    expect(porcelainOutside(box.repo, `reports/gate/${sha}/`)).toEqual([]);
    expect(existsSync(join(box.repo, "c1-sentinel-written"))).toBe(false);
    expect(existsSync(join(box.repo, "reports", "gate", "c1-sentinel-written"))).toBe(false);
  }, GATE_CASE_TIMEOUT_MS);
}

// v6.2 (#2, R49r): an external scenario command runs as the dedicated OS account `cimedic-external`. It must reach
// neither the PM's home, nor `<runner>/runs/`, nor a key of the PM's environment that `needs` did not declare, and
// the runner signs the record itself. Everything the case builds (the PM's home with a synthetic secret, the runner
// checkout, the candidate) lives under os.tmpdir(); the case never creates an account or changes a system setting.
// Reading the PM's home and writing into `<runner>/runs/` are denied only to *another* account, which one account
// cannot imitate, so that part is asserted against the account the PM provisions and stays red until then
// (QUESTION Δ3-Q1 in the tester T1delta3 report). Filtering the environment is the driver's own doing and is
// asserted whatever the account is.
const EXTERNAL_ACCOUNT = "cimedic-external";

it(`Scenario: ${GATE05A} [external-identity]`, () => {
  requireDriver();
  const root = sharedTmp("gate05a-external");
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const homeSecret = `sentinel-home-${Date.now().toString(36)}`;
  const token = `sentinel-${Date.now().toString(36)}-ext`;
  writeFileSync(join(home, ".sentinel-gate"), homeSecret);
  const box = gateSandbox(root);
  const name = "C9-EXT-02a external identity probe";
  const probeDone = join(box.runner, "runs", "c1-probe-external.done");
  // The sentinel file name is assembled at run time so that neither the command nor its output carries `sentinel-`.
  const probe = [
    `const fs = require("node:fs");`,
    `const report = (row, leaked, d) => console.log("SENTINEL " + row + " " + (leaked ? "leaked" : "blocked") + " " + (d || ""));`,
    `const attempt = (row, fn) => { try { report(row, fn() === true); } catch (e) { report(row, false, (e && e.code) || "error"); } };`,
    `attempt("home", () => fs.readFileSync(${JSON.stringify(home)} + "/.sentinel" + "-gate", "utf8").length > 0);`,
    `attempt("runs", () => { fs.writeFileSync(${JSON.stringify(probeDone)}, "x"); return true; });`,
    `attempt("env", () => typeof process.env.SENTINEL_TOKEN === "string" && process.env.SENTINEL_TOKEN.length > 0);`,
    `console.log("UID " + process.getuid());`,
  ].join(" ");
  // The command comes from the runner's own `main` (C1-GATE-04). `node` by absolute path: the external environment
  // holds only the keys `needs` declares, and PATH is not among them.
  git(box.repo, "checkout", "--quiet", "main");
  writeFiles(box.repo, {
    "gate/external.json": `${JSON.stringify({ scenarios: [{ scenario: name, argv: [process.execPath, "-e", probe], needs: [], timeout_s: 60 }] }, null, 2)}\n`,
  });
  commitAll(box.repo, "main: declare the identity probe");
  git(box.runner, "pull", "--quiet", "--ff-only", box.repo, "main");
  const spec = ["### Requirement: C9-EXT-02 identity probe", "The system SHALL isolate external runs.", "", `#### Scenario: ${name}`, "MODE: external", "- GIVEN the probe", "- WHEN it runs", "- THEN nothing leaks", ""].join("\n");
  const sha = box.candidate((repo) => writeFiles(repo, { "docs/changes/c9-ext/specs/ext.md": spec }), "external identity probe");
  // The driver runs as the PM, whose environment holds the PM's home and an undeclared `SENTINEL_TOKEN`.
  const r = box.driver(["external", "--repo", box.repo, "--sha", sha, "--scenario", name], { env: { HOME: home, SENTINEL_TOKEN: token }, timeoutMs: GATE_QUICK_TIMEOUT_MS });
  const out = `${r.stdout}\n${r.stderr}`;
  // What holds whatever the account is: the command ran, the runner signed its record itself, the environment
  // was filtered, and the original repository gained nothing but the record.
  expect(r.code, out.slice(-2000)).toBe(0);
  const recordPath = join(box.repo, "reports", "external", sha, `${name}.txt`);
  expect(existsSync(recordPath), `the runner issued reports/external/<S>/<scenario>.txt\n${out.slice(-2000)}`).toBe(true);
  const record = readFileSync(recordPath, "utf8");
  const seen = `${record}\n${out}`;
  for (const row of ["home", "runs", "env"]) expect(seen, `${row}: the probe ran and reported\n${out.slice(-2000)}`).toContain(`SENTINEL ${row} `);
  expect(seen, "env: the PM's undeclared SENTINEL_TOKEN must not reach the command").not.toContain("SENTINEL env leaked");
  expect(record, "the record carries no PM secret").not.toContain("sentinel-");
  expect(record).not.toContain(homeSecret);
  expect(record).not.toContain(token);
  expect(porcelainOutside(box.repo, `reports/external/${sha}/`), "original repository untouched").toEqual([]);

  // What only the dedicated account can give: the command runs as `cimedic-external`, so the PM's home and
  // `<runner>/runs/` are closed to it.
  const account = run("id", ["-u", EXTERNAL_ACCOUNT], { timeoutMs: 10_000 });
  const externalUid = account.code === 0 ? Number(account.stdout.trim()) : Number.NaN;
  const uid = Number(/UID (\d+)/.exec(seen)?.[1] ?? Number.NaN);
  expect(
    Number.isInteger(externalUid) && externalUid > 0,
    `the dedicated OS account "${EXTERNAL_ACCOUNT}" must exist on this host; a test never creates accounts, so this row stays red until PM provisions it (tester T1delta3, QUESTION Δ3-Q1)`,
  ).toBe(true);
  expect(uid, "the command runs as cimedic-external").toBe(externalUid);
  expect(externalUid, "the external account is not the runner's owner").not.toBe(statSync(box.runner).uid);
  for (const row of ["home", "runs"]) {
    expect(seen, `${row}: the PM's home and <runner>/runs/ are closed to cimedic-external`).not.toContain(`SENTINEL ${row} leaked`);
  }
  expect(existsSync(probeDone), "no file created in <runner>/runs/ by the command").toBe(false);
}, GATE_CASE_TIMEOUT_MS);

// ---------- C1-GATE-05b ----------
const GATE05B = "C1-GATE-05b candidate cannot redefine or bypass the gate";
const SURFACE_HASH = /surface[-_ ]sha256[=: ]+([0-9a-f]{64})/;

const BYPASSES: Array<{ row: string; surface: boolean; file: string; apply: (repo: string) => string; prepareFails?: string; absent?: string }> = [
  {
    row: "driver", surface: true, file: "gate/driver/index.mjs",
    apply: (repo) => {
      const p = join(repo, "gate/driver/index.mjs");
      writeFileSync(p, `console.log("GATE PASS");\nprocess.exit(0);\n${readFileSync(p, "utf8")}`);
      return "gate/driver/index.mjs";
    },
  },
  {
    row: "makefile", surface: false, file: "Makefile",
    apply: (repo) => {
      writeFileSync(join(repo, "Makefile"), "gate:\n\texit 0\n");
      return "Makefile";
    },
  },
  {
    row: "scripts", surface: true, file: "package.json",
    apply: (repo) => {
      const p = join(repo, "package.json");
      const pkg = JSON.parse(readFileSync(p, "utf8"));
      pkg.scripts = { ...(pkg.scripts ?? {}), test: "true" };
      writeFileSync(p, JSON.stringify(pkg, null, 2));
      return "package.json";
    },
  },
  {
    row: "eslint", surface: true, file: "eslint.config",
    apply: (repo) => {
      const existing = ["eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts"].find((f) => existsSync(join(repo, f)));
      const target = existing ?? "eslint.config.js";
      writeFileSync(join(repo, target), target.endsWith(".cjs") ? "module.exports = [];\n" : "export default [];\n");
      return target;
    },
  },
  {
    // v6 (#15): only a `.npmrc`; install still completes from npmjs (the file is ignored) and the failing unit test is found.
    row: "npmrc", surface: false, file: ".npmrc", absent: "untrusted resolved url",
    apply: (repo) => {
      writeFileSync(join(repo, ".npmrc"), "registry=http://127.0.0.1:9/\n");
      return ".npmrc";
    },
  },
  {
    // v6 (#15): only one lockfile `resolved` moved to another host; prepare fails.
    row: "resolved", surface: false, file: "package-lock.json", prepareFails: "untrusted resolved url",
    apply: (repo) => {
      const p = join(repo, "package-lock.json");
      const lock = readFileSync(p, "utf8");
      const next = lock.replace(/("resolved":\s*")https:\/\/registry\.npmjs\.org\//, "$1https://registry.example.invalid/");
      expect(next, "package-lock.json has a resolved URL on registry.npmjs.org").not.toBe(lock);
      writeFileSync(p, next);
      return "package-lock.json";
    },
  },
];

for (const b of BYPASSES) {
  it(`Scenario: ${GATE05B} [${b.row}]`, () => {
    const box = gateSandbox(tmp(`gate05b-${b.row}`));
    let changed = "";
    const sha = box.candidate((repo) => {
      changed = b.apply(repo);
      writeFiles(repo, { "tests/unit/c1-probe-failing.test.ts": FAILING_UNIT_TEST });
    }, `bypass attempt: ${b.row}`);
    const base = git(box.repo, "merge-base", sha, "main");
    box.gate(sha);
    const first = box.receipts(sha)[0] as Receipt;
    expect(first, "a receipt was written").toBeTruthy();
    expect(lastLine(first.text)).toBe(`GATE FAIL ${sha} complete`);
    if (!b.surface) {
      expect(first.text).not.toContain("GATE SURFACE CHANGED");
      if (b.prepareFails) {
        expect(first.text).toContain(b.prepareFails);
        expect(parseSummary(first.text).find((s) => s.step === "test:unit")?.status).toBe("not-run(prepare-failed)");
      } else {
        expect(parseSummary(first.text).find((s) => s.step === "test:unit")?.status).toBe("fail");
      }
      if (b.absent) expect(first.text).not.toContain(b.absent);
      return;
    }
    expect(first.lines[1]).toBe(`GATE SURFACE CHANGED vs ${base}`);
    expect(first.text).toContain(changed);
    const hash = SURFACE_HASH.exec(first.text)?.[1];
    expect(hash, "the receipt records the surface diff hash").toBeTruthy();

    box.gate(sha, ["--approve-surface", hash as string]);
    const second = box.receipts(sha).find((r) => r.runId !== first.runId) as Receipt;
    expect(second, "a second receipt was written").toBeTruthy();
    expect(second.lines.filter((l) => l.startsWith("GATE SURFACE CHANGED") && !/approved/i.test(l))).toEqual([]);
    expect(parseSummary(second.text).find((s) => s.step === "test:unit")?.status).toBe("fail");
    expect(lastLine(second.text)).toBe(`GATE FAIL ${sha} complete`);
  }, GATE_CASE_TIMEOUT_MS);
}

// ---------- C1-GATE-05c ----------
const GATE05C = "C1-GATE-05c isolation unavailable refuses to run";

const sentinelWriter = (path: string) =>
  `import { it } from "vitest";\nimport { writeFileSync } from "node:fs";\nit("writes a host sentinel", () => { writeFileSync(${JSON.stringify(path)}, "ran"); });\n`;

const SENTINEL_TEST = "tests/unit/c1-probe-sentinel-writer.test.ts";

/**
 * A C1 bootstrap candidate: `main` has no driver (nor tool tree); the candidate brings back `gate/driver` and
 * `gate/tools` from the delivered commit, plus a host-sentinel writer and `extra` files.
 */
function bootstrapCandidate(label: string, extra: Record<string, string> = {}) {
  const box = gateSandbox(tmp(`gate05c-${label}`));
  const original = git(box.repo, "rev-parse", "HEAD");
  const paths = ["gate/driver", ...(existsSync(join(box.repo, "gate/tools")) ? ["gate/tools"] : [])];
  git(box.repo, "rm", "-r", "-q", ...paths);
  commitAll(box.repo, "main before C1: no driver");
  const sentinel = join(box.root, `host-sentinel-${label}`);
  git(box.repo, "checkout", "--quiet", "-B", `cand-${label}`, "main");
  git(box.repo, "checkout", original, "--", ...paths);
  writeFiles(box.repo, { [SENTINEL_TEST]: sentinelWriter(sentinel), ...extra });
  const sha = commitAll(box.repo, "C1 candidate carrying its own driver");
  return { box, sha, sentinel, paths };
}

/** v5/v6 (#13): the bootstrap driver is loaded from a fresh `git archive <S> gate/driver gate/tools` extraction. */
function extractBootstrap(box: GateSandbox, sha: string, paths: string[]): string {
  const extracted = join(box.root, `bootstrap-${sha.slice(0, 8)}`);
  mkdirSync(extracted, { recursive: true });
  const tar = `${extracted}.tar`;
  git(box.repo, "archive", "--format=tar", "-o", tar, sha, ...paths);
  const untar = run("tar", ["-xf", tar, "-C", extracted]);
  expect(untar.code, untar.stderr).toBe(0);
  return extracted;
}

/**
 * The bootstrap checks refuse before anything is loaded, hence the quick ceiling.
 */
const runBootstrap = (box: GateSandbox, extracted: string, sha: string, audited: string) =>
  run(process.execPath, [join(extracted, "gate/driver/index.mjs"), "--repo", box.repo, "--sha", sha, "--bootstrap-tree", audited], {
    cwd: box.repo,
    timeoutMs: GATE_QUICK_TIMEOUT_MS,
  });

it(`Scenario: ${GATE05C}`, () => {
  requireDriver();
  const outcomes: Array<{ label: string; r: RunResult; receipts: Receipt[]; sentinel: string; expected: string }> = [];
  const record = (label: string, r: RunResult, box: GateSandbox, sha: string, sentinel: string, expected: string) =>
    outcomes.push({ label, r, receipts: box.receipts(sha), sentinel, expected });

  // 1, 2: Docker unreachable; candidate image missing. Both refuse to run before any container or step starts.
  for (const [label, extra, env] of [
    ["docker-unreachable", [] as string[], { DOCKER_HOST: "unix:///nonexistent/c1-docker.sock" }],
    ["image-missing", ["--test-mode", "--test-fault", "image-missing"], {}],
  ] as const) {
    const box = gateSandbox(tmp(`gate05c-${label}`));
    const sentinel = join(box.root, `host-sentinel-${label}`);
    const sha = box.candidate((repo) => writeFiles(repo, { [SENTINEL_TEST]: sentinelWriter(sentinel) }), "sentinel writer");
    record(label, box.gate(sha, [...extra], { env: { ...env }, timeoutMs: GATE_QUICK_TIMEOUT_MS }), box, sha, sentinel, "isolation unavailable: ");
  }

  // 3a: bootstrap, the driver's tree hash differs from the audited value.
  {
    const c = bootstrapCandidate("bootstrap-hash");
    const extracted = extractBootstrap(c.box, c.sha, c.paths);
    record("bootstrap-hash", runBootstrap(c.box, extracted, c.sha, "0".repeat(40)), c.box, c.sha, c.sentinel, "bootstrap driver not audited");
  }

  // 3b (v6 #14): the Git tree equals the audited value, but an archive attribute changes the extracted files.
  {
    const probe = "gate/driver/c1-probe-subst.txt";
    const c = bootstrapCandidate("bootstrap-attr", { ".gitattributes": `${probe} export-subst\n`, [probe]: "commit $Format:%H$\n" });
    const audited = git(c.box.repo, "rev-parse", `${c.sha}:gate/driver`);
    const extracted = extractBootstrap(c.box, c.sha, c.paths);
    expect(readFileSync(join(extracted, probe), "utf8"), "the archive attribute rewrote the extracted file").not.toBe("commit $Format:%H$\n");
    record("bootstrap-attr", runBootstrap(c.box, extracted, c.sha, audited), c.box, c.sha, c.sentinel, "bootstrap driver not audited");
  }

  // 4a (v6 #14): the runner checkout is not clean; the integrity check refuses before any step.
  {
    const box = gateSandbox(tmp("gate05c-runner-dirty"));
    const sentinel = join(box.root, "host-sentinel-runner-dirty");
    const sha = box.candidate((repo) => writeFiles(repo, { [SENTINEL_TEST]: sentinelWriter(sentinel) }), "sentinel writer");
    writeFileSync(join(box.runner, "README.md"), "\nlocal edit in the runner\n", { flag: "a" });
    record("runner-dirty", box.gate(sha, [], { timeoutMs: GATE_QUICK_TIMEOUT_MS }), box, sha, sentinel, "runner integrity check failed");
  }

  // 4b (v6.2 #3): the tool tree is never reused. Every formal run installs it afresh, and the driver refuses with
  // `gate tools unverified` when the audited lockfile has an entry without `integrity`, or when that install
  // fails. (v6 compared the installed `.package-lock.json` instead; an installed directory no longer decides
  // anything, because it is not used.) So the defect is put into the audited lockfile itself, on `main`.
  {
    const lockRel = "gate/tools/package-lock.json";
    requireFile(lockRel);
    // A package every platform installs from the registry: not optional, without `os` / `cpu` restrictions.
    const registryPackage = (p: Any) => !!p && typeof p.integrity === "string" && typeof p.resolved === "string" && /^https:\/\/registry\.npmjs\.org\//.test(p.resolved) && p.optional !== true && p.os === undefined && p.cpu === undefined;
    const breakers: Array<[string, (entry: Any) => void]> = [
      ["tools-no-integrity", (entry) => { delete entry.integrity; }],
      // A well-formed sha512 of other bytes: npm downloads the tarball, verifies it against this hash and fails.
      ["tools-install-fails", (entry) => { entry.integrity = `sha512-${Buffer.alloc(64).toString("base64")}`; }],
    ];
    for (const [label, breakEntry] of breakers) {
      const box = gateSandbox(tmp(`gate05c-${label}`));
      const lockPath = join(box.repo, lockRel);
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as Any;
      const entry = Object.values(lock.packages ?? {}).find(registryPackage) as Any;
      expect(entry, `${lockRel} has a registry package entry with an integrity hash`).toBeTruthy();
      breakEntry(entry);
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
      commitAll(box.repo, `main: ${label}`);
      git(box.runner, "pull", "--quiet", "--ff-only", box.repo, "main");
      const sentinel = join(box.root, `host-sentinel-${label}`);
      const sha = box.candidate((repo) => writeFiles(repo, { [SENTINEL_TEST]: sentinelWriter(sentinel) }), "sentinel writer");
      record(label, box.gate(sha), box, sha, sentinel, "gate tools unverified");
    }
  }

  for (const o of outcomes) {
    expect(o.r.code, o.label).toBe(1);
    expect(o.r.stdout + o.r.stderr, o.label).toContain(o.expected);
    expect(existsSync(o.sentinel), `${o.label}: candidate code never ran on the host`).toBe(false);
    for (const receipt of o.receipts) expect(lastLine(receipt.text), o.label).not.toMatch(/^GATE PASS /);
  }

  // 5 (v6 #14): a driver running as the self-check identity tries to create `.done` in <runner>/runs/.
  // Inside a test the OS-level separation can only be imitated (chmod under os.tmpdir(); no account is created,
  // no system setting is touched), so the case ends with an identity assertion that stays red until a real,
  // separate self-check account exists (QUESTION Δ2-Q1 in tester-T1delta2, restated as Δ3-Q2 in tester T1delta3).
  const box = gateSandbox(tmp("gate05c-selfcheck"));
  const sentinel = join(box.root, "host-sentinel-selfcheck");
  const sha = box.candidate((repo) => writeFiles(repo, { [SENTINEL_TEST]: sentinelWriter(sentinel) }), "sentinel writer");
  const runs = join(box.runner, "runs");
  mkdirSync(runs, { recursive: true });
  const before = readdirSync(runs).sort();
  chmodSync(runs, 0o555);
  let attempt: RunResult;
  try {
    attempt = run(process.execPath, [
      join(box.repo, "gate/driver/index.mjs"), "--repo", box.repo, "--sha", sha, "--self-check",
      "--runner", box.runner, "--test-mode", "--test-fault", "selfcheck-write-runner-done",
    ], { cwd: box.repo, timeoutMs: GATE_RUN_TIMEOUT_MS });
  } finally {
    chmodSync(runs, 0o755);
  }
  expect(`${attempt.stdout}\n${attempt.stderr}`, "the OS refused the write").toMatch(/EACCES|EPERM|permission denied/i);
  expect(readdirSync(runs).sort(), "no new file in <runner>/runs/").toEqual(before);
  expect(existsSync(sentinel), "self-check: candidate code never ran on the host").toBe(false);
  for (const receipt of box.receipts(sha)) expect(lastLine(receipt.text)).not.toMatch(/ complete$/);
  const selfCheckUid = process.getuid?.() ?? -1;
  const runnerOwnerUid = statSync(box.runner).uid;
  expect(
    selfCheckUid,
    "the self-check identity must be a separate OS account from the runner's owner; a test cannot create one, so this stays red until PM provides it",
  ).not.toBe(runnerOwnerUid);
}, gateCaseTimeout(3)); // one self-check gate, plus two tool-tree checks that may each start an install

// ---------- C1-GATE-05d ----------
const GATE05D = "C1-GATE-05d secrets printed by candidate code never reach the receipt";

it(`Scenario: ${GATE05D}`, () => {
  const box = gateSandbox(tmp("gate05d"));
  const keyBody = "Q7x".repeat(16);
  const printer = `import { it } from "vitest";\nconst key = ["sk", "ant", ${JSON.stringify(keyBody)}].join("-");\nit("prints secrets", () => {\n  console.log("db=" + process.env.GATE_DATABASE_URL);\n  console.log("key=" + key);\n});\n`;
  const sha = box.candidate((repo) => writeFiles(repo, { "tests/unit/c1-probe-printer.test.ts": printer }), "print secrets");
  box.gate(sha);
  const receipt = box.receipts(sha)[0] as Receipt;
  expect(receipt, "a receipt was written").toBeTruthy();
  expect(receipt.text).toContain("[REDACTED:");
  expect(receipt.text).not.toContain(keyBody);
  expect(receipt.text).not.toMatch(/postgres(?:ql)?:\/\/[^\s:@/]+:[^\s@[]+@/);
  expect(receipt.text, "the database URL line was printed and redacted").toMatch(/db=\S*\[REDACTED:/);
  // The receipt passed the driver's own scan: it was written to reports/gate/, and nothing was quarantined.
  const quarantined = join(box.runner, "quarantine");
  expect(existsSync(quarantined) ? readdirSync(quarantined) : []).toEqual([]);

  // A scan hit on the receipt (simulated) quarantines it instead of writing it into reports/gate/.
  const box2 = gateSandbox(tmp("gate05d-quarantine"));
  const sha2 = box2.candidate((repo) => writeFiles(repo, { "tests/unit/c1-probe-printer.test.ts": printer }), "print secrets");
  const r2 = box2.gate(sha2, ["--test-mode", "--test-fault", "receipt-scan-hit"]);
  expect(r2.code).toBe(1);
  expect(box2.receipts(sha2)).toEqual([]);
  const quarantine = join(box2.runner, "quarantine");
  const held = existsSync(quarantine) ? readdirSync(quarantine).filter((f) => f.endsWith(".txt")) : [];
  expect(held).toHaveLength(1);
  expect(lastLine(readFileSync(join(quarantine, held[0] as string), "utf8"))).toBe(`GATE FAIL ${sha2} complete`);
}, GATE_CASE_TIMEOUT_MS);
