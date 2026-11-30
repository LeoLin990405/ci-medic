// R9-04 TDD regression tests (Auditor 1 C3 / Auditor 2 #5):
// 1. OS/kernel `flock(LOCK_EX)` on a fixed lockfile path (NEVER unlinked under contention) serializes
//    concurrent same-target `applyFixturePatches` callers across two separate OS processes after a crashed
//    holder dies (0 overlapping critical sections, 0 active-lock unlinks, clean target parent dir).
// 2. Crash immediately AFTER the 2nd `rename` (when BOTH committed `targetDir === new_tree` and
//    `backupDir === old_tree` + journal exist) is recognized via journal `(old_tree, new_tree)` bindings
//    as committed success — cleanup finishes without rolling back committed state, while a foreign
//    occupant (`targetDir !== new_tree`) still fails closed preserving backup + journal.
// 3. Post-commit journal-unlink failure (after 2nd `rename` succeeds) NEVER throws to the caller after
//    `targetDir` has already been committed; subsequent calls clean up the leftover journal idempotently.
import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as intake from "../../../src/intake/index.js";
import { applyFixturePatches } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());
const NODE_BIN = process.execPath;

function snapshotTreeBytes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (cur: string, relPrefix: string) => {
    for (const name of readdirSync(cur).sort()) {
      const abs = join(cur, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        walk(abs, rel);
      } else {
        out[rel] = readFileSync(abs).toString("base64");
      }
    }
  };
  walk(dir, "");
  return out;
}

