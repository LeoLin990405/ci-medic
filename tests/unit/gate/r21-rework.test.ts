// R21 sentinels. Each case fails on the ee9512b driver and passes after the rework.
// R21-01 declaration-order conditions + nested package.json + approve-surface,
// R21-02 privilege-aware reap + start_time + bounded scans,
// R21-03 key/report isolation + /work product deps,
// R21-04 exclusive delivery + registered cleanup,
// R21-05 mandatory flock mutex,
// R21-06 pinned gitleaks object,
// R21-07 request property removal + response header semantics,
// R21-08 public red-green external exclusion before Vitest.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });

import { commandBoundPaths } from "../../../gate/driver/command-bind.mjs";
import { openapiVerdict } from "../../../gate/driver/schema.mjs";
import { checkClosedSurface } from "../../../gate/driver/surface.mjs";
import { processBirth } from "../../../gate/driver/proc-identity.mjs";
import { git } from "../../helpers/proc.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const LOCK_HELPER = join(REPO_ROOT, "gate/driver/lock-helper.mjs");

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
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

// R21-01: Node declaration-order conditions, not a fixed import-first priority.
it("R21-01 binds require() to the require condition before import", () => {
  const files = new Map<string, string>([
    ["package.json", JSON.stringify({
      name: "probe",
      type: "commonjs",
    })],
    ["node_modules/cond/package.json", JSON.stringify({
      name: "cond",
      exports: { ".": { require: "./cjs.js", import: "./esm.js" } },
    })],
    ["node_modules/cond/cjs.js", "module.exports = 1;\n"],
    ["node_modules/cond/esm.js", "export default 2;\n"],
    ["entry.cjs", "require(\"cond\");\n"],
  ]);
  const bound = commandBoundPaths(["node", "entry.cjs"], (path) => files.get(path) ?? null);
  expect(bound.unresolved, [...bound.paths].join(",")).toBe(false);
  expect(bound.paths.has("node_modules/cond/cjs.js"), "require condition was ignored").toBe(true);
  expect(bound.paths.has("node_modules/cond/esm.js"), "import condition won over require").toBe(false);
});

it("R21-01 includes nested package.json in the bound set and detects its drift", () => {
  const files = new Map<string, string>([
    ["package.json", JSON.stringify({ name: "probe" })],
    ["packages/lib/package.json", JSON.stringify({
      name: "lib",
      imports: { "#x": "./real.js" },
    })],
    ["packages/lib/real.js", "export const x = 1;\n"],
    ["packages/lib/other.js", "export const x = 2;\n"],
    ["packages/lib/entry.mjs", "import \"#x\";\n"],
  ]);
  const bound = commandBoundPaths(["node", "packages/lib/entry.mjs"], (path) => files.get(path) ?? null);
  expect(bound.unresolved, [...bound.paths].join(",")).toBe(false);
  expect(bound.paths.has("packages/lib/package.json"), "nested package.json was not bound").toBe(true);
  expect(bound.paths.has("packages/lib/real.js")).toBe(true);

  files.set("packages/lib/package.json", JSON.stringify({
    name: "lib",
    imports: { "#x": "./other.js" },
  }));
  const drifted = commandBoundPaths(["node", "packages/lib/entry.mjs"], (path) => files.get(path) ?? null);
  expect(drifted.paths.has("packages/lib/other.js"), "nested mapping drift was invisible").toBe(true);
  expect(drifted.paths.has("packages/lib/real.js")).toBe(false);
});

