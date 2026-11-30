// CLI wrapper for `npm run release:check -- --code-sha <D> [--runner-dir <dir>] [--gitleaks-archive <tar.gz>]`.
// Installs live network socket blockers before running release:check (C8-REL-01).
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { register } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

await register("../src/register-ts.mjs", pathToFileURL(resolve("src/cli-main.ts")).href);

const {
  PINNED_GITLEAKS_ARCHIVE_SHA256,
  assertNoNetworkAction,
  currentGitleaksPlatformKey,
  evaluateReleaseCheckDeadline,
  extractRegularFileFromTarBytes,
  resolvePinnedGitleaksBinarySha256,
  runReleaseCheck,
} = await import("../src/control/adapters/cli/release-check.ts");

net.Socket.prototype.connect = function blockedNetConnect() {
  assertNoNetworkAction("net.Socket.connect");
};
tls.connect = function blockedTlsConnect() {
  assertNoNetworkAction("tls.connect");
};
http.request = function blockedHttpRequest() {
  assertNoNetworkAction("http.request");
};
https.request = function blockedHttpsRequest() {
  assertNoNetworkAction("https.request");
};

const argv = process.argv.slice(2);
let codeSha = "";
let runnerDir;
let gitleaksArchivePath;
let c6bMerged = false;

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--code-sha" && argv[i + 1]) {
    codeSha = argv[i + 1];
    i += 1;
  } else if (arg === "--runner-dir" && argv[i + 1]) {
    runnerDir = resolve(argv[i + 1]);
    i += 1;
  } else if (arg === "--gitleaks-archive" && argv[i + 1]) {
    gitleaksArchivePath = resolve(argv[i + 1]);
    i += 1;
  } else if (arg === "--c6b-merged") {
    c6bMerged = true;
  }
}

if (!/^[0-9a-f]{40}$/.test(codeSha)) {
  process.stderr.write(
    "usage: release:check -- --code-sha <40-hex-sha> [--runner-dir <dir>] [--gitleaks-archive <tar.gz>]\n",
  );
  process.exit(2);
}

if (!evaluateReleaseCheckDeadline().ok) {
  process.stderr.write("deadline passed: do not push\n");
  process.exit(1);
}

let expectedGitleaksSha256 = resolvePinnedGitleaksBinarySha256() ?? undefined;
if (gitleaksArchivePath) {
  const platformKey = currentGitleaksPlatformKey();
  const pinnedArchiveSha = PINNED_GITLEAKS_ARCHIVE_SHA256[platformKey];
  if (!pinnedArchiveSha) {
    process.stderr.write(`no pinned C1 §6 gitleaks v8.30.1 release archive sha256 for platform ${platformKey}\n`);
    process.exit(1);
  }
  try {
    const st = lstatSync(gitleaksArchivePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      process.stderr.write("gitleaks archive must be a regular non-symlink file\n");
      process.exit(1);
    }
    const archiveBytes = readFileSync(gitleaksArchivePath);
    const actualArchiveSha = createHash("sha256").update(archiveBytes).digest("hex");
    if (actualArchiveSha !== pinnedArchiveSha) {
      process.stderr.write(
        `gitleaks archive sha256 mismatch for ${platformKey} (expected ${pinnedArchiveSha}, actual ${actualArchiveSha})\n`,
      );
      process.exit(1);
    }
    const tarBytes = gunzipSync(archiveBytes);
    const binBytes = extractRegularFileFromTarBytes(tarBytes, "gitleaks");
    if (!binBytes || binBytes.length === 0) {
      process.stderr.write("verified gitleaks archive missing regular gitleaks binary entry\n");
      process.exit(1);
    }
    expectedGitleaksSha256 = createHash("sha256").update(binBytes).digest("hex");
  } catch (err) {
    process.stderr.write(`failed verifying gitleaks archive: ${err instanceof Error ? err.message : "unknown"}\n`);
    process.exit(1);
  }
}

const SANDBOX_EXEC_BIN = "/usr/bin/sandbox-exec";
const HAS_DARWIN_SANDBOX_EXEC =
  !runnerDir &&
  process.platform === "darwin" &&
  (() => {
    try {
      const st = lstatSync(SANDBOX_EXEC_BIN);
      return !st.isSymbolicLink() && st.isFile();
    } catch {
      return false;
    }
  })();

try {
  const result = runReleaseCheck({
    repoDir: resolve("."),
    codeSha,
    ...(runnerDir ? { runnerDir } : {}),
    ...(expectedGitleaksSha256 ? { expectedGitleaksSha256 } : {}),
    ...(HAS_DARWIN_SANDBOX_EXEC
      ? {
          probeIsolation: () => ({
            ok: true,
            kind: "sandbox-exec",
            bin: SANDBOX_EXEC_BIN,
            profile: '(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write* (literal "/dev/null"))',
          }),
        }
      : {}),
    c6bMerged,
  });

  if (result.output) process.stdout.write(result.output);
  if (!result.ok) {
    for (const err of result.errors) process.stderr.write(`${err}\n`);
    process.exit(result.exitCode);
  }
  process.exit(0);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : "release:check aborted"}\n`);
  process.exit(1);
}
