// R34-06 (A1 #5): the publisher must hold ONE verified kernel lock directly in its own process for
// the whole recovery/commit/cleanup window. If the Python flock helper exits early, or the lock NAME
// is replaced, a second independent OS process must still stay blocked out of the critical section.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../../..");
const REGISTER_URL = pathToFileURL(join(REPO_ROOT, "src/register-ts.mjs")).href;
const PUBLISH_URL = pathToFileURL(join(REPO_ROOT, "src/intake/application/pinned-cwd-publish.ts")).href;

function writeDriver(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

function makeFakeLock(dir: string): string {
  const path = join(dir, "fake-lock.py");
  writeFileSync(
    path,
    [
      "#!/usr/bin/env python3",
      "import errno, fcntl, sys",
      "ready = sys.argv[-1]",
      "try:",
      "    try:",
      "        fcntl.flock(4, fcntl.LOCK_EX | fcntl.LOCK_NB)",
      "    except OSError as e:",
      "        if e.errno != errno.EBADF:",
      "            raise",
      "    fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)",
      "except OSError:",
      "    open(ready, 'w').write('BUSY')",
      "    sys.exit(11)",
      "open(ready, 'w').write('OK')",
      "# Exit immediately: only the publisher's own inherited/inode-locked fds keep the lock.",
      "sys.exit(0)",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(path, 0o755);
  return path;
}

function runDriver(script: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveFn) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.once("close", (code) => resolveFn({ code, stdout, stderr }));
  });
}

describe("R34-06 publisher-held kernel lock across helper exit and lockfile replacement", () => {
  it("keeps a second independent OS process blocked after the lock helper exits and after the lock name is replaced", async () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r34-06-"));
    const out = join(parent, "prepared.json");
    const marker = join(parent, "held.marker");
    const fakeLock = makeFakeLock(parent);
    const holdScript = writeDriver(
      parent,
      "hold.mjs",
      [
        `import { register } from "node:module";`,
        `import { writeFileSync } from "node:fs";`,
        `await register(${JSON.stringify(REGISTER_URL)}, import.meta.url);`,
        `const { publishUtf8ViaPinnedCwd } = await import(${JSON.stringify(PUBLISH_URL)});`,
        `publishUtf8ViaPinnedCwd(${JSON.stringify(parent)}, ${JSON.stringify(out)}, ".stage-hold", "HELD\\n", 0o600, {`,
        `  lockPythonPathForTest: ${JSON.stringify(fakeLock)},`,
        `  afterLockRecordedForTest() {`,
        `    writeFileSync(${JSON.stringify(marker)}, "LOCKED");`,
        `    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);`,
        `  },`,
        `});`,
      ].join("\n"),
    );
    const tryScript = writeDriver(
      parent,
      "try.mjs",
      [
        `import { register } from "node:module";`,
        `await register(${JSON.stringify(REGISTER_URL)}, import.meta.url);`,
        `const { publishUtf8ViaPinnedCwd } = await import(${JSON.stringify(PUBLISH_URL)});`,
        `try {`,
        `  publishUtf8ViaPinnedCwd(${JSON.stringify(parent)}, ${JSON.stringify(out)}, ".stage-" + process.argv[2], process.argv[3] + "\\n", 0o600, {`,
        `    lockPythonPathForTest: ${JSON.stringify(fakeLock)},`,
        `  });`,
        `  process.stdout.write("ACQUIRED");`,
        `} catch (err) {`,
        `  process.stdout.write(/busy/i.test(String(err)) ? "BUSY" : "ERROR:" + String(err));`,
        `}`,
      ].join("\n"),
    );
    const holder = spawn(process.execPath, [holdScript], { stdio: "ignore" });
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(marker) && Date.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      expect(existsSync(marker), "holder did not reach the locked publish").toBe(true);

      // The lock helper has already exited; the publisher must still own the lock.
      const afterHelperExit = await runDriver(tryScript, ["one", "SECOND"]);
      expect(afterHelperExit.code, afterHelperExit.stderr).toBe(0);
      expect(afterHelperExit.stdout).toBe("BUSY");

      // Replace the lock NAME with a brand-new inode: a same-name flock would now be acquirable.
      const lockName = join(parent, ".publish-lock-prepared.json");
      renameSync(lockName, join(parent, "old-lock.displaced"));
      writeFileSync(lockName, "", { mode: 0o600 });

      const afterReplacement = await runDriver(tryScript, ["two", "THIRD"]);
      expect(afterReplacement.code, afterReplacement.stderr).toBe(0);
      expect(afterReplacement.stdout).toBe("BUSY");

      holder.kill("SIGKILL");
      const releaseDeadline = Date.now() + 10_000;
      let released = false;
      while (Date.now() < releaseDeadline) {
        const after = await runDriver(tryScript, ["three", "FOURTH"]);
        if (after.stdout === "ACQUIRED") {
          released = true;
          break;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      expect(released, "the lock must be released when the publisher process dies").toBe(true);
    } finally {
      try {
        holder.kill("SIGKILL");
      } catch {
        // already dead
      }
      rmSync(parent, { recursive: true, force: true });
    }
  }, 40_000);
});
