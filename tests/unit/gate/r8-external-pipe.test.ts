// R8-01: a descendant that still holds the custody write end is not an empty scope,
// even when it has no marker and ps does not count it as a child of the entry.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();

function killPid(pid: number): void {
  if (pid > 0) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

it("reports a held custody pipe when the writer leaves no marker", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { scope_empty?: boolean; groupAlive?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const marker = join(tmp("r8-ext-pipe"), "holder");
  const script = [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    "const first = spawn(process.execPath, ['-e', [",
    '  \'const { spawn } = require("node:child_process");\',',
    '  \'const fs = require("node:fs");\',',
    '  \'const held = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "ignore", "ignore", 3], env: { PATH: process.env.PATH || "" } });\',',
    "  'held.unref();',",
    "  'fs.writeFileSync(process.env.MARKER, String(held.pid || 0));',",
    "  'process.exit(0);',",
    "].join('\\n')], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 3], env: { PATH: process.env.PATH || '', MARKER: process.env.MARKER } });",
    "first.unref();",
    "const started = Date.now();",
    "while (!fs.existsSync(process.env.MARKER) && Date.now() - started < 2000) {",
    "  require('node:child_process').spawnSync('/bin/sleep', ['0.02']);",
    "}",
    "require('node:child_process').spawnSync('/bin/sleep', ['0.3']);",
    "process.exit(0);",
  ].join("\n");
  const payload = JSON.stringify({
    argv: [process.execPath, "-e", script],
    env: { MARKER: marker },
    timeoutMs: 8_000,
  });
  let kidPid = 0;
  try {
    const ran = defaultExternalSpawn([process.execPath, repoPath("gate/driver/external-exec.mjs")], {
      input: payload,
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 15_000,
    });
    kidPid = Number(readFileSync(marker, "utf8"));
    expect(kidPid).toBeGreaterThan(0);
    expect(ran.scope_empty).toBe(false);
    expect(ran.groupAlive).toBe(true);
  } finally {
    killPid(kidPid);
  }
}, 20_000);
