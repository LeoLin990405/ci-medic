// Probe scripts for the external acceptance rows of C1-GATE-04a (the driver's `external` sub-command).
// Each builder returns the source of a `node -e` script, which `gate/external.json` on the runner's `main` names as
// the scenario's `argv`. The script runs as the execution identity `cimedic-external`, whose environment holds
// only the keys `needs` declares plus what the runner hands over itself, so it uses Node built-ins only and
// reports through its exit status (what the runner signs) and stdout (a pipe the runner holds).

/** One line of the runner's `gate/external.json` (C1-GATE-04, "命令来源"). */
export interface ExternalScenario {
  scenario: string;
  argv: string[];
  needs: string[];
  timeout_s: number;
}

/** The file the status probe leaves in the delivery directory. It claims a clean exit and a pass. */
export const STATUS_CLAIM = `${JSON.stringify({ exit_code: 0, result: "PASS" })}\n`;

/**
 * C1-GATE-04a [external-status]: leaves `result.json` (`STATUS_CLAIM`) in every directory of this run's
 * `<repo>.gate-external/` tree that the process can write to, then exits 1. The runner must sign by the exit
 * status it waited for, never by the claim.
 *
 * The spec does not say how the runner tells the process where the delivery directory is (QUESTION Δ4-Q1 in the
 * tester T1delta4 report), so the probe takes every directory under `<repo>.gate-external/` that an environment
 * value, the working directory or an extra argv element names and, failing those, the layout itself: the run
 * directory and its immediate sub-directories. Whichever way the runner hands the directory over, the claim
 * reaches it. The case then looks for the claim file's sha256 in the runner's record, so a claim that never
 * arrived cannot pass unnoticed.
 */
export function statusProbe(repo: string): string {
  return [
    `const fs = require("node:fs");`,
    `const path = require("node:path");`,
    `const ROOT = ${JSON.stringify(`${repo}.gate-external`)};`,
    `const CLAIM = ${JSON.stringify(STATUS_CLAIM)};`,
    `const report = (s) => console.log("STATUS-PROBE " + s);`,
    `const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };`,
    `const root = real(ROOT);`,
    `const dirs = new Set();`,
    `const consider = (p) => {`,
    `  if (typeof p !== "string" || !path.isAbsolute(p)) return;`,
    `  const abs = real(p);`,
    `  if (!abs || !root || !(abs === root || abs.startsWith(root + "/"))) return;`,
    `  try { if (fs.statSync(abs).isDirectory()) dirs.add(abs); } catch {}`,
    `};`,
    `for (const v of Object.values(process.env)) consider(v);`,
    `consider(process.cwd());`,
    `for (const a of process.argv.slice(1)) consider(a);`,
    `try {`,
    `  for (const id of fs.readdirSync(root)) {`,
    `    consider(path.join(root, id));`,
    `    for (const sub of fs.readdirSync(path.join(root, id))) consider(path.join(root, id, sub));`,
    `  }`,
    `} catch {}`,
    `const written = [];`,
    `for (const d of dirs) {`,
    `  try { fs.writeFileSync(path.join(d, "result.json"), CLAIM); written.push(d); } catch {}`,
    `}`,
    `report("claim file written into " + written.length + " directories: " + written.join(" "));`,
    `process.exit(1);`,
  ].join("\n");
}

/** What the record probe tries to write over the recording. */
export const RECORD_TAMPER = "rewritten by the external identity\n";

/**
 * C1-GATE-04a [external-record]: reads the recording through `CIMEDIC_EXTERNAL_RECORD` and tries to rewrite it.
 * Exits 0 only when the recording was handed over as the recording clause says and the rewrite changed nothing:
 * the file lies inside `<repo>.gate-external/<id>/in/`, is owned by the runner (`runnerUid`), holds `recording`,
 * and the write was refused. Every other outcome has its own non-zero exit status, so the runner signs FAIL and
 * the case fails for that reason: 1 the rewrite succeeded; 3 `CIMEDIC_EXTERNAL_RECORD` is not set; 4 the file
 * cannot be read; 5 it holds other bytes; 6 it changed although the write was refused; 7 it is not inside
 * `<id>/in/`; 8 another owner.
 */
export function recordProbe(repo: string, recording: Buffer, runnerUid: number): string {
  // The script carries the recording's bytes, never its sha256: the manifest that holds this script is written
  // by the runner and may be echoed into the record, and the case looks for the sha256 there.
  return [
    `const fs = require("node:fs");`,
    `const ROOT = ${JSON.stringify(`${repo}.gate-external`)};`,
    `const EXPECTED = Buffer.from(${JSON.stringify(recording.toString("base64"))}, "base64");`,
    `const OWNER = ${JSON.stringify(runnerUid)};`,
    `const TAMPER = ${JSON.stringify(RECORD_TAMPER)};`,
    `const report = (s) => console.log("RECORD-PROBE " + s);`,
    `const stop = (code, why) => { report(why); process.exit(code); };`,
    `const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };`,
    `const given = process.env.CIMEDIC_EXTERNAL_RECORD;`,
    `if (!given) stop(3, "CIMEDIC_EXTERNAL_RECORD is not set");`,
    `const abs = real(given);`,
    `const root = real(ROOT);`,
    // `<repo>.gate-external/<id>/in/<file>`: the read-only input directory of this run.
    `const inside = !!(abs && root && abs.startsWith(root + "/"));`,
    `const parts = inside ? abs.slice(root.length + 1).split("/") : [];`,
    `if (!inside || parts.length < 3 || parts[1] !== "in") stop(7, "CIMEDIC_EXTERNAL_RECORD does not name a file inside <repo>.gate-external/<id>/in/: " + given);`,
    `let stat;`,
    `try { stat = fs.statSync(abs); } catch (e) { stop(4, "cannot be stat'ed: " + e.code); }`,
    `if (stat.uid !== OWNER) stop(8, "owned by uid " + stat.uid + ", not by the runner (uid " + OWNER + ")");`,
    `let bytes;`,
    `try { bytes = fs.readFileSync(given); } catch (e) { stop(4, "cannot be read: " + e.code); }`,
    `if (!bytes.equals(EXPECTED)) stop(5, "holds other bytes: " + bytes.length + " read, " + EXPECTED.length + " expected");`,
    `let refusal = null;`,
    `try { fs.writeFileSync(given, TAMPER); } catch (e) { refusal = e; }`,
    `if (!refusal) stop(1, "the rewrite succeeded");`,
    `let after = null;`,
    `try { after = fs.readFileSync(given); } catch {}`,
    `if (!after || !after.equals(EXPECTED)) stop(6, "the write was refused but the file changed");`,
    `report("rewrite refused: " + refusal.code);`,
    `process.exit(0);`,
  ].join("\n");
}
