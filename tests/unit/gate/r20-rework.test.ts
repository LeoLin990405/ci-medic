// R20 sentinels. Each case fails on the 2f37f89 driver and passes after the rework.
// R20-01 supervisor scope, R20-02 package imports/exports, R20-03 delivery
// identity, R20-04 recovery mutex, R20-05 trusted red-green, R20-06 monotonic
// cleanup slices, R20-07 empty directories, R20-08 response headers, R20-09
// config barrel and pinned scanner boundary.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { commandBoundPaths } from "../../../gate/driver/command-bind.mjs";
import { confirmExternalScopeEmpty } from "../../../gate/driver/external.mjs";
import { processInspect } from "../../../gate/driver/proc-identity.mjs";
import { openapiVerdict } from "../../../gate/driver/schema.mjs";
import { checkClosedSurface } from "../../../gate/driver/surface.mjs";
import {
  snapshotWorkCopy,
  treeHashOf,
  verifyWorkCopy,
} from "../../../src/shared-kernel/workcopy/index.js";
import { git } from "../../helpers/proc.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const LOCK_HELPER = join(REPO_ROOT, "gate/driver/lock-helper.mjs");

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function uid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function nonZombie(pid: number): boolean {
  if (!(pid > 1)) return false;
  const info = processInspect(pid);
  return info.alive && !info.zombie;
}

function initRepo(name: string): string {
  const repo = mkdtempSync(join(tmpdir(), name));
  git(repo, "init", "--quiet", "-b", "main");
  return repo;
}

