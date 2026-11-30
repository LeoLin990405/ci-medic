// R22-04 Canon TDD test (A2 Imp #2: CLI exit may drop the last report lines):
// `src/cli-main.ts` MUST await a bounded drain of backpressured stdout/stderr writes before
// `process.exit`. A real `monitor` run emitting ~180 KB through a pipe whose consumer is paused
// (write() === false) must deliver EVERY line and exit 0; pre-fix process.exit truncates the tail.
// Fault injection at the dependency boundary: a preload fetch hook serves a large historical event
// page (same technique as r10-01 / r9-05), so no loopback listener is required.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(process.cwd());
const GOAL_ID = "g_01JD000000000000000000R22D";
const EVENT_COUNT = 2000;

describe("R22-04 cli-main bounded stream drain before process.exit", () => {
  it("A2 Imp #2: backpressured monitor output (write() === false) fully flushes before exit 0", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r22-04-cli-drain-"));
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const hookPath = join(tmp, "large-events-fetch-hook.mjs");
    writeFileSync(
      hookPath,
      [
        `const gid = ${JSON.stringify(GOAL_ID)};`,
        `const n = ${EVENT_COUNT};`,
        'const hdrs = { get: (name) => (name.toLowerCase() === "x-cimedic-instance-id" ? "inst-r22-04-drain" : null) };',
        "const events = [];",
        "for (let i = 1; i < n; i += 1) {",
        "  events.push({",
        "    goal_id: gid,",
        "    goal_seq: i,",
        '    type: "worker.output",',
        '    ts: "2026-11-28T12:00:00Z",',
        '    payload: { text: `drain-line-${i}-payload-0123456789abcdefghijklmnopqrstuvwxyz` },',
        "  });",
        "}",
        "events.push({",
        "  goal_id: gid,",
        "  goal_seq: n,",
        '  type: "goal.stopped",',
        '  ts: "2026-11-28T12:00:01Z",',
        '  payload: { reason: "kill_switch" },',
        "});",
        "globalThis.fetch = async (input) => {",
        "  const url = String(input);",
        '  if (url.endsWith("/healthz")) {',
        '    return { ok: true, status: 200, headers: hdrs, text: async () => JSON.stringify({ status: "ok" }) };',
        "  }",
        "  if (url.includes(`/v1/goals/${gid}/events`)) {",
        "    return {",
        "      ok: true,",
        "      status: 200,",
        "      headers: hdrs,",
        "      text: async () => JSON.stringify({ events, next_after: null, has_more: false }),",
        "    };",
        "  }",
        "  if (url.endsWith(`/v1/goals/${gid}`)) {",
        '    return { ok: true, status: 200, headers: hdrs, text: async () => JSON.stringify({ id: gid, state: "stopped" }) };',
        "  }",
        '  return { ok: false, status: 404, headers: hdrs, text: async () => JSON.stringify({ error: { code: "not_found", message: "nf" } }) };',
        "};",
      ].join("\n"),
      { mode: 0o600 },
    );

    const child = spawn(
      process.execPath,
      ["--import", pathToFileURL(hookPath).href, join(REPO_ROOT, "src/cli-main.ts"), "monitor", GOAL_ID],
      {
        cwd: tmp,
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          CIMEDIC_API_URL: "http://127.0.0.1:19899",
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_TOKEN_VIEWER: "tok-viewer-r22-04-long",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    // Slow consumer: pause the pipe so the child's writes backpressure (write() === false).
    child.stdout!.pause();
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (c: string) => {
      stdout += c;
    });
    child.stderr!.on("data", (c: string) => {
      stderr += c;
    });
    const exitP = new Promise<{ code: number | null; signal: string | null }>((res) => {
      child.once("exit", (code, signal) => res({ code, signal }));
    });
    const stdoutEnd = new Promise<void>((res) => child.stdout!.once("end", () => res()));

    try {
      await new Promise((r) => setTimeout(r, 400));
      child.stdout!.resume();

      const outcome = await Promise.race([
        exitP.then((r) => ({ kind: "exited" as const, ...r })),
        new Promise<{ kind: "timeout" }>((r) => setTimeout(() => r({ kind: "timeout" }), 15_000)),
      ]);
      await Promise.race([stdoutEnd, new Promise<void>((r) => setTimeout(r, 2_000))]);

      expect(outcome.kind, `cli-main must exit; stderr=${stderr}`).toBe("exited");
      if (outcome.kind === "exited") {
        expect(outcome.code, `monitor must exit 0; stderr=${stderr}`).toBe(0);
      }
      const lines = stdout.trimEnd().split("\n");
      expect(
        lines.length,
        `ALL ${EVENT_COUNT} monitor lines must flush before exit (got ${lines.length}; stderr=${stderr})`,
      ).toBe(EVENT_COUNT);
      expect(lines[0]).toContain("[monitor]");
      expect(lines[lines.length - 1]).toContain("goal.stopped");
      for (const line of lines) {
        expect(line.startsWith("[monitor]")).toBe(true);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        await Promise.race([exitP, new Promise<void>((r) => setTimeout(r, 500))]);
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});