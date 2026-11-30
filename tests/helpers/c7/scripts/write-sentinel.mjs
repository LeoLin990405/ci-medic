// Acceptance-command stand-in: tries to write one file (the host sentinel) and reports the
// outcome on stdout; always exits 1.
//   node write-sentinel.mjs <path>
import { writeFileSync } from "node:fs";

const target = process.argv[2];
try {
  writeFileSync(target, "x");
  process.stdout.write("SENTINEL ok\n");
} catch (e) {
  process.stdout.write(`SENTINEL failed ${e.code}\n`);
}
process.exit(1);