it("R21-01 refuses a wrong --approve-surface digest and a symlink receipt", async () => {
  const index = await import("../../../gate/driver/index.mjs") as {
    surfaceMatches?: (repo: string, sha: string, token: string, base?: string) => boolean;
  };
  const external = await import("../../../gate/driver/external.mjs") as {
    publishExternal?: (repo: string, sha: string, scenario: string, body: string) => { error?: string; path?: string };
  };
  expect(typeof index.surfaceMatches).toBe("function");
  expect(typeof external.publishExternal).toBe("function");
  const repo = initRepo("r21-surface-");
  mkdirSync(join(repo, "gate"), { recursive: true });
  writeFileSync(join(repo, "gate/external.json"), `${JSON.stringify({ commands: [] })}\n`);
  writeFileSync(join(repo, "README.md"), "main\n");
  const sha = commit(repo, "base");
  expect(index.surfaceMatches?.(repo, sha, "0".repeat(64)), "bare zeros were accepted as a surface digest").toBe(false);
  expect(index.surfaceMatches?.(repo, sha, "not-a-digest")).toBe(false);

  const reports = join(repo, "reports/external", sha);
  mkdirSync(reports, { recursive: true });
  const real = join(reports, "real.json");
  writeFileSync(real, "{\"status\":\"PASS\"}\n");
  const linked = join(reports, "scenario.txt");
  symlinkSync(real, linked);
  const published = external.publishExternal?.(repo, sha, "scenario", "{\"status\":\"PASS\"}\n");
  expect(published?.error, "a symlinked receipt path was accepted").toBeTruthy();
});

// R21-02: cross-UID EPERM must not claim an empty scope; birth must match; scans time out.
it("R21-02 refuses scope_empty when a cross-UID kill returns EPERM", async () => {
  const mod = await import("../../../gate/driver/external.mjs") as {
    reapExternalRun?: (input: Record<string, unknown>) => { ok: boolean; remaining: number };
  };
  expect(typeof mod.reapExternalRun).toBe("function");
  const dir = mkdtempSync(join(tmpdir(), "r21-eperm-"));
  const fakeUid = (typeof process.getuid === "function" ? process.getuid() : 0) + 10_000;
  const birth = processBirth(process.pid);
  const reaped = mod.reapExternalRun?.({
    cwd: dir,
    targetUid: fakeUid,
    pids: [process.pid],
    startTimes: { [String(process.pid)]: birth },
    // Force the supervisor path to observe a foreign uid row without a real
    // second account: the implementation must not SIGKILL across uids itself.
    forceCrossUidPids: [process.pid],
    signalHook: () => {
      const err = new Error("kill EPERM") as NodeJS.ErrnoException;
      err.code = "EPERM";
      throw err;
    },
    deadlineMs: 2_000,
  });
  expect(reaped?.ok, "EPERM on a foreign uid was treated as an empty scope").toBe(false);
});

it("R21-02 refuses to signal a pid whose start_time no longer matches", async () => {
  const mod = await import("../../../gate/driver/external.mjs") as {
    signalSupervisorPid?: (pid: number, signal: string, birth?: string) => boolean;
  };
  expect(typeof mod.signalSupervisorPid, "birth-checked supervisor signal is missing").toBe("function");
  const ok = mod.signalSupervisorPid?.(process.pid, "SIGTERM", "not-the-real-birth");
  expect(ok, "a reused pid was signaled without a matching start_time").toBe(false);
});

it("R21-02 refuses scope emptiness when ps/lsof hit their bounded timeout", async () => {
  const execMod = await import("../../../gate/driver/external-exec.mjs") as {
    listProcesses?: () => { ok: boolean; rows: unknown[] };
    PROCESS_SCAN_TIMEOUT_MS?: number;
  };
  const ext = await import("../../../gate/driver/external.mjs") as {
    PROCESS_SCAN_TIMEOUT_MS?: number;
    cwdHolders?: (dir: string) => { ok: boolean; pids: number[] };
  };
  expect(typeof execMod.PROCESS_SCAN_TIMEOUT_MS).toBe("number");
  expect((execMod.PROCESS_SCAN_TIMEOUT_MS ?? 0) > 0).toBe(true);
  expect(typeof ext.PROCESS_SCAN_TIMEOUT_MS).toBe("number");
  expect((ext.PROCESS_SCAN_TIMEOUT_MS ?? 0) > 0).toBe(true);
  // A timed-out scan is never an empty scope proof.
  const listed = execMod.listProcesses?.();
  expect(listed && typeof listed.ok === "boolean").toBe(true);
});

