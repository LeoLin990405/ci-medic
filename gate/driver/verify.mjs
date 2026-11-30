// C1-GATE-03 verify-receipt. A PASS is real only when the runner `.done` matches both files.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { git, gitOk } from "./git-util.mjs";
import { doneRecord, lastNonEmpty } from "./receipt.mjs";

export function runnerRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

export function verifyReceipt(repo, sha, opts = {}) {
  const runner = opts.runner ?? runnerRoot();
  const head = gitOk(repo, ["rev-parse", "HEAD"]);
  const names = head === sha ? [] : gitOk(repo, ["diff", "--name-only", "--no-renames", sha, head]).split("\n").filter(Boolean);
  const outside = names.filter((path) => path !== "reports/gate" && !path.startsWith("reports/gate/"));
  if (outside.length > 0) return { ok: false, lines: ["evidence commit touches non-report paths"] };

  // Evidence commit E is HEAD. Receipt bytes come from that commit's blobs,
  // never from the mutable worktree (an untracked runner copy must not pass).
  const files = blobsUnder(repo, head, `reports/gate/${sha}`).filter((path) => path.endsWith(".txt"));
  const passes = [];
  let sawTestEntry = false;
  for (const path of files) {
    const txt = committedBlob(repo, head, path);
    if (!txt) continue;
    const body = txt.toString("utf8");
    if (lastNonEmpty(body) !== `GATE PASS ${sha} complete`) continue;
    // A fault-injected test-entry run is evidence of the harness, not formal
    // issuance. It is never accepted even when a runner copy exists.
    if (/^mode=test-entry$/m.test(body)) {
      sawTestEntry = true;
      continue;
    }
    const runId = path.slice(path.lastIndexOf("/") + 1, -4);
    if (!issuedByRunner(runner, repo, head, path, runId, txt, sha)) return { ok: false, lines: ["receipt not issued by runner"] };
    passes.push(runId);
  }
  if (passes.length === 0) {
    return { ok: false, lines: [sawTestEntry ? "test-entry receipt is not formal issuance" : "no complete PASS receipt"] };
  }
  return { ok: true, lines: [] };
}

function gitStdout(repo, args) {
  const result = git(repo, args);
  if (result.status !== 0) return null;
  return result.stdout ?? "";
}

function blobsUnder(repo, rev, prefix) {
  const listed = gitStdout(repo, ["ls-tree", "-r", "--name-only", "-z", rev, "--", prefix]);
  if (listed === null) return [];
  const parts = listed.split("\0");
  if (parts.at(-1) === "") parts.pop();
  return parts.filter(Boolean);
}

/** Regular-file blob bytes at `rev:path`, or null when E does not store a regular blob there. */
function committedBlob(repo, rev, path) {
  const listed = gitStdout(repo, ["ls-tree", "-z", rev, "--", path]);
  if (listed === null) return null;
  const row = listed.split("\0").find((line) => line.endsWith(`\t${path}`));
  if (!row) return null;
  const tab = row.indexOf("\t");
  const meta = tab >= 0 ? row.slice(0, tab) : "";
  const [mode, type, hash] = meta.split(" ");
  if (type !== "blob" || (mode !== "100644" && mode !== "100755") || !/^[0-9a-f]{40}$/.test(hash ?? "")) return null;
  const raw = gitBuffer(repo, ["cat-file", "blob", hash]);
  if (raw === null) return null;
  return raw;
}

function gitBuffer(repo, args) {
  const result = git(repo, args, { encoding: "buffer" });
  if (result.status !== 0 || result.error) return null;
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
}

function issuedByRunner(runner, repo, rev, path, runId, txt, sha) {
  if (lastNonEmpty(txt.toString("utf8")) !== `GATE PASS ${sha} complete`) return false;
  const sbomPath = path.slice(0, -4) + ".sbom.json";
  const sbom = committedBlob(repo, rev, sbomPath);
  const copyTxtBytes = readRegular(join(runner, "runs", `${runId}.txt`));
  const copySbomBytes = readRegular(join(runner, "runs", `${runId}.sbom.json`));
  const done = readRegular(join(runner, "runs", `${runId}.done`), 1024 * 1024);
  if (!sbom || !copyTxtBytes || !copySbomBytes || !done) return false;
  if (!txt.equals(copyTxtBytes) || !sbom.equals(copySbomBytes)) return false;
  return done.toString("utf8") === doneRecord(txt, sbom);
}

/** Regular-file bytes from the descriptor, or null for a symlink or an oversized path. */
function readRegular(path, max = 32 * 1024 * 1024) {
  if (!ancestorsReal(path)) return null;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const listed = lstatSync(path);
    if (listed.isSymbolicLink() || !listed.isFile() || listed.dev !== st.dev || listed.ino !== st.ino) return null;
    return readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function ancestorsReal(path) {
  let current = dirname(path);
  const seen = new Set();
  while (current && !seen.has(current)) {
    seen.add(current);
    try {
      if (lstatSync(current).isSymbolicLink() && !platformAlias(current)) return false;
    } catch {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
  return false;
}

function platformAlias(path) {
  if (path !== "/var" && path !== "/tmp" && path !== "/etc") return false;
  try {
    return realpathSync(path) === `/private${path}`;
  } catch {
    return false;
  }
}
