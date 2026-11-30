// Two-phase quickstart detached host release gate (R7-01 / A2 #1):
// Waits on stdin for exact `GO <instanceId>\n` before importing target host entry (`src/main.ts`).
// If the launcher dies (SIGKILL / crash) before durably persisting host identity & sending GO,
// stdin hits EOF and this process exits 1 immediately without ever starting the host.
import { existsSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
let expectedInstanceId = "";
let targetEntry = "src/main.ts";
let extraTargetArgs = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--instance-id" && argv[i + 1]) {
    expectedInstanceId = argv[i + 1];
    i += 1;
  } else if (argv[i] === "--" && argv[i + 1]) {
    targetEntry = argv[i + 1];
    extraTargetArgs = argv.slice(i + 2);
    break;
  }
}

if (!expectedInstanceId) {
  process.exit(1);
}

const expectedLine = `GO ${expectedInstanceId}`;

const released = await new Promise((resolveGate) => {
  let buf = "";
  let settled = false;
  const finish = (ok) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    process.stdin.pause();
    resolveGate(ok);
  };
  const timer = setTimeout(() => finish(false), 15_000);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    const nl = buf.indexOf("\n");
    if (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      finish(line === expectedLine);
    } else if (buf.length > 512) {
      finish(false);
    }
  });
  process.stdin.on("end", () => finish(buf.trim() === expectedLine));
  process.stdin.on("close", () => finish(false));
  process.stdin.on("error", () => finish(false));
  process.stdin.resume();
});

if (!released) {
  process.exit(1);
}

try {
  process.stdin.destroy();
} catch {
  // ignore
}

// R8-01 (A2 #1): Rewrite process.argv[1] to resolved targetEntry so src/main.ts resolves
// `./register-ts.mjs` from `src/` rather than `scripts/`, and avoid duplicate loader registration.
const resolvedTarget = resolve(targetEntry);
process.argv = [process.argv[0], resolvedTarget, ...extraTargetArgs];

let targetSelfRegistersTs = false;
try {
  const srcText = readFileSync(resolvedTarget, "utf8");
  targetSelfRegistersTs = /register\(\s*["']\.\/register-ts\.mjs["']/.test(srcText);
} catch {
  targetSelfRegistersTs = false;
}

const regPath = resolve("src/register-ts.mjs");
if (!targetSelfRegistersTs && existsSync(regPath)) {
  await register(pathToFileURL(regPath).href, pathToFileURL(resolvedTarget).href);
}
// Keep the event loop ref'd while targetEntry's top-level await (e.g. src/main.ts waiting on SIGTERM/SIGINT)
// is pending, so Node v26 never exits with code 13 (Unsettled top-level await) after stdin is destroyed.
const keepAlive = setInterval(() => {}, 60_000);
try {
  await import(pathToFileURL(resolvedTarget).href);
} finally {
  clearInterval(keepAlive);
}
