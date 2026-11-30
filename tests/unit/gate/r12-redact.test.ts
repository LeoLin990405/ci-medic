// R12-03: an injected credential is redacted before the UTF-8 output cap,
// including a prefix that crosses a chunk boundary.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();
const SCENARIO = "probe";
const KEY = "OPAQUE_EXT";

function streamCap(): number {
  const source = readFileSync(repoPath("gate/driver/external-exec.mjs"), "utf8");
  const match = /const STREAM_CAP = (\d+) \* (\d+)/.exec(source);
  if (!match || match[1] === undefined || match[2] === undefined) throw new Error("missing module STREAM_CAP");
  return Number(match[1]) * Number(match[2]);
}

function leakKind(text: string, secret: string): string {
  if (text.includes(secret)) return "full";
  for (let n = 4; n < secret.length; n += 1) {
    if (text.includes(secret.slice(0, n))) return `prefix-${n}`;
  }
  return "";
}

it("redacts an injected credential that crosses a chunk and the output cap", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { status: number | null; stdout?: string; stderr?: string; scope_empty?: boolean; groupAlive?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { status: number | null; stdout?: string; stderr?: string; scope_empty?: boolean; groupAlive?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const cap = streamCap();
  const secret = ["opaque", "ext", "cred", "9876543210abcdef", "0123456789".repeat(12)].join("_");
  const repo = tmp("r12-redact-repo");
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = join(repo, "runner-private");
  mkdirSync(runner);
  const dir = tmp("r12-redact-emit");
  const script = join(dir, "emit.cjs");
  const lead = cap - 130;
  const cut = cap - 9;
  writeFileSync(script, [
    "const fs = require('node:fs');",
    `const secret = process.env.${KEY} || '';`,
    `const text = 'Q'.repeat(${lead}) + secret;`,
    `const cut = ${cut};`,
    "fs.writeSync(1, text.slice(0, cut));",
    "fs.writeSync(2, text.slice(0, cut));",
    "setTimeout(() => {",
    "  fs.writeSync(1, text.slice(cut));",
    "  fs.writeSync(2, text.slice(cut));",
    "}, 40);",
    "",
  ].join("\n"));
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    keys: { [KEY]: secret },
    mainManifest: [{ scenario: SCENARIO, argv: [process.execPath, script], needs: [`key:${KEY}`], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(_argv, opts) {
      return defaultExternalSpawn([process.execPath, repoPath("gate/driver/external-exec.mjs")], opts);
    },
  });
  const text = result.lines.join("\n");
  expect(text.includes("QQQQ"), text.slice(0, 200)).toBe(true);
  expect(leakKind(text, secret), "credential leak").toBe("");
}, 40_000);