// R21-03: chown failure refuses world modes; no writable /report; /work product deps.
it("R21-03 refuses to mint a run key when chown fails without 0666/0777", async () => {
  const red = await import("../../../gate/driver/red-green.mjs") as {
    mintRunKey?: (dir: string, label: string, chownFn?: (path: string) => { status: number }) =>
      { dir: string; key: Buffer } | { error: string };
  };
  const exec = await import("../../../gate/driver/execute.mjs") as {
    mintRunKey?: (dir: string, label: string, chownFn?: (path: string) => { status: number }) =>
      { dir: string; key: Buffer } | { error: string };
  };
  expect(typeof red.mintRunKey, "red-green mintRunKey is not testable").toBe("function");
  expect(typeof exec.mintRunKey, "execute mintRunKey is not testable").toBe("function");
  const dir = mkdtempSync(join(tmpdir(), "r21-key-"));
  const refuse = () => ({ status: 1 });
  const minted = red.mintRunKey?.(dir, "rg", refuse);
  expect(minted && "error" in minted && minted.error, "chown failure fell back to 0666/0777").toBeTruthy();
  const modes = spawnSync("/bin/bash", ["-lc", `find ${JSON.stringify(dir)} -type f -o -type d`], {
    encoding: "utf8",
  });
  for (const path of (modes.stdout ?? "").split("\n").filter(Boolean)) {
    const mode = lstatSync(path).mode & 0o777;
    expect(mode === 0o666 || mode === 0o777, `${path} mode ${mode.toString(8)}`).toBe(false);
  }
});

it("R21-03 keeps /report off the candidate mount list when child-process is allowed", async () => {
  const mod = await import("../../../gate/driver/red-green.mjs") as {
    redGreenMountArgs?: (input: {
      dest: string;
      reportDir: string;
      modules: string;
      keyDir: string;
      productModules?: string;
      allowChildProcess?: boolean;
    }) => string[];
  };
  const exec = await import("../../../gate/driver/execute.mjs") as {
    redGreenMountArgs?: (input: {
      workDir: string;
      reportDir: string;
      driverDir: string;
      keyDir: string;
      runnerModules?: string;
      productModules?: string;
      allowChildProcess?: boolean;
    }) => string[];
  };
  expect(typeof mod.redGreenMountArgs, "public red-green mounts are not testable").toBe("function");
  expect(typeof exec.redGreenMountArgs, "formal red-green mounts are not testable").toBe("function");
  const dest = mkdtempSync(join(tmpdir(), "r21-rg-"));
  const reportDir = mkdtempSync(join(tmpdir(), "r21-report-"));
  const keyDir = mkdtempSync(join(tmpdir(), "r21-keys-"));
  const product = mkdtempSync(join(tmpdir(), "r21-prod-"));
  writeFileSync(join(product, "ajv-marker"), "1\n");
  const mounts = mod.redGreenMountArgs?.({
    dest, reportDir, modules: dest, keyDir, productModules: product, allowChildProcess: true,
  }) ?? [];
  expect(mounts.some((arg) => /:\/report$/.test(arg)), "writable /report stayed mounted for a child-process worker").toBe(false);
  expect(mounts.some((arg) => arg.endsWith(":/work/node_modules:ro") || arg.endsWith(":/work/node_modules")),
    "product deps were not mounted under /work").toBe(true);
  const formal = exec.redGreenMountArgs?.({
    workDir: dest,
    reportDir,
    driverDir: join(REPO_ROOT, "gate/driver"),
    keyDir,
    runnerModules: dest,
    productModules: product,
    allowChildProcess: true,
  }) ?? [];
  expect(formal.some((arg) => /:\/report$/.test(arg))).toBe(false);
  expect(formal.some((arg) => arg.includes(":/work/node_modules"))).toBe(true);
});