function commit(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

// R20-01: the supervisor must find a descendant through the run cwd even when
// the entry's inherited marker is not visible in argv, and must not call a
// zombie "alive".
it("R20-01 reaps a detached descendant through the supervisor boundary", async () => {
  const mod = await import("../../../gate/driver/external.mjs") as {
    reapExternalRun?: (input: {
      marker?: string;
      cwd?: string;
      scopePath?: string;
      targetUid?: number;
      baseline?: number[];
      baselinePids?: number[];
      deadlineMs?: number;
    }) => { ok: boolean; remaining: number };
  };
  expect(typeof mod.reapExternalRun, "supervisor reap is missing").toBe("function");
  const dir = mkdtempSync(join(tmpdir(), "r20-supervise-"));
  const script = "setInterval(() => {}, 1000);";
  const child = spawn(process.execPath, ["-e", script], {
    cwd: dir,
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  const pid = child.pid ?? 0;
  expect(pid).toBeGreaterThan(0);
  child.unref();
  try {
    const result = mod.reapExternalRun?.({ cwd: dir, targetUid: uid(), deadlineMs: 8_000 }) ?? { ok: false, remaining: 1 };
    expect(result.ok, "supervisor did not prove the run cwd empty").toBe(true);
    const until = Date.now() + 3_000;
    while (nonZombie(pid) && Date.now() < until) sleep(20);
    expect(nonZombie(pid), "detached descendant still live after reap").toBe(false);
  } finally {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

it("R20-01 reclaims an interrupted pending record under the same clean-scope proof", () => {
  const root = mkdtempSync(join(tmpdir(), "r20-pending-"));
  const scopes = join(root, "scopes");
  mkdirSync(scopes, { recursive: true });
  const marker = `r20pending${process.pid}`;
  const scopePath = join(scopes, `${marker}.scope`);
  writeFileSync(scopePath, "");
  const scopeFd = openSync(scopePath, "r");
  const scopeInfo = fstatSync(scopeFd);
  closeSync(scopeFd);
  const { dev, ino } = scopeInfo;
  // A runner killed after it wrote the durable pending record but before the
  // entry confirmed the startup handoff must still be recoverable.
  writeFileSync(join(root, "external.quarantine"), `${JSON.stringify({
    marker, scopePath, scopeDev: dev, scopeIno: ino, pending: true, handoff: false, externalUid: uid(),
  })}\n`);
  expect(confirmExternalScopeEmpty(root), "pending record was refused forever").toBe(true);
  expect(existsSync(join(root, "external.quarantine"))).toBe(false);
}, 20_000);

// R20-02: package `imports`/`exports` and candidate-only approved entry files.
it("R20-02 binds package.json imports and exports targets", () => {
  const files = new Map<string, string>([
    ["package.json", JSON.stringify({
      name: "probe",
      imports: { "#core": "./src/core.js" },
      exports: { ".": "./src/index.js" },
    })],
    ["src/core.js", "export const core = 1;\n"],
    ["src/index.js", "export const index = 1;\n"],
    ["node_modules/dep/package.json", JSON.stringify({ name: "dep", exports: { ".": "./lib.js" } })],
    ["node_modules/dep/lib.js", "export const dep = 1;\n"],
    ["entry.mjs", "import \"#core\";\nimport \"dep\";\n"],
  ]);
  const bound = commandBoundPaths(["node", "entry.mjs"], (path) => files.get(path) ?? null);
  expect(bound.unresolved, [...bound.paths].join(",")).toBe(false);
  expect(bound.paths.has("package.json")).toBe(true);
  expect(bound.paths.has("src/core.js")).toBe(true);
  expect(bound.paths.has("src/index.js"), "root exports target was not bound").toBe(true);
  expect(bound.paths.has("node_modules/dep/package.json")).toBe(true);
  expect(bound.paths.has("node_modules/dep/lib.js")).toBe(true);

  const unresolved = commandBoundPaths(["node", "entry.mjs"], (path) => (
    path === "entry.mjs" ? "import \"#missing\";\n" : null
  ));
  expect(unresolved.unresolved, "an unresolvable import mapping was accepted").toBe(true);
});

it("R20-02 accepts an approved candidate-only entry and verifies its full set", async () => {
  const mod = await import("../../../gate/driver/external.mjs") as {
    boundCommand?: (request: Record<string, unknown>, row: Record<string, unknown>) => { unresolved: boolean; drift: boolean };
  };
  expect(typeof mod.boundCommand, "boundCommand is not testable").toBe("function");
  const repo = initRepo("r20-candidate-entry-");
  mkdirSync(join(repo, "gate"), { recursive: true });
  const row = { scenario: "probe", argv: ["node", "new-entry.mjs"], needs: [], timeout_s: 30 };
  writeFileSync(join(repo, "gate/external.json"), `${JSON.stringify({ commands: [row] })}\n`);
  writeFileSync(join(repo, "README.md"), "main\n");
  const mainSha = commit(repo, "main");
  const request = (surfaceApproved: boolean) => ({
    repo, runner: repo, sha: "", mainSha, surfaceApproved,
  });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "probe", imports: { "#core": "./core.js" } }));
  writeFileSync(join(repo, "core.js"), "export const core = 1;\n");
  writeFileSync(join(repo, "new-entry.mjs"), "import \"#core\";\n");
  const sha = commit(repo, "candidate entry");
  const approved = mod.boundCommand?.({ ...request(true), sha }, row);
  expect(approved?.unresolved, "an approved candidate-only entry was refused").toBe(false);
  const unapproved = mod.boundCommand?.({ ...request(false), sha }, row);
  expect(unapproved?.unresolved, "an unapproved new entry was accepted").toBe(true);
});

// R20-03: delivery cleanup is bound to the identity created by copyRecord.
it("R20-03 refuses to clean a delivery directory this run did not create", async () => {
  const mod = await import("../../../gate/driver/external.mjs") as {
    copyRecord?: (repo: string, id: string, source: string) => { path?: string; sha256?: string; error?: string };
    releaseDelivery?: (repo: string, id: string) => boolean;
  };
  expect(typeof mod.copyRecord, "copyRecord is not testable").toBe("function");
  expect(typeof mod.releaseDelivery, "releaseDelivery is not testable").toBe("function");
  const root = mkdtempSync(join(tmpdir(), "r20-delivery-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const source = join(root, "recording.json");
  writeFileSync(source, "{\"frames\":2}\n");
  const copied = mod.copyRecord?.(repo, "own", source) ?? { error: "missing" };
  expect(copied.error, copied.error).toBeUndefined();
  const idDir = `${repo}.gate-external/own`;
  expect(existsSync(join(idDir, "in", "recording.json"))).toBe(true);
  expect(mod.releaseDelivery?.(repo, "own")).toBe(true);
  expect(existsSync(idDir), "owned delivery was not removed").toBe(false);

  // A directory that exists but was never recorded by copyRecord is not ours.
  const victim = join(`${repo}.gate-external`, "victim", "in");
  mkdirSync(victim, { recursive: true });
  writeFileSync(join(victim, "keep.txt"), "keep\n");
  expect(mod.releaseDelivery?.(repo, "victim"), "unowned delivery was cleaned by path").toBe(false);
  expect(existsSync(join(victim, "keep.txt"))).toBe(true);
  expect(mod.releaseDelivery?.(repo, "own"), "a second release removed by path").toBe(false);
});

// R20-04: recovery is serialized by one kernel mutex across claim, publish, release.
it("R20-04 admits at most one recoverer across a stale recovery record", () => {
  const dir = mkdtempSync(join(tmpdir(), "r20-recover-"));
  const lock = join(dir, "mutex");
  writeFileSync(lock, `${JSON.stringify({ pid: 2 ** 30, proc_start: "dead", token: "stale" })}\n`);
  writeFileSync(`${lock}.recover`, `${JSON.stringify({ pid: 2 ** 30, proc_start: "dead", token: "stale-recover" })}\n`);
  const children = Array.from({ length: 4 }, (_, index) => {
    const ready = join(dir, `ready-${index}`);
    return { ready, child: spawn(process.execPath, [LOCK_HELPER, lock, ready], { stdio: ["pipe", "ignore", "ignore"] }) };
  });
  let maxReady = 0;
  try {
    for (let round = 0; round < children.length; round += 1) {
      const deadline = Date.now() + 20_000;
      let owner = -1;
      while (Date.now() < deadline && owner < 0) {
        const ready = children.map((row, index) => (existsSync(row.ready) ? index : -1)).filter((index) => index >= 0);
        maxReady = Math.max(maxReady, ready.length);
        if (ready.length === 1) owner = ready[0] as number;
        else sleep(10);
      }
      expect(owner, "no recoverer acquired the stale record").toBeGreaterThanOrEqual(0);
      expect(children.filter((row) => existsSync(row.ready)).length).toBeLessThanOrEqual(1);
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
  expect(maxReady).toBeLessThanOrEqual(1);
}, 90_000);

// R20-05: workers may start the acceptance child process but may not write the
// report directory or the signing-key mount.
it("R20-05 gives workers /tmp writes and child-process, never the reports or keys", async () => {
  const config = await import("../../../gate/driver/vitest.gate.config.mjs") as {
    workerExecArgv?: (parent: string[]) => string[];
  };
  expect(typeof config.workerExecArgv).toBe("function");
  const worker = config.workerExecArgv?.([
    "--permission",
    "--allow-child-process",
    "--allow-fs-read=*",
    "--allow-fs-write=*",
    "--allow-fs-write=/report",
    "--allow-fs-write=/opt/gate-run-keys",
    "--allow-worker",
  ]) ?? [];
  expect(worker, "worker cannot spawn cimedic/git").toContain("--allow-child-process");
  expect(worker, "worker lost its only writable temp area").toContain("--allow-fs-write=/tmp");
  expect(worker).not.toContain("--allow-fs-write=*");
  expect(worker).not.toContain("--allow-fs-write=/report");
  expect(worker).not.toContain("--allow-fs-write=/opt/gate-run-keys");
});

it("R20-05 proves against the initial base, not B0", async () => {
  const mod = await import("../../../gate/driver/red-green.mjs") as {
    redGreenRefs?: (base: string, runBaseline: string) => { before: string; red: string };
  };
  expect(typeof mod.redGreenRefs, "red-green role refs are not testable").toBe("function");
  const base = "a".repeat(40);
  const b0 = "b".repeat(40);
  expect(mod.redGreenRefs?.(base, b0)).toEqual({ before: base, red: b0 });
});

// R20-06: rm and inspect get slices of one absolute deadline, never the same
// full budget twice.
it("R20-06 splits the removal budget before rm and again before inspect", async () => {
  const mod = await import("../../../gate/driver/execute.mjs") as {
    confirmRemoved?: (
      exec: (argv: string[], opts: { env: Record<string, string>; timeoutMs: number }) => { status: number | null; stdout: string; stderr: string },
      name: string,
      timeoutMs: number,
    ) => boolean;
  };
  expect(typeof mod.confirmRemoved, "confirmRemoved is not testable").toBe("function");
  const calls: Array<{ kind: string; ms: number }> = [];
  const exec = (argv: string[], opts: { timeoutMs: number }) => {
    calls.push({ kind: argv[1] ?? "", ms: opts.timeoutMs });
    if (argv[1] === "rm") sleep(120);
    return { status: 1, stdout: "", stderr: "Error: No such object" };
  };
  const started = performance.now();
  const ok = mod.confirmRemoved?.(exec, "r20-container", 400) ?? false;
  const elapsed = performance.now() - started;
  expect(ok).toBe(true);
  const rm = calls.find((call) => call.kind === "rm");
  const inspect = calls.find((call) => call.kind === "inspect");
  expect(rm, "rm was not attempted").toBeTruthy();
  expect(inspect, "inspect was not attempted").toBeTruthy();
  expect(rm?.ms ?? 0).toBeGreaterThan(0);
  expect(rm?.ms ?? 0).toBeLessThanOrEqual(400);
  expect(inspect?.ms ?? 0).toBeGreaterThan(0);
  // The inspect slice is the remainder after a slow rm, not another full 400ms.
  expect(inspect?.ms ?? 0).toBeLessThan(rm?.ms ?? 0);
  expect(elapsed).toBeLessThan(600);
}, 20_000);

// R20-07: the snapshot has exactly the Git tree; unhashed empty directories are
// neither copied nor accepted.
it("R20-07 drops an empty source subdirectory and rejects one added later", () => {
  const src = mkdtempSync(join(tmpdir(), "r20-workcopy-"));
  writeFileSync(join(src, "note.txt"), "bytes\n");
  mkdirSync(join(src, "empty-extra"));
  const tree = treeHashOf(src);
  expect(tree).toMatch(/^[0-9a-f]{40}$/);
  const lock = { scenarios: [{ id: "s", base_tree: tree, trusted_trees: [] as string[] }] };
  const shot = snapshotWorkCopy(src, lock, "s", "base");
  expect(shot.ok, shot.code).toBe(true);
  const dir = shot.dir ?? "";
  expect(existsSync(join(dir, "empty-extra")), "an unhashed empty directory reached the run").toBe(false);
  expect(verifyWorkCopy(lock, "s", dir, "base").ok).toBe(true);

  chmodSync(dir, 0o700);
  mkdirSync(join(dir, "added-later"));
  expect(verifyWorkCopy(lock, "s", dir, "base").ok, "an unhashed empty directory verified clean").toBe(false);
});

// R20-08: any response-header change on an existing operation needs a new version.
const responseDoc = (headers: Record<string, unknown>): Record<string, unknown> => ({
  openapi: "3.1.0",
  paths: {
    "/things": {
      get: {
        responses: {
          200: { description: "ok", ...(Object.keys(headers).length > 0 ? { headers } : {}) },
        },
      },
    },
  },
});

it("R20-08 requires a new version for added optional and required response headers", () => {
  const base = responseDoc({});
  expect(openapiVerdict(base, responseDoc({ "X-Trace": { schema: { type: "string" } } })), "optional header").toBe("new-version");
  expect(openapiVerdict(base, responseDoc({ "X-Trace": { required: true, schema: { type: "string" } } })), "required header").toBe("new-version");
  const existing = responseDoc({ "X-Trace": { schema: { type: "string" } } });
  expect(openapiVerdict(existing, responseDoc({})), "removed header").toBe("new-version");
  expect(openapiVerdict(existing, responseDoc({ "X-Trace": { schema: { type: "integer" } } })), "changed schema").toBe("new-version");
});

it("R20-08 closed-surface rejects an added optional response header", () => {
  const repo = initRepo("r20-openapi-");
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
    "",
  ].join("\n"));
  const base = commit(repo, "base");
  writeFileSync(file, [
    "openapi: 3.1.0",
    "paths:",
    "  /things:",
    "    get:",
    "      responses:",
    "        '200':",
    "          description: ok",
    "          headers:",
    "            X-Trace:",
    "              schema:",
    "                type: string",
    "",
  ].join("\n"));
  const sha = commit(repo, "optional header");
  const result = checkClosedSurface(repo, sha, base);
  expect(result.ok, result.lines.join("\n")).toBe(false);
  expect(result.lines.join("\n")).toContain("contracts/openapi/v1.yaml");
});

// R20-09: the frozen configuration barrel and the scanner execution boundary.
it("R20-09 exposes the config key and flag tables from the frozen barrel", async () => {
  let barrel: Record<string, unknown>;
  try {
    barrel = await import("../../../src/infra/config/index.js") as Record<string, unknown>;
  } catch (error) {
    throw new Error(`config barrel missing: ${error instanceof Error ? error.message : String(error)}`);
  }
  expect(typeof barrel["configKeyTable"]).toBe("function");
  expect(typeof barrel["flagTable"]).toBe("function");
  expect(typeof barrel["loadConfig"]).toBe("function");
  const keys = (barrel["configKeyTable"] as () => Array<{ name: string }>)();
  expect(keys.some((row) => row.name === "CIMEDIC_CONFIG")).toBe(true);
  const infra = await import("../../../src/infra/index.js") as Record<string, unknown>;
  expect(typeof infra["configKeyTable"]).toBe("function");
});

it("R20-09 re-verifies the pinned scanner object at the execution boundary", async () => {
  const mod = await import("../../../gate/driver/execute.mjs") as {
    gitleaksExecutable?: (bin: string, digests: Set<string>) => {
      path: string;
      error?: string;
      dev?: number;
      ino?: number;
      digest?: string;
    };
    verifyPinnedBinary?: (pinned: { path: string; dev: number; ino: number; digest: string }) => boolean;
  };
  expect(typeof mod.verifyPinnedBinary, "scanner boundary check is missing").toBe("function");
  const dir = mkdtempSync(join(tmpdir(), "r20-gitleaks-"));
  const bin = join(dir, "gitleaks");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  const digest = sha256(readFileSync(bin));
  const pinned = mod.gitleaksExecutable?.(bin, new Set([digest]));
  expect(pinned?.path).toBe(bin);
  expect(typeof pinned?.dev).toBe("number");
  expect(typeof pinned?.ino).toBe("number");
  expect(mod.verifyPinnedBinary?.({
    path: bin, dev: pinned?.dev ?? -1, ino: pinned?.ino ?? -1, digest: pinned?.digest ?? "",
  })).toBe(true);
  writeFileSync(bin, "#!/bin/sh\nprintf 'swapped\\n'\n");
  expect(mod.verifyPinnedBinary?.({
    path: bin, dev: pinned?.dev ?? -1, ino: pinned?.ino ?? -1, digest: pinned?.digest ?? "",
  }), "a swapped scanner binary was accepted").toBe(false);
  rmSync(dir, { recursive: true, force: true });
});
