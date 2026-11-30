// Acceptance-command stand-in (C7-INT-04a): prints TAP output and exits 1.
//   node fail-tap.mjs <failCount|none> [--bytes N] [--summary-first] [--secret VALUE ...]
// --summary-first prints `# fail <n>` before N bytes of filler (so the count is cut away);
// --secret adds a value that the submission must redact.
import { writeSync } from "node:fs";

const args = process.argv.slice(2);
const count = args[0] && !args[0].startsWith("--") ? args.shift() : "3";
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const all = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const bytes = Number(opt("--bytes") ?? 0);
const n = /^\d+$/.test(count) ? Number(count) : 0;

let out = "";
// --tag prints a marker first (it is cut away when --bytes makes the log longer than the kept tail).
if (opt("--tag")) out += `# tag ${opt("--tag")}\n`;
if (opt("--summary-first")) out += `# fail ${count}\n`;
out += "TAP version 13\n" + `1..${Math.max(n, 1)}\n`;
for (let i = 1; i <= Math.max(n, 1); i++) out += `not ok ${i} cart total is off by one\n`;
for (const secret of all("--secret")) out += `token in output: ${secret}\n`;
if (count !== "none" && !opt("--summary-first")) out += `# fail ${count}\n`;
if (bytes > 0) {
  const line = "# filler 0123456789 0123456789 0123456789 0123456789 0123456789 0123456789 0123456789\n";
  while (Buffer.byteLength(out) < bytes) out += line;
}
writeSync(1, out);
process.exit(1);
