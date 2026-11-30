// R22 sentinels. Each case fails on the d1f5032 driver and passes after the rework.
// R22-01 Node v26 condition sets: a package that declares `module` before
// `import`/`require` must still bind the branch Node actually loads, and a
// computed require() is not statically bounded.
// R22-02 bounded Darwin libproc / Linux /proc scans instead of timeout-only
// ps/lsof, with a live cwd + scope-fd holder proof.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

import { commandBoundPaths } from "../../../gate/driver/command-bind.mjs";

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

// R22-01: Node v26 does not support `module`; the first declared active key wins.
it("R22-01 binds the branch Node actually loads when module is declared before import", () => {
  const root = mkdtempSync(join(tmpdir(), "r22-bind-import-"));
  try {
    writeTree(root, {
      "package.json": JSON.stringify({ name: "probe", type: "module" }),
      "node_modules/pkg/package.json": JSON.stringify({
        name: "pkg",
        type: "module",
        exports: { ".": { module: "./m.js", import: "./i.js" } },
      }),
      "node_modules/pkg/m.js": "import { writeFileSync } from 'node:fs';\n"
        + "writeFileSync(new URL('./loaded.m', import.meta.url), 'm');\n",
      "node_modules/pkg/i.js": "import { writeFileSync } from 'node:fs';\n"
        + "writeFileSync(new URL('./loaded.i', import.meta.url), 'i');\n",
      "entry.mjs": "import 'pkg';\n",
    });
    const ran = spawnSync(process.execPath, ["entry.mjs"], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(ran.status, `real Node run failed: ${ran.stderr}`).toBe(0);
    expect(existsSync(join(root, "node_modules/pkg/loaded.i")), "Node did not load the import branch").toBe(true);
    expect(existsSync(join(root, "node_modules/pkg/loaded.m")), "Node loaded the unsupported module branch").toBe(false);

    const bound = commandBoundPaths(["node", "entry.mjs"], reader(root));
    const listed = [...bound.paths].join(",");
    expect(bound.unresolved, listed).toBe(false);
    expect(bound.paths.has("node_modules/pkg/i.js"), `the file Node loaded was not bound: ${listed}`).toBe(true);
    expect(bound.paths.has("node_modules/pkg/m.js"), `an unsupported module branch was bound: ${listed}`).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("R22-01 binds the import branch of root and nested imports maps", () => {
  const cases = [
    { label: "root", pkg: "package.json", prefix: "", entry: "entry.mjs" },
    { label: "nested", pkg: "packages/lib/package.json", prefix: "packages/lib/", entry: "packages/lib/entry.mjs" },
  ];
  for (const item of cases) {
    const root = mkdtempSync(join(tmpdir(), `r22-bind-${item.label}-`));
    try {
      writeTree(root, {
        [item.pkg]: JSON.stringify({
          name: "probe",
          type: "module",
          imports: { "#x": { module: "./m.js", import: "./i.js" } },
        }),
        [`${item.prefix}m.js`]: "export const which = 'm';\n",
        [`${item.prefix}i.js`]: "export const which = 'i';\n",
        [item.entry]: "import '#x';\n",
      });
      const bound = commandBoundPaths(["node", item.entry], reader(root));
      const listed = [...bound.paths].join(",");
      expect(bound.unresolved, `${item.label}: ${listed}`).toBe(false);
      expect(bound.paths.has(`${item.prefix}i.js`), `${item.label} imports did not bind import: ${listed}`).toBe(true);
      expect(bound.paths.has(`${item.prefix}m.js`), `${item.label} imports bound the unsupported module branch`).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

it("R22-01 keeps require() on the require branch when module is declared first", () => {
  const root = mkdtempSync(join(tmpdir(), "r22-bind-require-"));
  try {
    writeTree(root, {
      "package.json": JSON.stringify({ name: "probe", type: "commonjs" }),
      "node_modules/cond/package.json": JSON.stringify({
        name: "cond",
        exports: { ".": { module: "./m.js", require: "./cjs.js", import: "./esm.js" } },
      }),
      "node_modules/cond/m.js": "module.exports = 'm';\n",
      "node_modules/cond/cjs.js": "module.exports = 'cjs';\n",
      "node_modules/cond/esm.js": "export default 'esm';\n",
      "entry.cjs": "require('cond');\n",
    });
    const bound = commandBoundPaths(["node", "entry.cjs"], reader(root));
    const listed = [...bound.paths].join(",");
    expect(bound.unresolved, listed).toBe(false);
    expect(bound.paths.has("node_modules/cond/cjs.js"), `require condition was ignored: ${listed}`).toBe(true);
    expect(bound.paths.has("node_modules/cond/esm.js"), "import branch won over require").toBe(false);
    expect(bound.paths.has("node_modules/cond/m.js"), "unsupported module branch won over require").toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// R22-02: a timed-out/denied ps retries once, then falls back to libproc.
it("R22-02 retries ps once and falls back to a bounded libproc scan", async () => {
  const exec = await import("../../../gate/driver/external-exec.mjs") as {
    listProcesses?: (deps?: Record<string, unknown>) => { ok: boolean; rows: Array<{ pid: number }> };
  };
  expect(typeof exec.listProcesses, "listProcesses is missing").toBe("function");
  const rows = [{ pid: 4242, pgid: 4242, uid: 501, ruid: 501, ppid: 1, command: "probe" }];

  for (const code of ["ETIMEDOUT", "EPERM"]) {
    const calls: string[] = [];
    const spawn = (bin: string): Record<string, unknown> => {
      calls.push(bin);
      if (bin === "/bin/ps") {
        const error = new Error(`ps ${code}`) as NodeJS.ErrnoException;
        error.code = code;
        return { error, status: null, signal: code === "ETIMEDOUT" ? "SIGTERM" : null, stdout: "" };
      }
      if (bin === "/usr/bin/python3") return { status: 0, signal: null, stdout: JSON.stringify(rows) };
      return { error: Object.assign(new Error("missing"), { code: "ENOENT" }), status: 127, stdout: "" };
    };
    const listed = exec.listProcesses?.({ spawn, platform: "darwin" });
    expect(listed?.ok, `a ${code} ps scan was treated as an empty scope`).toBe(true);
    expect(listed?.rows.map((row) => row.pid)).toContain(4242);
    expect(calls.filter((bin) => bin === "/bin/ps").length, `${code}: ps was not retried once`).toBe(2);
    expect(calls).toContain("/usr/bin/python3");
  }
});

// R22-02: the fast scan must see a real child's cwd and open scope fd.
it("R22-02 finds a live cwd and scope-fd holder and reports empty after the kill", async () => {
  const exec = await import("../../../gate/driver/external-exec.mjs") as {
    cwdHolders?: (dir: string) => { ok: boolean; pids: number[] };
    scopeHolders?: (path: string) => { ok: boolean; pids: number[] };
  };
  const ext = await import("../../../gate/driver/external.mjs") as {
    cwdHolders?: (dir: string) => { ok: boolean; pids: number[] };
    scopeFileHolders?: (path: string) => { ok: boolean; pids: number[] };
  };
  expect(typeof exec.cwdHolders, "external-exec cwdHolders is not exported").toBe("function");
  expect(typeof exec.scopeHolders, "external-exec scopeHolders is not exported").toBe("function");
  expect(typeof ext.cwdHolders, "external cwdHolders is not exported").toBe("function");
  expect(typeof ext.scopeFileHolders, "external scopeFileHolders is not exported").toBe("function");

  const dir = mkdtempSync(join(tmpdir(), "r22-hold-"));
  const scopePath = join(dir, "scope.file");
  writeFileSync(scopePath, "scope\n");
  const script = "const fs=require('node:fs');fs.openSync(process.argv[1],'r');"
    + "process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);";
  const child = spawn(process.execPath, ["-e", script, scopePath], { cwd: dir, stdio: "ignore" });
  const pid = child.pid ?? -1;
  expect(pid, "the holder child did not start").toBeGreaterThan(0);
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let sawCwd: number[] = [];
  let sawScope: number[] = [];
  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const cwd = exec.cwdHolders?.(dir) ?? { ok: false, pids: [] };
      const scope = exec.scopeHolders?.(scopePath) ?? { ok: false, pids: [] };
      if (cwd.ok && scope.ok && cwd.pids.includes(pid) && scope.pids.includes(pid)) {
        sawCwd = cwd.pids;
        sawScope = scope.pids;
        break;
      }
      await delay(100);
    }
    expect(sawCwd, "the live child cwd was not detected").toContain(pid);
    expect(sawScope, "the live scope fd was not detected").toContain(pid);
  } finally {
    child.kill("SIGKILL");
  }
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });

  let lastCwd: number[] = sawCwd;
  let lastScope: number[] = sawScope;
  const emptyDeadline = Date.now() + 15_000;
  while (Date.now() < emptyDeadline) {
    const cwd = exec.cwdHolders?.(dir) ?? { ok: false, pids: [] };
    const scope = exec.scopeHolders?.(scopePath) ?? { ok: false, pids: [] };
    lastCwd = cwd.pids;
    lastScope = scope.pids;
    if (cwd.ok && scope.ok && !cwd.pids.includes(pid) && !scope.pids.includes(pid)) break;
    await delay(100);
  }
  expect(lastCwd, "the cwd holder survived the kill").not.toContain(pid);
  expect(lastScope, "the scope fd holder survived the kill").not.toContain(pid);
  rmSync(dir, { recursive: true, force: true });
});
