// R30-05: a --prepare-only --out lock left by a dead publisher is recovered from (pid, proc_start)
// instead of staying "publish lock busy" forever. A live owner still blocks.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publishUtf8ViaPinnedCwd } from "../../../src/intake/application/pinned-cwd-publish.js";

describe("R30-05 stale publish lock recovery", () => {
  it("reclaims a lock whose recorded pid is dead and publishes the output", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r30-05-stale-"));
    try {
      const out = join(parent, "prepared.json");
      writeFileSync(join(parent, ".publish-lock-prepared.json"), '{"pid":2147483646,"proc_start":"1.1"}\n', {
        mode: 0o600,
      });
      publishUtf8ViaPinnedCwd(parent, out, `.stage-${Date.now()}`, "{\"ok\":true}\n", 0o600);
      expect(readFileSync(out, "utf8")).toBe("{\"ok\":true}\n");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("a kernel lock held by a live process stays busy", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r30-05-live-"));
    const lock = join(parent, ".publish-lock-prepared.json");
    writeFileSync(lock, "", { mode: 0o600 });
    const ready = join(parent, "ready");
    const child = spawn(
      "/usr/bin/python3",
      [
        "-I",
        "-S",
        "-c",
        [
          "import fcntl, os, sys, time",
          "fd = os.open(sys.argv[1], os.O_RDWR)",
          "fcntl.flock(fd, fcntl.LOCK_EX)",
          "os.close(os.open(sys.argv[2], os.O_CREAT | os.O_WRONLY, 0o600))",
          "time.sleep(30)",
        ].join("\n"),
        lock,
        ready,
      ],
      { stdio: "ignore" },
    );
    const deadline = Date.now() + 3_000;
    while (!existsSync(ready) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    try {
      expect(existsSync(ready), "holder did not acquire the lock").toBe(true);
      expect(() =>
        publishUtf8ViaPinnedCwd(parent, join(parent, "prepared.json"), `.stage-live-${Date.now()}`, "x\n", 0o600),
      ).toThrow(/publish lock busy/);
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        // The holder has already exited.
      }
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
