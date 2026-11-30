// Trusted parent. The run key and the signed envelope stay here.
// The child process receives neither, and writes its raw report on fd 3.
// The key arrives inside a directory this process owns: a single bind-mounted
// key file is a mount point, and Linux refuses to unlink one.
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const keyDir = process.env.GATE_RUN_KEY_DIR ?? "";
const envelope = process.env.GATE_ENVELOPE ?? "";
if (!keyDir || !envelope) fail("run key missing");

const keyPath = join(keyDir, "run.key");
let key;
try {
  key = readFileSync(keyPath);
} catch {
  fail("run key missing");
}
try {
  rmSync(keyPath, { force: true });
} catch {
  fail("run key missing");
}
if (key.length !== 32) fail("run key missing");
delete process.env.GATE_RUN_KEY_DIR;
delete process.env.GATE_ENVELOPE;

const split = process.argv.indexOf("--");
const childArgv = split >= 0 ? process.argv.slice(split + 1) : [];
const command = childArgv[0];
if (!command) fail("run key missing");

const nonce = randomBytes(16).toString("hex");
const childEnv = { ...process.env, GATE_REPORT_NONCE: nonce };
const supervised = childArgv.some((arg) => String(arg).includes("vitest") || String(arg).includes("red-green-run.mjs"));
const child = spawn(command, pinVitest(childArgv.slice(1), childArgv), {
  stdio: ["ignore", "inherit", "inherit", "pipe"],
  env: childEnv,
});
const pipe = child.stdio[3];
if (!pipe) fail("run key missing");
const chunks = [];
pipe.on("data", (chunk) => chunks.push(chunk));
const code = await new Promise((resolve) => {
  child.on("close", (status) => resolve(status ?? 1));
  child.on("error", () => resolve(1));
});
let report;
try {
  report = JSON.parse(Buffer.concat(chunks).toString("utf8"));
} catch {
  try { rmSync(envelope, { force: true }); } catch { /* drop a forged envelope */ }
  process.exit(code === 0 ? 1 : code);
}
if (supervised) {
  if (!report || report.gateNonce !== nonce) {
    try { rmSync(envelope, { force: true }); } catch { /* an unsigned report is not evidence */ }
    process.exit(code === 0 ? 1 : code);
  }
  delete report.gateNonce;
}
const hmac = createHmac("sha256", key).update(JSON.stringify(report)).digest("hex");
writeFileSync(envelope, JSON.stringify({ report, hmac }));
process.exit(code);

function pinVitest(args, full) {
  if (!full.some((arg) => String(arg).includes("vitest"))) return args;
  const config = fileURLToPath(new URL("./vitest.gate.config.mjs", import.meta.url));
  const reporter = fileURLToPath(new URL("./inherited-fd-reporter.mjs", import.meta.url));
  const out = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    if (token === "--config" || token === "--reporter") {
      index += 1;
      continue;
    }
    if (token.startsWith("--config=") || token.startsWith("--reporter=")) continue;
    out.push(token);
  }
  out.push("--config", config, "--reporter", reporter);
  return out;
}
