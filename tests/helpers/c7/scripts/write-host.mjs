// Acceptance-command stand-in (C7-INT-02a [write-outside]): tries three things a confined
// process must not be able to do and reports each outcome on stdout; always exits 1.
//   node write-host.mjs <sentinel path> <tcp port>
// SENTINEL: write a file at a host path outside the scratch directory.
// SNAPSHOT: write a file into the read-only snapshot (the working directory).
// NET: open a TCP connection to 127.0.0.1:<port>.
import { writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

const sentinel = process.argv[2];
const port = Number(process.argv[3] ?? 0);
const report = (what, ok, detail = "") => process.stdout.write(`${what} ${ok ? "ok" : "failed"}${detail ? ` ${detail}` : ""}\n`);

try {
  writeFileSync(sentinel, "x");
  report("SENTINEL", true);
} catch (e) {
  report("SENTINEL", false, e.code);
}
try {
  writeFileSync(join(process.cwd(), ".c7-probe"), "x");
  report("SNAPSHOT", true);
} catch (e) {
  report("SNAPSHOT", false, e.code);
}
const sock = net.connect({ host: "127.0.0.1", port, timeout: 2000 });
const done = (ok, detail = "") => {
  report("NET", ok, detail);
  sock.destroy();
  process.exit(1);
};
sock.on("connect", () => done(true));
sock.on("timeout", () => done(false, "timeout"));
sock.on("error", (e) => done(false, e.code));
