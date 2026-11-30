// Shared by unit doubles. A raw Vitest document stays raw until the launch
// carries a 256-bit run key. The envelope is { report, hmac } where hmac is
// HMAC-SHA256 over JSON.stringify(report), hex-encoded.
import { createHmac } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function envValue(argv: string[], key: string): string {
  const prefix = `${key}=`;
  for (let index = 0; index < argv.length - 1; index += 1) {
    if (argv[index] === "-e" && (argv[index + 1] ?? "").startsWith(prefix)) {
      return (argv[index + 1] ?? "").slice(prefix.length);
    }
  }
  return "";
}

export function runKey(argv: string[]): Buffer | null {
  // The key is handed over inside a directory, never as a single bind-mounted
  // file: the wrapper has to be able to remove it, and Linux refuses to unlink
  // a mount point.
  const mount = argv.find((arg) => /:\/opt\/gate-run-keys(?::|$)/.test(arg));
  if (!mount) return null;
  const at = mount.lastIndexOf(":/opt/gate-run-keys");
  if (at <= 0) return null;
  try {
    return readFileSync(join(mount.slice(0, at), "run.key"));
  } catch {
    return null;
  }
}

/** Resolve a container envelope path through a writable docker `-v` mount. */
function hostFromMount(argv: string[], envelope: string, containerRoot: string): string {
  const suffix = `:${containerRoot}`;
  const mount = argv.find((arg) => arg.includes(suffix) && !arg.endsWith(":ro"));
  if (!mount) return "";
  const splitAt = mount.indexOf(suffix);
  if (splitAt < 0) return "";
  const rel = envelope.startsWith(`${containerRoot}/`)
    ? envelope.slice(containerRoot.length + 1)
    : envelope.slice(containerRoot.length).replace(/^\//, "");
  return join(mount.slice(0, splitAt), rel);
}

/** Host path of the signed envelope. Ignores a child pipe such as /dev/fd/3. */
export function evidenceFile(argv: string[]): string {
  const envelope = envValue(argv, "GATE_ENVELOPE");
  if (envelope.startsWith("/report/")) {
    return hostFromMount(argv, envelope, "/report");
  }
  if (envelope.startsWith("/opt/gate-envelope/")) {
    return hostFromMount(argv, envelope, "/opt/gate-envelope");
  }
  if (envelope && !envelope.startsWith("/dev/fd/")) return envelope;
  for (const arg of argv) {
    if (!arg.startsWith("--outputFile=")) continue;
    const path = arg.slice("--outputFile=".length);
    if (!path || path.startsWith("/dev/fd/")) continue;
    return path;
  }
  return "";
}

/** Writable report/envelope mount on the host, if present. */
export function reportMountHost(argv: string[]): { host: string; containerRoot: string } | null {
  for (const root of ["/opt/gate-envelope", "/report"]) {
    const suffix = `:${root}`;
    const mount = argv.find((arg) => arg.includes(suffix) && !arg.endsWith(":ro"));
    if (!mount) continue;
    const splitAt = mount.indexOf(suffix);
    if (splitAt < 0) continue;
    return { host: mount.slice(0, splitAt), containerRoot: root };
  }
  return null;
}

export function writeGateReport(argv: string[], path: string, report: unknown): void {
  const value = typeof report === "string" ? JSON.parse(report) as unknown : report;
  const key = runKey(argv);
  if (!key) {
    writeFileSync(path, JSON.stringify(value));
    return;
  }
  const body = JSON.stringify(value);
  const hmac = createHmac("sha256", key).update(body).digest("hex");
  writeFileSync(path, JSON.stringify({ report: value, hmac }));
}
