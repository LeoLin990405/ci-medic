// R31-05: a paused publish-lock holder is not stolen, malformed traces exit 2, and the
// default-concurrency budgets below are exercised by the suite run rather than this file.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiClientFactory, EXIT_CODES, runCli } from "../../../src/control/index.js";
import { publishUtf8ViaPinnedCwd } from "../../../src/intake/application/pinned-cwd-publish.js";

const GOAL = "g_01JD0000000000000000R3105A";
const VIEWER = "viewer_r31_05_token_0123456789abcdef012345";

function holdLock(lockPath: string): { stop: () => void } {
  const ready = `${lockPath}.ready`;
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
      lockPath,
      ready,
    ],
    { stdio: "ignore" },
  );
  const deadline = Date.now() + 3_000;
  while (!existsSync(ready) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  if (!existsSync(ready)) {
    child.kill("SIGKILL");
    throw new Error("publish-lock holder did not acquire the kernel lock");
  }
  process.kill(child.pid ?? 0, "SIGSTOP");
  return {
    stop: () => {
      try {
        process.kill(child.pid ?? 0, "SIGKILL");
      } catch {
        // The holder has already exited.
      }
    },
  };
}

describe("R31-05 publish lock and malformed verify-trace", () => {
  it("does not steal a paused holder's lock, and a second reclaimer cannot unlink it either", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r31-05-pause-"));
    const lock = join(parent, ".publish-lock-prepared.json");
    writeFileSync(lock, "", { mode: 0o600 });
    const old = new Date(Date.now() - 10_000);
    utimesSync(lock, old, old);
    const before = lstatSync(lock).ino;
    const held = holdLock(lock);
    try {
      const publish = (): void =>
        publishUtf8ViaPinnedCwd(parent, join(parent, "prepared.json"), `.stage-${Date.now()}`, "{\"ok\":true}\n", 0o600);
      expect(publish).toThrow(/publish lock busy/);
      expect(publish).toThrow(/publish lock busy/);
      expect(lstatSync(lock).ino, "neither reclaimer may replace the held lock inode").toBe(before);
      expect(readFileSync(lock, "utf8")).toBe("");
    } finally {
      held.stop();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("online verify-trace returns exit 2 for an empty event array and for a null entry", async () => {
    const cases = [
      { events: [] as unknown[], chainSeq: 1 },
      { events: [null] as unknown[], chainSeq: 1 },
    ];
    for (const item of cases) {
      const tmp = mkdtempSync(join(tmpdir(), "cimedic-r31-05-trace-"));
      try {
        let stderr = "";
        const code = await runCli(["verify-trace", GOAL], {
          env: { CIMEDIC_DATA_DIR: tmp, CIMEDIC_TOKEN_VIEWER: VIEWER },
          cwd: tmp,
          io: {
            stdout: () => undefined,
            stderr: (line) => {
              stderr += line;
            },
            isTTY: false,
          },
          apiClient: ApiClientFactory.create("fake", {
            handler: {
              getTrace: async () => ({
                goal_id: GOAL,
                generated_at: "2026-11-29T09:05:00.000Z",
                chain: {
                  ok: false,
                  length: 0,
                  head: "ab".repeat(32),
                  head_seq: item.chainSeq,
                  first_bad_seq: null,
                  reason: "head_mismatch",
                  expected_head: null,
                },
                events: item.events,
              }),
            },
          }).port,
        });
        expect(code, `stderr=${stderr} events=${JSON.stringify(item.events)}`).toBe(EXIT_CODES.USAGE_OR_INPUT);
        expect(stderr).not.toMatch(/head_mismatch/);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });
});