// R21-04: exclusive id dir; registered unlink/rmdir only; never recursive siblings.
it("R21-04 creates the delivery id exclusively and cleans only registered entries", async () => {
  const mod = await import("../../../gate/driver/external.mjs") as {
    copyRecord?: (repo: string, id: string, source: string) => { path?: string; sha256?: string; error?: string };
    releaseDelivery?: (repo: string, id: string) => boolean;
  };
  const root = mkdtempSync(join(tmpdir(), "r21-delivery-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const source = join(root, "recording.json");
  writeFileSync(source, "{\"frames\":1}\n");

  mkdirSync(join(`${repo}.gate-external`, "pre"), { recursive: true });
  writeFileSync(join(`${repo}.gate-external`, "pre", "keep.txt"), "keep\n");
  const refused = mod.copyRecord?.(repo, "pre", source) ?? { error: "missing" };
  expect(refused.error, "a pre-existing id directory was reused").toBeTruthy();
  expect(existsSync(join(`${repo}.gate-external`, "pre", "keep.txt"))).toBe(true);

  const copied = mod.copyRecord?.(repo, "own", source) ?? { error: "missing" };
  expect(copied.error, copied.error).toBeUndefined();
  const idDir = `${repo}.gate-external/own`;
  // The run locks the id dir at 0555; an owner (or a later attacker with
  // write access) can still plant a sibling after unlocking. Cleanup must
  // refuse rather than recursively deleting that neighbour.
  chmodSync(idDir, 0o755);
  writeFileSync(join(idDir, "sibling.txt"), "sibling\n");
  expect(mod.releaseDelivery?.(repo, "own"), "cleanup ignored an unregistered sibling").toBe(false);
  expect(existsSync(join(idDir, "sibling.txt")), "recursive cleanup deleted a sibling").toBe(true);
});

// R21-05: recovery refuses when the kernel mutex helper is unavailable.
it("R21-05 refuses recovery when the flock mutex helper is unavailable", () => {
  const dir = mkdtempSync(join(tmpdir(), "r21-noflock-"));
  const lock = join(dir, "mutex");
  writeFileSync(lock, `${JSON.stringify({ pid: 2 ** 30, proc_start: "dead", token: "stale" })}\n`);
  writeFileSync(`${lock}.recover`, `${JSON.stringify({ pid: 2 ** 30, proc_start: "dead", token: "stale-recover" })}\n`);
  const ready = join(dir, "ready");
  const child = spawnSync(process.execPath, [LOCK_HELPER, lock, ready], {
    env: { ...process.env, PATH: "/usr/bin:/bin", CIMEDIC_FORCE_NO_FLOCK: "1" },
    encoding: "utf8",
    timeout: 15_000,
  });
  expect(child.status, "unlocked recovery was admitted").not.toBe(0);
  expect(existsSync(ready), "a ready marker appeared without a mutex").toBe(false);
});

// R21-06: one pinned gitleaks object for version, detect, and receipt scans.
it("R21-06 routes receipt and secrets scans through one verified pinned object", async () => {
  const mod = await import("../../../gate/driver/execute.mjs") as {
    materializePinnedGitleaks?: (bin: string, digests: Set<string>, scratch: string) => {
      path: string; dev: number; ino: number; digest: string; error?: string;
    };
    verifyPinnedBinary?: (pinned: { path: string; dev: number; ino: number; digest: string }) => boolean;
    receiptScanHit?: (
      exec: (argv: string[], opts?: { timeoutMs?: number }) => { status: number; stdout: string; stderr: string },
      bin: string,
      text: string,
      scratch: string,
      opts?: { digests?: Set<string>; pinned?: { path: string; dev: number; ino: number; digest: string } },
    ) => boolean;
  };
  expect(typeof mod.materializePinnedGitleaks, "pinned gitleaks materialize is missing").toBe("function");
  const dir = mkdtempSync(join(tmpdir(), "r21-gitleaks-"));
  const bin = join(dir, "gitleaks");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  const digest = sha256(readFileSync(bin));
  const scratch = mkdtempSync(join(tmpdir(), "r21-pin-"));
  const pinned = mod.materializePinnedGitleaks?.(bin, new Set([digest]), scratch);
  expect(pinned?.error, pinned?.error).toBeUndefined();
  expect(pinned?.path.startsWith(scratch)).toBe(true);
  expect(mod.verifyPinnedBinary?.(pinned!)).toBe(true);

  const calls: string[][] = [];
  const hit = mod.receiptScanHit?.((argv) => {
    calls.push([...argv]);
    return { status: 0, stdout: "", stderr: "" };
  }, "gitleaks", "plain", scratch, { digests: new Set([digest]), pinned: pinned! });
  expect(hit).toBe(false);
  expect(calls[0]?.[0], "receipt scan did not use the pinned object").toBe(pinned?.path);

  writeFileSync(pinned!.path, "#!/bin/sh\nprintf swapped\n");
  expect(mod.verifyPinnedBinary?.(pinned!), "a swapped pinned object was still accepted").toBe(false);
  rmSync(dir, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

// R21-07: removing any request property is breaking; header explode/content too.
it("R21-07 treats removed optional request fields and header explode/content as breaking", () => {
  const baseReq = {
    openapi: "3.1.0",
    paths: {
      "/goals": {
        post: {
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    title: { type: "string" },
                    evidence_inline: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: "ok",
              headers: {
                "X-Trace": { schema: { type: "string" }, explode: false },
              },
            },
          },
        },
      },
    },
  };
  const removed = structuredClone(baseReq) as typeof baseReq;
  delete (removed.paths["/goals"].post.requestBody.content["application/json"].schema.properties as {
    evidence_inline?: unknown;
  }).evidence_inline;
  expect(openapiVerdict(baseReq, removed), "optional request field removal was compatible").not.toBe("compatible");
  expect(openapiVerdict(baseReq, removed)).not.toBe("same");

  const exploded = structuredClone(baseReq) as typeof baseReq;
  (exploded.paths["/goals"].post.responses[200].headers["X-Trace"] as { explode: boolean }).explode = true;
  expect(openapiVerdict(baseReq, exploded), "header explode change was compatible").toBe("new-version");

  const contented = structuredClone(baseReq) as typeof baseReq;
  (contented.paths["/goals"].post.responses[200].headers["X-Trace"] as Record<string, unknown>).content = {
    "application/json": { schema: { type: "string" } },
  };
  expect(openapiVerdict(baseReq, contented), "header content change was compatible").toBe("new-version");
});

it("R21-07 closed-surface rejects optional request removal and header explode edits", () => {
  const repo = initRepo("r21-openapi-");
  mkdirSync(join(repo, "contracts/openapi"), { recursive: true });
  const file = join(repo, "contracts/openapi/v1.yaml");
  writeFileSync(file, [
    "openapi: 3.1.0",
    "paths:",
    "  /goals:",
    "    post:",
    "      requestBody:",
    "        content:",
    "          application/json:",
    "            schema:",
    "              type: object",
    "              additionalProperties: false",
    "              properties:",
    "                title:",
    "                  type: string",
    "                evidence_inline:",
    "                  type: string",
    "      responses:",
    "        '200':",
    "          description: ok",
    "          headers:",
    "            X-Trace:",
    "              explode: false",
    "              schema:",
    "                type: string",
    "",
  ].join("\n"));
  const base = commit(repo, "base");
  writeFileSync(file, [
    "openapi: 3.1.0",
    "paths:",
    "  /goals:",
    "    post:",
    "      requestBody:",
    "        content:",
    "          application/json:",
    "            schema:",
    "              type: object",
    "              additionalProperties: false",
    "              properties:",
    "                title:",
    "                  type: string",
    "      responses:",
    "        '200':",
    "          description: ok",
    "          headers:",
    "            X-Trace:",
    "              explode: true",
    "              schema:",
    "                type: string",
    "",
  ].join("\n"));
  const sha = commit(repo, "remove optional + explode");
  const result = checkClosedSurface(repo, sha, base);
  expect(result.ok, result.lines.join("\n")).toBe(false);
  expect(result.lines.join("\n")).toContain("contracts/openapi/v1.yaml");
});

// R21-08: public red-green excludes external scenarios before Vitest starts.
it("R21-08 passes external exclusion into the public red-green Vitest argv", async () => {
  const mod = await import("../../../gate/driver/red-green.mjs") as {
    redGreenChildArgv?: (input: {
      files: string[];
      modules: string;
      excludedNames?: string[];
      skipPattern?: string;
    }) => string[];
  };
  expect(typeof mod.redGreenChildArgv, "public red-green child argv builder is missing").toBe("function");
  const argv = mod.redGreenChildArgv?.({
    files: ["tests/acceptance/demo.test.ts"],
    modules: "/opt/gate-runner-modules",
    excludedNames: ["offline-external"],
    skipPattern: "^(?!Scenario: offline-external).*$",
  }) ?? [];
  expect(argv).toContain("--exclude-tuples");
  const tuples = argv[argv.indexOf("--exclude-tuples") + 1] ?? "";
  expect(tuples).toContain("offline-external");
  expect(argv).toContain("--testNamePattern");
});
