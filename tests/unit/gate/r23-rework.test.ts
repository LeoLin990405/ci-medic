// R23 sentinels. Each case fails on the 818bb952 driver and passes after the rework.
// R23-01: an unresolved/unknown target uid (-1/NaN) is never a proven same-uid
// run, so the privileged lsof proof is forced instead of libproc//proc.
// R23-02: a /proc entry that cannot be read (EACCES/EPERM) is never an empty
// scope; only ENOENT/ESRCH may be skipped.
// R23-03: createRequire/require.resolve are not statically bound, and a package
// without `main`/`exports` loads index.js, not a non-Node `module` field.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

import { commandBoundPaths } from "../../../gate/driver/command-bind.mjs";

function uid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
}

function reader(root: string): (path: string) => string | null {
  return (path) => {
    try {
      return readFileSync(join(root, path), "utf8");
    } catch {
      return null;
    }
  };
}

type HolderScan = (target: string, opts?: Record<string, unknown>) => { ok: boolean; pids: number[] };

type ExtModule = {
  isProvenSameUid?: (targetUid: number, mine: number) => boolean;
  reapExternalRun?: (input: Record<string, unknown>) => { ok: boolean; remaining: number };
  cwdHolders?: HolderScan;
  scopeFileHolders?: HolderScan;
  confirmExternalScopeEmpty?: (root: string, deps?: Record<string, unknown>) => boolean;
};

type ExecModule = {
  otherUser?: (payload: Record<string, unknown>) => boolean;
  proveLive?: (
    payload: Record<string, unknown>,
    childPid: number,
    marker: string,
    cwd: string | undefined,
    deps?: Record<string, unknown>,
  ) => Promise<boolean>;
  cwdHolders?: HolderScan;
  scopeHolders?: HolderScan;
};

const extMod = () => import("../../../gate/driver/external.mjs") as Promise<ExtModule>;
const execMod = () => import("../../../gate/driver/external-exec.mjs") as Promise<ExecModule>;

function failingLsof(): Record<string, unknown> {
  return { error: errno("ENOENT"), status: null, signal: null, stdout: "" };
}

function quarantineFixture(): { root: string; marker: string; scopePath: string; dev: number; ino: number } {
  const root = mkdtempSync(join(tmpdir(), "r23-quarantine-"));
  const marker = `r23q${process.pid}`;
  const scopePath = join(root, `${marker}.scope`);
  writeFileSync(scopePath, "");
  const st = statSync(scopePath);
  return { root, marker, scopePath, dev: st.dev, ino: st.ino };
}

function writeQuarantine(fixture: { root: string; marker: string; scopePath: string; dev: number; ino: number }, externalUid: number): void {
  writeFileSync(join(fixture.root, "external.quarantine"), `${JSON.stringify({
    marker: fixture.marker,
    scopePath: fixture.scopePath,
    scopeDev: fixture.dev,
    scopeIno: fixture.ino,
    pending: true,
    handoff: false,
    externalUid,
  })}\n`);
}

