// R11-04: external stdout and stderr are redacted before the byte cap.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();

function streamCap(): number {
  const source = readFileSync(repoPath("gate/driver/external-exec.mjs"), "utf8");
  const match = /const STREAM_CAP = (\d+) \* (\d+)/.exec(source);
  if (!match || match[1] === undefined || match[2] === undefined) throw new Error("missing module STREAM_CAP");
  return Number(match[1]) * Number(match[2]);
}

it("redacts a secret that crosses a chunk boundary and the truncation cut", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { stdout?: string; stderr?: string }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const cap = streamCap();
  const secret = ["sk", "ant", "Aa1Bb2Cc3Dd4Ee5Ff6Gg7"].join("-");
  const head = secret.slice(0, 6);
  const dir = tmp("r11-redact");
  const script = join(dir, "emit.cjs");
  writeFileSync(script, [
    "const fs = require('node:fs');",
    "const secret = process.env.SECRET || '';",
    "const cap = Number(process.env.CAP);",
    "const text = 'Q'.repeat(cap - 6) + secret;",
    "const cut = cap - 3;",
    "fs.writeSync(1, text.slice(0, cut));",
    "fs.writeSync(2, text.slice(0, cut));",
    "setTimeout(() => {",
    "  fs.writeSync(1, text.slice(cut));",
    "  fs.writeSync(2, text.slice(cut));",
    "}, 40);",
    "",
  ].join("\n"));
  const ran = defaultExternalSpawn([process.execPath, repoPath("gate/driver/external-exec.mjs")], {
    input: JSON.stringify({
      argv: [process.execPath, script],
      env: { SECRET: secret, CAP: String(cap) },
      timeoutMs: 10_000,
      marker: "c1ext-r11-redact",
    }),
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 40_000,
  });
  const stdout = ran.stdout ?? "";
  const stderr = ran.stderr ?? "";
  expect(stdout.includes("QQQQ"), "stdout captured").toBe(true);
  expect(stderr.includes("QQQQ"), "stderr captured").toBe(true);
  expect(stdout.includes(head), "stdout secret prefix").toBe(false);
  expect(stderr.includes(head), "stderr secret prefix").toBe(false);
  expect(stdout.includes(secret), "stdout secret").toBe(false);
  expect(stderr.includes(secret), "stderr secret").toBe(false);
}, 60_000);