describe("R9-04 kernel-locked apply-patches serialization and post-2nd-rename journal recovery", () => {
  it("A1 C3 / A2 #5: fixed kernel flock serializes dual-process concurrent callers after holder crash without unlinking active lock", async () => {
    const resolveLockPath = (intake as Record<string, unknown>)["resolvePatchTargetLockPath"] as
      | ((targetDir: string) => string)
      | undefined;
    expect(typeof resolveLockPath, "resolvePatchTargetLockPath must be exported from src/intake/index.ts").toBe("function");

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-04-kflock-"));
    try {
      const parentDir = join(tmp, "p");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });

      const lockPath = resolveLockPath!(workDir);
      // 1. Hold real kernel flock(LOCK_EX) in a separate OS process, then crash it with SIGKILL.
      const holder = spawn(
        "/usr/bin/python3",
        [
          "-I",
          "-S",
          "-c",
          [
            "import fcntl, os, sys, time",
            "fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT, 0o600)",
            "fcntl.flock(fd, fcntl.LOCK_EX)",
            "sys.stdout.write('HELD\\n'); sys.stdout.flush()",
            "time.sleep(30)",
          ].join("\n"),
          lockPath,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      await new Promise<void>((resolveFn, rejectFn) => {
        holder.stdout!.once("data", () => resolveFn());
        holder.once("exit", (code) => rejectFn(new Error(`holder exited early: ${code}`)));
      });
      const lockStatBefore = lstatSync(lockPath);

      // While holder is alive, applyFixturePatches MUST block & time out on kernel flock!
      expect(() =>
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          lockTimeoutMs: 120,
        }),
      ).toThrow(/lock/i);

      // Crash holder abruptly (SIGKILL): kernel releases OFD flock automatically; fixed lockfile remains!
      holder.kill("SIGKILL");
      await new Promise<void>((r) => holder.once("exit", () => r()));

      // 2. Launch TWO concurrent Node processes racing on the EXACT same target right after holder died.
      //    Worker 1 holds the target lock for 250ms inside beforePublishSwapHook; Worker 2 MUST wait
      //    until Worker 1 exits the critical section (ZERO overlap, and fixed lockfile inode NEVER unlinked!).
      const traceFile = join(tmp, "serial-trace.log");
      const workerScript = join(tmp, "race-worker.mjs");
      writeFileSync(
        workerScript,
        [
          'import { appendFileSync } from "node:fs";',
          'import { register } from "node:module";',
          'import { pathToFileURL } from "node:url";',
          `await register(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}).href, pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href);`,
          `const { applyFixturePatches } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/intake/index.ts"))}).href);`,
          "const workerId = process.argv[2];",
          `const workDir = ${JSON.stringify(workDir)};`,
          `const issuedRoot = ${JSON.stringify(getSharedIssuedFixtureRepoRoot())};`,
          `const traceFile = ${JSON.stringify(traceFile)};`,
          "const sab = new Int32Array(new SharedArrayBuffer(4));",
          "try {",
          '  applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {',
          "    repoRoot: issuedRoot,",
          "    lockTimeoutMs: 5000,",
          "    beforePublishSwapHook: () => {",
          '      appendFileSync(traceFile, `ENTER:${workerId}:${Date.now()}\\n`);',
          "      Atomics.wait(sab, 0, 0, 220);",
          '      appendFileSync(traceFile, `EXIT:${workerId}:${Date.now()}\\n`);',
          "    },",
          "  });",
          '  process.stdout.write("APPLIED\\n");',
          "} catch (err) {",
          '  process.stdout.write("ERR:" + (err instanceof Error ? err.message : String(err)) + "\\n");',
          "}",
        ].join("\n"),
      );

      const runWorker = (id: string) =>
        new Promise<{ id: string; code: number | null; out: string; err: string }>((resolveFn) => {
          const c = spawn(NODE_BIN, [workerScript, id], {
            cwd: REPO_ROOT,
            env: { ...process.env, NODE_ENV: "test" },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          let err = "";
          c.stdout!.on("data", (d: Buffer) => {
            out += d.toString("utf8");
          });
          c.stderr!.on("data", (d: Buffer) => {
            err += d.toString("utf8");
          });
          c.on("close", (code) => resolveFn({ id, code, out: out.trim(), err: err.trim() }));
        });

      const [w1, w2] = await Promise.all([runWorker("W1"), runWorker("W2")]);
      const outputs = [w1.out, w2.out];
      // Exactly ONE worker applies step-1 cleanly, and the SECOND worker waits for kernel flock release,
      // then sees the already-committed step-1 tree and fails cleanly with tree_mismatch (0 corruption!).
      expect(outputs.filter((o) => o === "APPLIED"), `w1=${JSON.stringify(w1)} w2=${JSON.stringify(w2)}`).toHaveLength(1);
      expect(
        outputs.filter((o) => o.startsWith("ERR:") && o.includes("tree_mismatch")),
        `w1=${JSON.stringify(w1)} w2=${JSON.stringify(w2)}`,
      ).toHaveLength(1);

      const traceLines = readFileSync(traceFile, "utf8")
        .trim()
        .split("\n")
        .filter((l) => l.length > 0);
      expect(traceLines).toHaveLength(2);
      expect(traceLines[0]!.startsWith("ENTER:")).toBe(true);
      expect(traceLines[1]!.startsWith("EXIT:")).toBe(true);

      // Fixed lockfile inode MUST be preserved (never unlinked out from under active holders!)
      expect(existsSync(lockPath)).toBe(true);
      const lockStatAfter = lstatSync(lockPath);
      expect(lockStatAfter.ino).toBe(lockStatBefore.ino);
      expect(lockStatAfter.dev).toBe(lockStatBefore.dev);
      // Target parent directory stays completely clean
      expect(readdirSync(parentDir)).toEqual(["work"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A1 C3 / A2 #5: crash immediately after 2nd rename (both target=new_tree and backup=old_tree + journal exist) recognizes committed success without rolling back", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-04-post-rename2-"));
    try {
      const parentDir = join(tmp, "p");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const backupDir = join(parentDir, ".cimedic-patch-backup-post2crash01");
      cpSync(workDir, backupDir, { recursive: true });

      // Apply step-1 to a clean reference copy to get the EXACT committed new_tree and bytes,
      // and capture the journal format emitted by applyFixturePatches.
      const txDir = join(parentDir, ".cimedic-patch-tx-work");
      const journalPath = join(txDir, "journal.json");
      let capturedJournalRaw = "";
      let unlinkCalledWhileBackupPresent = false;
      const applied = applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        unlinkJournalFn: () => {
          unlinkCalledWhileBackupPresent = true;
        },
        rmBackupFn: () => {
          // Simulate crash RIGHT AFTER committed journal persist (before backup removal & before journal unlink)!
          capturedJournalRaw = readFileSync(journalPath, "utf8");
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);

      expect(applied).toHaveLength(1);
      expect(
        unlinkCalledWhileBackupPresent,
        "journal MUST NOT be unlinked while backupDir is still present on disk (R11-06)",
      ).toBe(false);
      const committedBytes = snapshotTreeBytes(workDir);
      expect(capturedJournalRaw, "journal must be written before rename #1 and captured before unlink").not.toBe("");
      const journalObj = JSON.parse(capturedJournalRaw) as Record<string, unknown>;
      expect(typeof journalObj["old_tree"]).toBe("string");
      expect(typeof journalObj["new_tree"]).toBe("string");
      expect(journalObj["new_tree"]).toBe(applied[0]!.tree);

      const actualBackupPath = join(txDir, String(journalObj["backup_name"]));
      expect(existsSync(journalPath), "simulated post-rename2 crash leaves journal on disk").toBe(true);
      expect(existsSync(actualBackupPath), "simulated post-rename2 crash leaves backup on disk").toBe(true);
      // Remove our unused scratch copy
      rmSync(backupDir, { recursive: true, force: true });

      // Next call sees BOTH targetDir (=== new_tree) AND backupDir (=== old_tree) + journal:
      // MUST recognize rename #2 already committed, clean up journal & backup WITHOUT rolling back workDir!
      let nextErr = "";
      try {
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        });
      } catch (err) {
        nextErr = err instanceof Error ? err.message : String(err);
      }
      // Error MUST be tree_mismatch (because workDir is ALREADY at committed step-1!), NOT unrecovered journal!
      expect(nextErr).toContain("tree_mismatch");
      expect(nextErr).not.toMatch(/unrecovered|refusing to destroy backup/i);
      expect(snapshotTreeBytes(workDir), "committed step-1 tree MUST NOT be rolled back").toEqual(committedBytes);
      expect(existsSync(journalPath), "committed journal must be cleaned up on recovery").toBe(false);
      expect(existsSync(actualBackupPath), "obsolete backup must be cleaned up after confirming committed new_tree").toBe(
        false,
      );
      expect(readdirSync(parentDir)).toEqual(["work"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C3 / A2 #5: journal-unlink failure after 2nd rename NEVER throws on an already-committed patch", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-04-journal-unlink-fail-"));
    try {
      const parentDir = join(tmp, "p");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });

      let unlinkAttempts = 0;
      const steps = applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        unlinkJournalFn: () => {
          unlinkAttempts += 1;
          const e = new Error("EIO_POST_COMMIT_JOURNAL_UNLINK") as Error & { code: string };
          e.code = "EIO";
          throw e;
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);

      expect(unlinkAttempts).toBe(1);
      expect(steps).toHaveLength(1);
      expect(readFileSync(join(workDir, "src", "cart.mjs"), "utf8")).toContain("Fixed off-by-one bug");

      // Also verify foreign occupant in targetDir STILL fails closed (does NOT treat occupant as committed)!
      const parentF = join(tmp, "pf");
      mkdirSync(parentF, { recursive: true });
      const workF = join(parentF, "work");
      const txDirF = join(parentF, ".cimedic-patch-tx-work");
      mkdirSync(txDirF, { recursive: true, mode: 0o700 });
      const backupF = join(txDirF, "backup-foreign0001");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), backupF, { recursive: true });
      mkdirSync(workF, { recursive: true });
      writeFileSync(join(workF, "foreign.txt"), "not-new-tree\n");
      const jF = join(txDirF, "journal.json");
      writeFileSync(
        jF,
        JSON.stringify({
          tx_id: "foreign0001",
          target_name: "work",
          backup_name: "backup-foreign0001",
          stage_name: "stage-foreign0001",
          old_tree: "a".repeat(40),
          new_tree: steps[0]!.tree,
          phase: "swapping",
        }),
        { mode: 0o600 },
      );
      expect(() =>
        applyFixturePatches(workF, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        }),
      ).toThrow(/unrecovered|backup/i);
      expect(existsSync(backupF)).toBe(true);
      expect(existsSync(jF)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