// R23-01: `-1` is not "same uid"; the supervisor must pass crossUid:true so
// libproc (which cannot see another uid) is never used as the proof.
it("R23-01 forces the cross-UID proof for an unresolved target uid in the reaper", async () => {
  const ext = await extMod();
  expect(typeof ext.reapExternalRun, "reapExternalRun is missing").toBe("function");
  const dir = mkdtempSync(join(tmpdir(), "r23-reap-"));
  const scopePath = join(dir, "scope");
  writeFileSync(scopePath, "");
  const calls: Array<{ which: string; crossUid: unknown }> = [];
  const scan = (which: string): HolderScan => (_target, opts) => {
    calls.push({ which, crossUid: opts?.crossUid });
    return { ok: true, pids: [] };
  };
  try {
    const result = ext.reapExternalRun?.({
      cwd: dir,
      scopePath,
      targetUid: -1,
      deadlineMs: 2_000,
      cwdHolders: scan("cwd"),
      scopeFileHolders: scan("scope"),
    }) ?? { ok: false, remaining: 1 };
    expect(result.ok, "an unresolved uid was treated as a clean scope").toBe(true);
    expect(calls.length, "the supervisor scan was not exercised").toBeGreaterThanOrEqual(2);
    expect(calls.map((call) => call.crossUid), "an unresolved uid used the same-uid fast scan")
      .toEqual(calls.map(() => true));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("R23-01 keeps the fast proof for a proven same uid in the reaper", async () => {
  const ext = await extMod();
  const dir = mkdtempSync(join(tmpdir(), "r23-reap-same-"));
  const scopePath = join(dir, "scope");
  writeFileSync(scopePath, "");
  const calls: unknown[] = [];
  const scan = (): HolderScan => (_target, opts) => {
    calls.push(opts?.crossUid);
    return { ok: true, pids: [] };
  };
  try {
    ext.reapExternalRun?.({
      cwd: dir,
      scopePath,
      targetUid: uid(),
      deadlineMs: 2_000,
      cwdHolders: scan(),
      scopeFileHolders: scan(),
    });
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls, "a proven same uid was forced onto the privileged scan").toEqual(calls.map(() => false));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("R23-01 refuses quarantine release when the unresolved uid's lsof proof fails", async () => {
  const ext = await extMod();
  expect(typeof ext.confirmExternalScopeEmpty, "confirmExternalScopeEmpty is missing").toBe("function");
  const fixture = quarantineFixture();
  const calls: Array<Record<string, unknown> | undefined> = [];
  try {
    writeQuarantine(fixture, -1);
    const released = ext.confirmExternalScopeEmpty?.(fixture.root, {
      scopeFileHolders: (_path: string, opts?: Record<string, unknown>) => {
        calls.push(opts);
        return { ok: false, pids: [] };
      },
    });
    expect(released, "an unresolved uid released quarantine without a descriptor proof").toBe(false);
    expect(calls.length, "the quarantine descriptor scan was bypassed").toBeGreaterThan(0);
    expect(calls[0]?.crossUid, "an unresolved uid used the same-uid descriptor scan").toBe(true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("R23-01 uses the same-uid descriptor proof only for a proven same uid", async () => {
  const ext = await extMod();
  const fixture = quarantineFixture();
  const calls: Array<Record<string, unknown> | undefined> = [];
  try {
    writeQuarantine(fixture, uid());
    const released = ext.confirmExternalScopeEmpty?.(fixture.root, {
      scopeFileHolders: (_path: string, opts?: Record<string, unknown>) => {
        calls.push(opts);
        return { ok: true, pids: [] };
      },
    });
    expect(released, "a clean same-uid scope did not release quarantine").toBe(true);
    expect(calls.length, "the same-uid descriptor scan was not used").toBe(1);
    expect(calls[0]?.crossUid, "a proven same uid was forced onto lsof").toBe(false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

// R23-01 external-exec: it runs AS the target user, so only an explicit
// unresolved/mismatched externalUid may force the cross-UID scan.
it("R23-01 classifies the entry as another user only for an unresolved externalUid", async () => {
  const exec = await execMod();
  expect(typeof exec.otherUser, "otherUser is missing").toBe("function");
  const mine = uid();
  expect(exec.otherUser?.({ externalUid: -1 }), "externalUid=-1 was treated as the same user").toBe(true);
  expect(exec.otherUser?.({ externalUid: mine }), "externalUid=mine was treated as another user").toBe(false);
  expect(exec.otherUser?.({ externalUid: mine + 7 }), "a foreign externalUid was treated as the same user").toBe(true);
  expect(exec.otherUser?.({ externalUid: undefined }), "an absent externalUid was treated as another user").toBe(false);
});

it("R23-01 forces cross-UID holder proofs in proveLive when externalUid is -1", async () => {
  const exec = await execMod();
  expect(typeof exec.proveLive, "proveLive is missing").toBe("function");
  const dir = mkdtempSync(join(tmpdir(), "r23-provelive-"));
  const crossUids: unknown[] = [];
  const holders: HolderScan = (_target, opts) => {
    crossUids.push(opts?.crossUid);
    return { ok: true, pids: [] };
  };
  try {
    const proven = await exec.proveLive?.(
      { externalUid: -1, marker: "", scopePath: join(dir, "scope") },
      0,
      "",
      dir,
      {
        listProcesses: () => ({ ok: true, rows: [] }),
        cwdHolders: holders,
        scopeHolders: holders,
      },
    );
    expect(proven, "an unresolved uid failed its own cleanup proof").toBe(true);
    expect(crossUids.length).toBeGreaterThanOrEqual(4);
    expect(crossUids, "proveLive used the same-uid fast scan for externalUid=-1")
      .toEqual(crossUids.map(() => true));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// R23-02: EACCES/EPERM while reading /proc is unproven, not "no holder".
it("R23-02 fails the Linux cwd scan closed on EACCES instead of an empty set", async () => {
  const ext = await extMod();
  const dir = mkdtempSync(join(tmpdir(), "r23-proc-cwd-"));
  try {
    const scan = ext.cwdHolders?.(dir, {
      platform: "linux",
      readdirSync: () => ["4242"],
      readlinkSync: () => { throw errno("EACCES"); },
      statSync: () => { throw errno("EACCES"); },
      lsof: failingLsof,
    }) ?? { ok: true, pids: [] };
    expect(scan.ok, "an unreadable /proc/<pid>/cwd was reported as an empty scope").toBe(false);
    expect(scan.pids).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("R23-02 fails the external scope-fd scan closed on EACCES", async () => {
  const ext = await extMod();
  const exec = await execMod();
  const dir = mkdtempSync(join(tmpdir(), "r23-proc-fd-"));
  const scopePath = join(dir, "scope");
  writeFileSync(scopePath, "");
  const opts = {
    platform: "linux",
    readdirSync: (path: string) => (path === "/proc" ? ["4242"] : ["9"]),
    readlinkSync: () => { throw errno("EACCES"); },
    statSync: () => { throw errno("EACCES"); },
    lsof: failingLsof,
  };
  try {
    const extScan = ext.scopeFileHolders?.(scopePath, opts) ?? { ok: true, pids: [] };
    const execScan = exec.scopeHolders?.(scopePath, opts) ?? { ok: true, pids: [] };
    expect(extScan.ok, "external.mjs treated an unreadable scope fd as empty").toBe(false);
    expect(execScan.ok, "external-exec.mjs treated an unreadable scope fd as empty").toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("R23-02 fails the external-exec Linux cwd scan closed on EACCES", async () => {
  const exec = await execMod();
  const dir = mkdtempSync(join(tmpdir(), "r23-proc-exec-cwd-"));
  try {
    const scan = exec.cwdHolders?.(dir, {
      platform: "linux",
      readdirSync: () => ["4242"],
      readlinkSync: () => { throw errno("EACCES"); },
      statSync: () => { throw errno("EACCES"); },
      lsof: failingLsof,
    }) ?? { ok: true, pids: [] };
    expect(scan.ok, "an unreadable /proc/<pid>/cwd was reported as an empty scope").toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("R23-02 skips only an exited pid, never an unreadable one", async () => {
  const ext = await extMod();
  const dir = mkdtempSync(join(tmpdir(), "r23-proc-race-"));
  const real = realpathSync(dir);
  try {
    const scan = ext.cwdHolders?.(dir, {
      platform: "linux",
      readdirSync: () => ["11", "22"],
      readlinkSync: (path: string) => {
        if (path === "/proc/11/cwd") throw errno("ENOENT");
        if (path === "/proc/22/cwd") return real;
        throw errno("ESRCH");
      },
      statSync: () => { throw errno("ENOENT"); },
      lsof: failingLsof,
    }) ?? { ok: false, pids: [] };
    expect(scan.ok, "an exited pid made the whole scan unproven").toBe(true);
    expect(scan.pids, "the readable holder was not reported").toEqual([22]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// R23-03: a createRequire/require.resolve target is outside the bound set.
it("R23-03 marks createRequire and require.resolve entries unresolved", () => {
  const root = mkdtempSync(join(tmpdir(), "r23-create-require-"));
  try {
    writeTree(root, {
      "package.json": JSON.stringify({ name: "probe", type: "module" }),
      "hidden.cjs": "module.exports = 1;\n",
      "entry.mjs": "import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)('./hidden.cjs');\n",
      "entry.cjs": "require.resolve('./hidden.cjs');\n",
    });
    for (const entry of ["entry.mjs", "entry.cjs"]) {
      const bound = commandBoundPaths(["node", entry], reader(root));
      expect(bound.unresolved, `${entry}: a statically unbounded loader was accepted`).toBe(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("R23-03 binds index.js when a dependency declares only a non-Node module field", () => {
  const root = mkdtempSync(join(tmpdir(), "r23-module-field-"));
  try {
    writeTree(root, {
      "package.json": JSON.stringify({ name: "probe", type: "commonjs" }),
      "node_modules/p/package.json": JSON.stringify({ name: "p", module: "./b.js" }),
      "node_modules/p/index.js": "module.exports = 'index';\n",
      "node_modules/p/b.js": "module.exports = 'b';\n",
      "entry.cjs": "require('p');\n",
    });
    const bound = commandBoundPaths(["node", "entry.cjs"], reader(root));
    const listed = [...bound.paths].join(",");
    expect(bound.unresolved, listed).toBe(false);
    expect(bound.paths.has("node_modules/p/index.js"), `Node's fallback was not bound: ${listed}`).toBe(true);
    expect(bound.paths.has("node_modules/p/b.js"), `a non-Node module field was bound: ${listed}`).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
