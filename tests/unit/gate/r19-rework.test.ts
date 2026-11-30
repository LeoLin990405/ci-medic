// R19 sentinels. Each case fails on the e81ed41 driver and passes after the rework.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { commandBoundPaths } from "../../../gate/driver/command-bind.mjs";
import { executeGate } from "../../../gate/driver/execute.mjs";
import { executePayload } from "../../../gate/driver/external-exec.mjs";
import { processBirth } from "../../../gate/driver/proc-identity.mjs";
import { runExternal } from "../../../gate/driver/external.mjs";
import { checkClosedSurface } from "../../../gate/driver/surface.mjs";
import { openapiVerdict } from "../../../gate/driver/schema.mjs";
import { createStreamRedactor, redact } from "../../../src/shared-kernel/redaction.js";
import { git } from "../../helpers/proc.js";

vi.setConfig({ testTimeout: 30_000 });

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const DRIVER = join(REPO_ROOT, "gate/driver");
const EXTERNAL_EXEC = join(DRIVER, "external-exec.mjs");
const LOCK_HELPER = join(DRIVER, "lock-helper.mjs");

function initRepo(name: string): string {
  const repo = mkdtempSync(join(tmpdir(), name));
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "config", "core.autocrlf", "false");
  return repo;
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function uid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

function gid(): number {
  return typeof process.getgid === "function" ? process.getgid() : 0;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function handshake(stdout: string, nonce: string): Record<string, unknown> | null {
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.nonce === nonce) return parsed;
    } catch { /* candidate output */ }
  }
  return null;
}

