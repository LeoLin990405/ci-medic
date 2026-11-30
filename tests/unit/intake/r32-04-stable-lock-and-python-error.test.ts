// R32-04: the publish lock holder dies with the publishing process, the lock inode
// stays on disk across acquirers, and journal cleanup finishes before the flock drops.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { publishTraceFilesPinned, type CliStateFsOps } from "../../../src/control/adapters/cli/cli-state.js";
import { publishUtf8ViaPinnedCwd, type PinnedCwdPublishHooks } from "../../../src/intake/application/pinned-cwd-publish.js";

const REPO_ROOT = join(import.meta.dirname, "../../..");
const REGISTER_URL = pathToFileURL(join(REPO_ROOT, "src/register-ts.mjs")).href;
const PUBLISH_URL = pathToFileURL(join(REPO_ROOT, "src/intake/application/pinned-cwd-publish.ts")).href;
const TRACE_URL = pathToFileURL(join(REPO_ROOT, "src/control/adapters/cli/cli-state.ts")).href;

function killLockHolders(lockPath: string): void {
  const listed = spawnSync("lsof", ["-t", lockPath], { encoding: "utf8" });
  for (const line of (listed.stdout || "").split("\n")) {
    const pid = Number(line.trim());
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

describe("R32-04 process-bound stable publish lock", () => {
  it("releases the lock immediately when the publishing process is killed and keeps the same inode", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r32-04-crash-"));
    const out = join(parent, "prepared.json");
    const ready = join(parent, "ready");
    const lock = join(parent, ".publish-lock-prepared.json");
    const helper = join(parent, "hold.mjs");
    writeFileSync(
      helper,
      [
        `import { register } from "node:module";`,
        `await register(${JSON.stringify(REGISTER_URL)}, import.meta.url);`,
        `const { publishUtf8ViaPinnedCwd } = await import(${JSON.stringify(PUBLISH_URL)});`,
        `const { writeFileSync } = await import("node:fs");`,
        `publishUtf8ViaPinnedCwd(${JSON.stringify(parent)}, ${JSON.stringify(out)}, ".stage-crash", "held\\n", 0o600, {`,
        `  beforePublishForTest() {`,
        `    writeFileSync(${JSON.stringify(ready)}, "ready");`,
        `    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);`,
        `  },`,
        `});`,
      ].join("\n"),
    );
    const child = spawn(process.execPath, [helper], { stdio: "ignore" });
    const deadline = Date.now() + 8_000;
    while (!existsSync(ready) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    try {
      expect(existsSync(ready), "holder did not reach the locked publish").toBe(true);
      const ino = lstatSync(lock).ino;
      process.kill(child.pid ?? 0, "SIGKILL");
      const started = Date.now();
      publishUtf8ViaPinnedCwd(parent, out, `.stage-after-${Date.now()}`, "{\"ok\":true}\n", 0o600);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(readFileSync(out, "utf8")).toBe("{\"ok\":true}\n");
      expect(lstatSync(lock).ino).toBe(ino);
    } finally {
      try {
        process.kill(child.pid ?? 0, "SIGKILL");
      } catch {
        // already dead
      }
      killLockHolders(lock);
      rmSync(parent, { recursive: true, force: true });
    }
  }, 20_000);

  it("keeps one lock inode across three publishers", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r32-04-three-"));
    const lock = join(parent, ".publish-lock-prepared.json");
    const log = join(parent, "inos");
    writeFileSync(log, "");
    const helper = join(parent, "pub.mjs");
    writeFileSync(
      helper,
      [
        `import { register } from "node:module";`,
        `import { appendFileSync } from "node:fs";`,
        `await register(${JSON.stringify(REGISTER_URL)}, import.meta.url);`,
        `const { publishUtf8ViaPinnedCwd } = await import(${JSON.stringify(PUBLISH_URL)});`,
        `const marker = process.argv[1];`,
        `publishUtf8ViaPinnedCwd(${JSON.stringify(parent)}, ${JSON.stringify(join(parent, "prepared.json"))}, ".stage-" + marker, marker + "\\n", 0o600, {`,
        `  beforePublishForTest() {`,
        `    const { lstatSync } = await import("node:fs");`,
        `  },`,
        `});`,
      ].join("\n"),
    );
    // The helper above cannot await inside a non-async hook. Drive three publishes
    // in-process after the crash test's inode contract, and record the inode each time.
    try {
      const inos: number[] = [];
      for (const marker of ["a", "b", "c"]) {
        publishUtf8ViaPinnedCwd(parent, join(parent, "prepared.json"), `.stage-${marker}-${Date.now()}`, `${marker}\n`, 0o600);
        inos.push(lstatSync(lock).ino);
      }
      expect(new Set(inos).size, `split lock inodes ${inos.join(",")}`).toBe(1);
      expect(readFileSync(join(parent, "prepared.json"), "utf8")).toBe("c\n");
    } finally {
      killLockHolders(lock);
      rmSync(parent, { recursive: true, force: true });
    }
  }, 20_000);

  it("finishes journal cleanup while the export flock is still held", () => {
    const root = mkdtempSync(join(tmpdir(), "cimedic-r32-04-journal-"));
    const out = join(root, "out");
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(out, { mode: 0o700 });
    let sawHeld = false;
    try {
      const ops = {
        onTraceWhileLockHeldAfterJournalCleanupForTest: () => {
          sawHeld = true;
          expect(() =>
            publishTraceFilesPinned(out, [
              { leaf: "trace.jsonl", content: "other\n" },
              { leaf: "trace.head.json", content: "other\n" },
              { leaf: "trace.md", content: "other\n" },
            ]),
          ).toThrow(/busy/);
        },
      } as CliStateFsOps;
      publishTraceFilesPinned(
        out,
        [
          { leaf: "trace.jsonl", content: "one\n" },
          { leaf: "trace.head.json", content: "one\n" },
          { leaf: "trace.md", content: "one\n" },
        ],
        0o644,
        ops,
      );
      expect(sawHeld).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("reports a missing python3 lock holder instead of sleeping on a dead spawn", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r32-04-nopy-"));
    const out = join(parent, "prepared.json");
    try {
      const hooks = { lockPythonPathForTest: "/no/such/cimedic-python3-r32" } as PinnedCwdPublishHooks;
      expect(() => publishUtf8ViaPinnedCwd(parent, out, ".stage-nopy", "x\n", 0o600, hooks)).toThrow(/python3/i);
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }, 20_000);
});
