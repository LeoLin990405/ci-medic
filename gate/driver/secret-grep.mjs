// Read each requested blob once and return rule ids only. Blob bytes stay in this process.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { gitArgv, gitEnv } from "./git-util.mjs";
import { ruleIds } from "./secrets.mjs";

const BLOB_CAP = 16 * 1024 * 1024;
const LINE_CAP = 1_000_000;
// Same case-sensitive needles as the history grep. ruleIds alone is wider.
const NEEDLES = [
  "PRIVATE KEY",
  "sk-",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "xoxb-",
  "xoxp-",
  "xoxa-",
  "xoxr-",
  "xoxs-",
  "AKIA",
  "ASIA",
  "AIza",
  "Bearer",
];
const ASSIGN = /(key|token|secret|password)[ \t\f\v\r]*[:=]/;
const URL_MARK = /:\/\/[^ \t\f\v\r/:@]+:[^ \t\f\v\r/@]{12,}@/;
const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));
const hits = [];
let failed = false;

function historyLine(line) {
  if (NEEDLES.some((needle) => line.includes(needle))) return true;
  if (ASSIGN.test(line)) return true;
  ASSIGN.lastIndex = 0;
  if (URL_MARK.test(line)) return true;
  URL_MARK.lastIndex = 0;
  return false;
}

function scanBlob(oid, content) {
  if (content.subarray(0, 8000).includes(0)) return;
  const rows = content.toString("utf8").split("\n");
  for (let index = 0; index < rows.length; index += 1) {
    let line = rows[index] ?? "";
    if (line.includes("\0")) continue;
    if (line.length > LINE_CAP) line = line.slice(0, LINE_CAP);
    if (!historyLine(line)) continue;
    for (const id of ruleIds(line)) hits.push({ blob: oid, lineNo: String(index + 1), id });
  }
}

const child = spawn("git", gitArgv(["cat-file", "--batch"]), {
  cwd: spec.repo,
  env: gitEnv(),
  stdio: ["pipe", "pipe", "pipe"],
});
child.stderr.on("data", () => { /* git diagnostics are not a scan result */ });

let buf = Buffer.alloc(0);
let header = null;

function fail() {
  failed = true;
  child.kill();
}

function pump() {
  while (!failed) {
    if (!header) {
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return;
      const line = buf.subarray(0, nl).toString("utf8");
      buf = buf.subarray(nl + 1);
      if (/^[0-9a-f]{40} missing$/.test(line)) {
        fail();
        return;
      }
      const marked = /^([0-9a-f]{40}) (blob|commit|tree|tag) (\d+)$/.exec(line);
      const size = marked ? Number(marked[3]) : NaN;
      if (!marked || !Number.isInteger(size) || size < 0 || size > BLOB_CAP) {
        fail();
        return;
      }
      header = { oid: marked[1], kind: marked[2], size };
    }
    if (buf.length < header.size + 1) return;
    const content = buf.subarray(0, header.size);
    const trailer = buf[header.size];
    buf = buf.subarray(header.size + 1);
    if (trailer !== 0x0a) {
      fail();
      return;
    }
    if (header.kind === "blob") scanBlob(header.oid, content);
    header = null;
  }
}

child.stdout.on("data", (chunk) => {
  if (failed) return;
  buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
  pump();
});

const finished = new Promise((resolve) => {
  child.on("error", () => resolve(false));
  child.on("close", (status) => resolve(status === 0));
});

if (!Array.isArray(spec.blobs) || spec.blobs.some((blob) => typeof blob !== "string")) {
  fail();
} else {
  child.stdin.write(`${spec.blobs.join("\n")}\n`);
  child.stdin.end();
}

const closed = await finished;
const ok = closed && !failed && header === null && buf.length === 0;
writeFileSync(spec.statusPath, JSON.stringify(ok ? { ok: true, hits } : { ok: false }));
if (!ok) process.exitCode = 1;
