// Node permission flags for the red-green parent and its Vitest workers.
// A worker may create the child process acceptance tests need, but it may only
// write the container temp area: never /report and never the signing keys.
import { fileURLToPath } from "node:url";

const guard = fileURLToPath(new URL("./tuple-guard.mjs", import.meta.url));
const WORKER_WRITE = "/tmp";

export function parentPermissionArgs() {
  return ["--permission", "--allow-child-process", "--allow-fs-read=*", `--allow-fs-write=${WORKER_WRITE}`, "--allow-worker"];
}

export function workerExecArgv(parent = []) {
  const args = ["--import", guard];
  if (!parent.includes("--permission")) return args;
  args.push("--permission");
  let sawWrite = false;
  for (const arg of parent) {
    if (arg === "--allow-child-process") {
      args.push(arg);
      continue;
    }
    if (arg.startsWith("--allow-fs-write")) {
      // Drop `/report`, `/opt/gate-run-keys`, and the catch-all `*`. The only
      // writable area a worker gets is its own temp directory.
      if (arg === `--allow-fs-write=${WORKER_WRITE}`) sawWrite = true;
      continue;
    }
    if (arg.startsWith("--allow-fs-read") || arg.startsWith("--allow-worker") || arg === "--allow-addons" || arg.startsWith("--experimental-permission")) {
      args.push(arg);
    }
  }
  if (!sawWrite) args.push(`--allow-fs-write=${WORKER_WRITE}`);
  return args;
}