function provisionScope(root: string, marker: string): { path: string; dev: number; ino: number } {
  const dir = join(root, "scopes");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${marker}.scope`);
  const fd = openSync(path, "w+", 0o666);
  const st = fstatSync(fd);
  closeSync(fd);
  return { path, dev: st.dev, ino: st.ino };
}

function strippedEntry(root: string, payload: Record<string, unknown>): ReturnType<typeof spawnSync> {
  const nonce = "r19-nonce";
  return spawnSync(process.execPath, [EXTERNAL_EXEC], {
    // Exactly fds 0, 1, 2. A default sudo boundary closes 3 and 4 the same way.
    stdio: ["pipe", "pipe", "pipe"],
    input: JSON.stringify({ nonce, ...payload }),
    encoding: "utf8",
    timeout: 20_000,
  });
}

function manifestRepo(name: string, argv: string[], needs: string[] = []): { repo: string; mainSha: string; sha: string; row: Record<string, unknown> } {
  const repo = initRepo(name);
  mkdirSync(join(repo, "gate"), { recursive: true });
  const row = { scenario: "probe", argv, needs, timeout_s: 30 };
  writeFileSync(join(repo, "gate/external.json"), `${JSON.stringify({ commands: [row] })}\n`);
  writeFileSync(join(repo, "probe.js"), "process.exit(0);\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "main");
  const mainSha = git(repo, "rev-parse", "HEAD");
  return { repo, mainSha, sha: mainSha, row };
}

function commitChange(repo: string, mutate: () => void): string {
  mutate();
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "candidate");
  return git(repo, "rev-parse", "HEAD");
}

function runFormal(input: Record<string, unknown>, spawnImpl: () => Record<string, unknown>): { ok: boolean; lines: string[] } {
  return runExternal({
    scenario: "probe",
    modeExternal: true,
    formal: true,
    surfaceApproved: false,
    stateRoot: mkdtempSync(join(tmpdir(), "r19-state-")),
    id: "r19run",
    ...input,
  }, { spawn: spawnImpl as never }) as { ok: boolean; lines: string[] };
}

function proof(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { status: 0, signal: null, stdout: "", stderr: "", scope: true, scope_empty: true, groupAlive: false, uid: uid(), ...extra };
}

// R19-01: a default sudo boundary strips fd 3 and fd 4. The external entry must
// reap its own group without the runner-private ledger and still report a clean
// scope, for both a normal exit and a timeout.
it("R19-01 reaps a stripped-fd external child without the runner ledger", () => {
  const root = mkdtempSync(join(tmpdir(), "r19-strip-"));
  const marker = `r19strip${process.pid}`;
  const scope = provisionScope(root, marker);
  const stamp = join(root, "ran");
  const code = `require("fs").writeFileSync(${JSON.stringify(stamp)}, "1");`;
  const ran = strippedEntry(root, {
    argv: [process.execPath, "-e", code],
    marker,
    ledgerRoot: root,
    callerUid: uid() + 1,
    externalUid: uid() + 1,
    cwd: root,
    scopePath: scope.path,
    scopeDev: scope.dev,
    scopeIno: scope.ino,
    timeoutMs: 5_000,
  });
  expect(ran.status, String(ran.stderr)).toBe(0);
  expect(existsSync(stamp), "the stripped-fd child never started").toBe(true);
  const hs = handshake(String(ran.stdout), "r19-nonce");
  expect(hs, String(ran.stdout)).toBeTruthy();
  expect(hs?.scope_empty).toBe(true);
  expect(hs?.groupAlive).toBe(false);
  expect(hs?.scope).toMatchObject({ open: true, dev: scope.dev, ino: scope.ino });
});

it("R19-01 reaps a stripped-fd timeout and reports a clean scope", () => {
  const root = mkdtempSync(join(tmpdir(), "r19-strip-timeout-"));
  const marker = `r19stripto${process.pid}`;
  const scope = provisionScope(root, marker);
  const code = `require("fs").writeFileSync(${JSON.stringify(join(root, "timeout-ran"))}, "1"); setInterval(() => {}, 1000);`;
  const started = Date.now();
  const ran = strippedEntry(root, {
    argv: [process.execPath, "-e", code],
    marker,
    ledgerRoot: root,
    callerUid: uid() + 1,
    externalUid: uid() + 1,
    cwd: root,
    scopePath: scope.path,
    scopeDev: scope.dev,
    scopeIno: scope.ino,
    timeoutMs: 400,
  });
  const elapsed = Date.now() - started;
  expect(String(ran.stderr)).not.toContain("ledger");
  expect(ran.status, String(ran.stderr)).toBe(124);
  expect(elapsed, "stripped-fd timeout hung").toBeLessThan(30_000);
  const hs = handshake(String(ran.stdout), "r19-nonce");
  expect(hs).toBeTruthy();
  expect(hs?.scope_empty).toBe(true);
  expect(hs?.timedOut).toBe(true);
});

it("R19-01 does not call an unproven injected scan an empty scope", () => {
  const result = executePayload(
    { argv: [process.execPath, "-e", "process.exit(0)"], marker: "r19scan", timeoutMs: 2_000 },
    (() => ({ status: 0, signal: null, stdout: "", stderr: "" })) as never,
    (() => ({ ok: false, rows: [] })) as never,
  );
  expect(result.scope_empty).toBe(false);
  expect(result.groupAlive).toBe(true);
});

// R19-02: exact extensionless files win before suffixes; interpreter flags that
// can evaluate or preload unbounded code fail closed before `needs` is read.
it("R19-02 resolves an exact extensionless import before a suffix candidate", () => {
  const files = new Map<string, string>([
    ["probe.js", "require(\"./helper\");\n"],
    ["helper", "exact\n"],
    ["helper.js", "suffix\n"],
  ]);
  const read = (path: string) => files.get(path) ?? null;
  const bound = commandBoundPaths(["node", "probe.js"], read);
  expect(bound.paths.has("helper")).toBe(true);
});

it("R19-02 fails closed on node evaluation and preload flags", () => {
  const read = (path: string) => (path === "probe.js" ? "process.exit(0);\n" : null);
  for (const argv of [
    ["node", "-e", "process.exit(0)"],
    ["node", "--eval=process.exit(0)"],
    ["node", "--input-type=module", "probe.js"],
    ["node", "-r", "./preload.js", "probe.js"],
    ["node", "--import", "./preload.js", "probe.js"],
    ["node", "--loader", "./loader.js", "probe.js"],
    ["NODE_OPTIONS=--require=./pre.js", "node", "probe.js"],
  ]) {
    const bound = commandBoundPaths(argv, read);
    expect(bound.unresolved || bound.unparsed, argv.join(" ")).toBe(true);
  }
});

it("R19-02 binds the executable mode before injecting needs", () => {
  const { repo, mainSha } = manifestRepo("r19-mode-", ["node", "probe.js"], ["key:TOKEN"]);
  const sha = commitChange(repo, () => {
    chmodSync(join(repo, "probe.js"), 0o755);
  });
  let starts = 0;
  const result = runFormal({
    repo, runner: repo, sha, mainSha,
    mainManifest: [{ scenario: "probe", argv: ["node", "probe.js"], needs: ["key:TOKEN"], timeout_s: 30 }],
    candidateManifest: [],
    keys: { TOKEN: "sentinel-token" },
  }, () => {
    starts += 1;
    return proof();
  });
  expect(starts, "mode drift still started the command").toBe(0);
  expect(result.lines.join("\n")).toContain("external command unapproved");
});

it("R19-02 treats a bound command mode change as a surface change", async () => {
  const { repo, mainSha } = manifestRepo("r19-surface-mode-", ["node", "probe.js"]);
  const sha = commitChange(repo, () => {
    chmodSync(join(repo, "probe.js"), 0o755);
  });
  const { surfaceDiff } = await import("../../../gate/driver/execute.mjs") as {
    surfaceDiff: (repo: string, sha: string, base: string) => { changed: boolean };
  };
  expect(surfaceDiff(repo, sha, mainSha).changed).toBe(true);
});

// R19-03: a formal external run must not accept the executing candidate
// checkout as its trusted runner.
it("R19-03 refuses the executing checkout as the formal external runner", () => {
  let starts = 0;
  const result = runExternal({
    scenario: "probe",
    modeExternal: true,
    formal: true,
    cli: true,
    repo: REPO_ROOT,
    runner: REPO_ROOT,
    sha: "e".repeat(40),
    mainManifest: [],
    candidateManifest: [],
    surfaceApproved: false,
    stateRoot: mkdtempSync(join(tmpdir(), "r19-runner-")),
  }, { spawn: () => { starts += 1; return proof(); } }) as { ok: boolean; lines: string[] };
  expect(starts).toBe(0);
  expect(result.lines.join("\n")).toContain("runner refused");
});

it("R19-03 exposes the unpacked-archive bootstrap predicate", async () => {
  const mod = await import("../../../gate/driver/execute.mjs") as {
    bootstrapDriverUnpacked?: (dir: string) => boolean;
  };
  expect(typeof mod.bootstrapDriverUnpacked).toBe("function");
  expect(mod.bootstrapDriverUnpacked?.(DRIVER)).toBe(false);
  const archive = mkdtempSync(join(tmpdir(), "r19-archive-"));
  mkdirSync(join(archive, "gate"), { recursive: true });
  spawnSync("cp", ["-a", `${DRIVER}/.`, join(archive, "gate/driver")], { encoding: "utf8" });
  expect(mod.bootstrapDriverUnpacked?.(join(archive, "gate/driver"))).toBe(true);
});

// R19-04: --record is only valid when the scenario declares the need, and the
// read-only recording copy is reclaimed after a clean scope.
it("R19-04 refuses --record when the scenario omits the need", () => {
  const { repo, mainSha, sha } = manifestRepo("r19-record-need-", ["node", "probe.js"]);
  const source = join(repo, "recording.json");
  writeFileSync(source, "{}\n");
  const result = runExternal({
    scenario: "probe", modeExternal: true, formal: true, surfaceApproved: false,
    stateRoot: mkdtempSync(join(tmpdir(), "r19-record-state-")),
    id: "r19norec", repo, runner: repo, sha, mainSha,
    mainManifest: [{ scenario: "probe", argv: ["node", "probe.js"], needs: [], timeout_s: 30 }],
    candidateManifest: [], recordPath: source, keys: {},
  }, { spawn: () => proof() }) as { ok: boolean; lines: string[] };
  expect(result.ok).toBe(false);
  expect(result.lines.join("\n")).toContain("record");
  expect(existsSync(join(repo, ".gate-external", "r19norec")), "record opened before the need check").toBe(false);
});

it("R19-04 reclaims the recording copy after the run", () => {
  const { repo, mainSha, sha } = manifestRepo("r19-record-clean-", ["node", "probe.js"], ["record"]);
  const source = join(repo, "recording.json");
  writeFileSync(source, "{\"frames\":1}\n");
  const result = runExternal({
    scenario: "probe", modeExternal: true, formal: true, surfaceApproved: false,
    stateRoot: mkdtempSync(join(tmpdir(), "r19-record-clean-state-")),
    id: "r19rec", repo, runner: repo, sha, mainSha,
    mainManifest: [{ scenario: "probe", argv: ["node", "probe.js"], needs: ["record"], timeout_s: 30 }],
    candidateManifest: [], recordPath: source, keys: {},
  }, { spawn: () => proof() }) as { ok: boolean; lines: string[] };
  expect(result.ok, result.lines.join("\n")).toBe(true);
  const idDir = join(repo, ".gate-external", "r19rec");
  const left = existsSync(idDir) ? readdirSync(idDir, { recursive: true }).map(String) : [];
  expect(left, left.join(",")).toEqual([]);
});

// R19-05: a complete recovery record is published atomically; releasing it
// checks the inode instead of unlinking whatever sits at the name.
it("R19-05 does not unlink a live recovery marker at release", () => {
  const dir = mkdtempSync(join(tmpdir(), "r19-recover-"));
  const lock = join(dir, "mutex");
  const ready = join(dir, "ready");
  writeFileSync(lock, `${JSON.stringify({ pid: 2 ** 30, proc_start: "dead", token: "stale" })}\n`);
  writeFileSync(`${lock}.recover`, `${JSON.stringify({ pid: 2 ** 30, proc_start: "dead", token: "stale-recover" })}\n`);
  const previous = process.env.GATE_LOCK_YIELD;
  process.env.GATE_LOCK_YIELD = "after-recover";
  const helper = spawn(process.execPath, [LOCK_HELPER, lock, ready], { stdio: ["pipe", "ignore", "ignore"] });
  const yieldPath = `${lock}.yield`;
  const started = Date.now();
  while (!existsSync(yieldPath) && Date.now() - started < 5_000) sleep(20);
  expect(existsSync(yieldPath), "recoverer never reached its pause").toBe(true);
  const live = `${JSON.stringify({ pid: process.pid, proc_start: processBirth(process.pid), token: "live-recover" })}\n`;
  // A real replacement is a new inode, not an in-place truncate.
  rmSync(`${lock}.recover`, { force: true });
  writeFileSync(`${lock}.recover`, live);
  writeFileSync(`${lock}.continue`, "1");
  const done = Date.now() + 3_000;
  while (!existsSync(ready) && Date.now() < done) sleep(20);
  try { helper.kill("SIGKILL"); } catch { /* already gone */ }
  if (previous === undefined) delete process.env.GATE_LOCK_YIELD;
  else process.env.GATE_LOCK_YIELD = previous;
  expect(existsSync(`${lock}.recover`), "release unlinked a live recovery marker").toBe(true);
  expect(readFileSync(`${lock}.recover`, "utf8")).toBe(live);
});

it("R19-05 admits at most one lock holder under contention", () => {
  const dir = mkdtempSync(join(tmpdir(), "r19-contend-"));
  const lock = join(dir, "mutex");
  const children = Array.from({ length: 6 }, (_, index) => {
    const ready = join(dir, `ready-${index}`);
    return { ready, child: spawn(process.execPath, [LOCK_HELPER, lock, ready], { stdio: ["pipe", "ignore", "ignore"] }) };
  });
  let held = 0;
  let acquisitions = 0;
  try {
    for (let round = 0; round < children.length; round += 1) {
      const deadline = Date.now() + 15_000;
      let owner = -1;
      while (Date.now() < deadline && owner < 0) {
        const ready = children.map((row, index) => (existsSync(row.ready) ? index : -1)).filter((index) => index >= 0);
        expect(ready.length, "more than one helper entered the critical section").toBeLessThanOrEqual(1);
        if (ready.length === 1) {
          owner = ready[0] as number;
          break;
        }
        sleep(10);
      }
      expect(owner, "no helper acquired the lock").toBeGreaterThanOrEqual(0);
      held = Math.max(held, children.filter((row) => existsSync(row.ready)).length);
      acquisitions += 1;
      children[owner]?.child.stdin?.destroy();
      children[owner]?.child.kill("SIGKILL");
      rmSync(children[owner]?.ready ?? "", { force: true });
      const after = Date.now() + 5_000;
      while (children.some((row, index) => index > owner && existsSync(row.ready)) && Date.now() < after) sleep(10);
    }
  } finally {
    for (const row of children) {
      try { row.child.stdin?.destroy(); } catch { /* already closed */ }
      try { row.child.kill("SIGKILL"); } catch { /* already gone */ }
      rmSync(row.ready, { force: true });
    }
  }
  expect(held).toBeLessThanOrEqual(1);
  expect(acquisitions).toBe(children.length);
});

// R19-06: resolve the first executable regular file and run that exact path.
it("R19-06 skips a non-executable PATH hit and pins the executable", async () => {
  const mod = await import("../../../gate/driver/execute.mjs") as {
    gitleaksExecutable?: (bin: string, digests?: Set<string>) => { path: string; error?: string };
  };
  expect(typeof mod.gitleaksExecutable).toBe("function");
  const dir = mkdtempSync(join(tmpdir(), "r19-gl-"));
  const first = join(dir, "first");
  const second = join(dir, "second");
  mkdirSync(first);
  mkdirSync(second);
  writeFileSync(join(first, "gitleaks"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  writeFileSync(join(second, "gitleaks"), "#!/bin/sh\nprintf '8.30.1\\n'\n", { mode: 0o755 });
  chmodSync(join(second, "gitleaks"), 0o755);
  const digest = sha256(readFileSync(join(second, "gitleaks")));
  const oldPath = process.env.PATH;
  process.env.PATH = `${first}:${second}`;
  try {
    const resolved = mod.gitleaksExecutable?.("gitleaks", new Set([digest]));
    expect(resolved?.error, JSON.stringify(resolved)).toBeFalsy();
    expect(resolved?.path).toBe(join(second, "gitleaks"));
  } finally {
    process.env.PATH = oldPath;
  }
});

it("R19-06 fails closed on a missing or non-executable scanner", async () => {
  const mod = await import("../../../gate/driver/execute.mjs") as {
    gitleaksExecutable?: (bin: string, digests?: Set<string>) => { path: string; error?: string };
  };
  const dir = mkdtempSync(join(tmpdir(), "r19-gl-bad-"));
  writeFileSync(join(dir, "gitleaks"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  const oldPath = process.env.PATH;
  process.env.PATH = dir;
  try {
    const resolved = mod.gitleaksExecutable?.("gitleaks", new Set());
    expect(resolved?.path).toBe("");
    expect(resolved?.error).toBeTruthy();
  } finally {
    process.env.PATH = oldPath;
  }
});

// R19-10: one persistent decoder keeps U+FEFF byte-identical to batch at every
// cut, including a split BOM and a split multi-byte sequence.
it("R19-10 keeps stream U+FEFF identical to batch at every cut", () => {
  const samples = [
    Uint8Array.from([0xef, 0xbb, 0xbf, 0x61, 0xef, 0xbb, 0xbf, 0x62]),
    Uint8Array.from([0x61, 0xef, 0xbb, 0xbf, 0x62]),
    Uint8Array.from([0x61, 0xe2, 0x82, 0xac, 0xef, 0xbb, 0xbf, 0x62]),
    Uint8Array.from([0xef, 0xbb, 0xbf]),
  ];
  for (const bytes of samples) {
    const batch = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes);
    for (let cut = 0; cut <= bytes.length; cut += 1) {
      const stream = createStreamRedactor([]);
      const out = stream.push(bytes.slice(0, cut)) + stream.push(bytes.slice(cut)) + stream.end();
      expect(out, `cut ${cut} of ${Buffer.from(bytes).toString("hex")}`).toBe(batch);
    }
  }
});

it("R19-10 keeps invalid UTF-8 replacement with a persistent decoder", () => {
  const samples = [
    Uint8Array.from([0xf4, 0x90, 0x80, 0x80]),
    Uint8Array.from([0xed, 0xa0, 0x80]),
    Uint8Array.from([0xe2, 0x82]),
    Uint8Array.from([0x80, 0xff, 0xc0, 0xaf]),
  ];
  for (const bytes of samples) {
    const batch = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    for (let cut = 0; cut <= bytes.length; cut += 1) {
      const stream = createStreamRedactor([]);
      const out = stream.push(bytes.slice(0, cut)) + stream.push(bytes.slice(cut)) + stream.end();
      expect(out, `cut ${cut}`).toBe(batch);
    }
  }
});

// R19-11: response headers are part of the OpenAPI contract.
const openapiWithHeader = (header: boolean): Record<string, unknown> => ({
  openapi: "3.1.0",
  paths: {
    "/things": {
      get: {
        responses: {
          200: {
            description: "ok",
            ...(header
              ? { headers: { "X-Request-Id": { required: true, schema: { type: "string" } } } }
              : {}),
          },
        },
      },
    },
  },
});

it("R19-11 rejects deleting an existing response header", () => {
  expect(openapiVerdict(openapiWithHeader(true), openapiWithHeader(false))).not.toBe("compatible");
  expect(openapiVerdict(openapiWithHeader(true), openapiWithHeader(false))).not.toBe("same");
});

it("R19-11 closed-surface rejects a deleted response header", () => {
  const repo = initRepo("r19-openapi-");
  mkdirSync(join(repo, "contracts/openapi"), { recursive: true });
  const file = join(repo, "contracts/openapi/v1.yaml");
  writeFileSync(file, [
    "openapi: 3.1.0",
    "paths:",
    "  /things:",
    "    get:",
    "      responses:",
    "        '200':",
    "          description: ok",
    "          headers:",
    "            X-Request-Id:",
    "              required: true",
    "              schema:",
    "                type: string",
    "",
  ].join("\n"));
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(file, [
    "openapi: 3.1.0",
    "paths:",
    "  /things:",
    "    get:",
    "      responses:",
    "        '200':",
    "          description: ok",
    "",
  ].join("\n"));
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "drop header");
  const sha = git(repo, "rev-parse", "HEAD");
  const result = checkClosedSurface(repo, sha, base);
  expect(result.ok, result.lines.join("\n")).toBe(false);
  expect(result.lines.join("\n")).toContain("contracts/openapi/v1.yaml");
});

// R19-12: a test-entry receipt is explicitly not formal issuance.
it("R19-12 tags a test-entry receipt and refuses it as formal issuance", async () => {
  const { verifyReceipt } = await import("../../../gate/driver/verify.mjs") as {
    verifyReceipt: (repo: string, sha: string, opts?: { runner?: string }) => { ok: boolean; lines: string[] };
  };
  expect(typeof verifyReceipt).toBe("function");
  const repo = initRepo("r19-testentry-");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = mkdtempSync(join(tmpdir(), "r19-testentry-runner-"));
  mkdirSync(join(runner, "runs"), { recursive: true });
  const runId = "01R19TESTENTRY0000000000000";
  const text = [
    `gate sha=${sha} base=${sha} run=${runId} driver-tree=abc started=2026-11-30T00:00:00.000Z`,
    "mode=test-entry",
    "secrets pass",
    `GATE PASS ${sha} complete`,
    "",
  ].join("\n");
  const sbom = `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [] })}\n`;
  mkdirSync(join(repo, "reports/gate", sha), { recursive: true });
  writeFileSync(join(repo, "reports/gate", sha, `${runId}.txt`), text);
  writeFileSync(join(repo, "reports/gate", sha, `${runId}.sbom.json`), sbom);
  writeFileSync(join(runner, "runs", `${runId}.txt`), text);
  writeFileSync(join(runner, "runs", `${runId}.sbom.json`), sbom);
  const { doneRecord } = await import("../../../gate/driver/receipt.mjs") as {
    doneRecord: (txt: Buffer, sbom: Buffer) => string;
  };
  writeFileSync(join(runner, "runs", `${runId}.done`), doneRecord(Buffer.from(text), Buffer.from(sbom)));
  git(repo, "add", "reports");
  git(repo, "commit", "--quiet", "-m", "receipt");
  const verified = verifyReceipt(repo, sha, { runner });
  expect(verified.ok).toBe(false);
  expect(verified.lines.join("\n")).toContain("test-entry");
});
