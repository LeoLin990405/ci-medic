// R10-03: the fixed entry's process status is the candidate's wait status.
// A handshake exit code that disagrees with that status is not proof.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();

type SpawnResult = {
  status: number | null;
  scope_empty?: boolean;
  groupAlive?: boolean;
  timedOut?: boolean;
};

async function runEntry(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<SpawnResult> {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => SpawnResult
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  return defaultExternalSpawn([process.execPath, repoPath("gate/driver/external-exec.mjs")], {
    input: JSON.stringify(payload),
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs,
  });
}

it("returns the candidate exit 0 from the process status", async () => {
  const ran = await runEntry({
    argv: [process.execPath, "-e", "process.exit(0)"],
    timeoutMs: 5_000,
    marker: "c1ext-r10-exit0",
  });
  expect(ran.status).toBe(0);
  expect(ran.scope_empty).toBe(true);
  expect(ran.timedOut).not.toBe(true);
}, 20_000);

it("returns the candidate exit 3 from the process status", async () => {
  const ran = await runEntry({
    argv: [process.execPath, "-e", "process.exit(3)"],
    timeoutMs: 5_000,
    marker: "c1ext-r10-exit3",
  });
  expect(ran.status).toBe(3);
  expect(ran.scope_empty).toBe(true);
}, 20_000);

it("returns 143 when the candidate is killed by SIGTERM", async () => {
  const ran = await runEntry({
    argv: [process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"],
    timeoutMs: 5_000,
    marker: "c1ext-r10-term",
  });
  expect(ran.status).toBe(128 + 15);
  expect(ran.scope_empty).toBe(true);
  expect(ran.timedOut).not.toBe(true);
}, 20_000);

it("returns 124 when the candidate exceeds its timeout", async () => {
  const ran = await runEntry({
    argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
    timeoutMs: 400,
    marker: "c1ext-r10-timeout",
  });
  expect(ran.status).toBe(124);
  expect(ran.timedOut).toBe(true);
  expect(ran.scope_empty).toBe(true);
}, 20_000);

it("does not adopt a handshake exit that the process did not return", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => SpawnResult
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const dir = tmp("r10-ext-lie");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "external-exec.mjs");
  writeFileSync(script, [
    "import { readFileSync } from 'node:fs';",
    "const payload = JSON.parse(readFileSync(0, 'utf8'));",
    "process.stdout.write(JSON.stringify({",
    "  nonce: payload.nonce, exitCode: 3, signal: null, timedOut: false,",
    "  scope_empty: true, groupAlive: false, stdout: '', stderr: '',",
    "}) + '\\n');",
    "process.exit(0);",
    "",
  ].join("\n"));
  const ran = defaultExternalSpawn([process.execPath, script], {
    input: "{}",
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 5_000,
  });
  expect(ran.status).toBe(0);
  expect(ran.scope_empty).toBe(false);
});
