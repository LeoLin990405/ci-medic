// R20-05 Canon TDD regression tests (A2 #4: C7-CLI-04, C7-CLI-04a, INV-CLI-1):
// `monitor` MUST sanitize `event.goal_id` (and all rendered header/id/type/body fields) through
// `stripTerminalControl` BEFORE slicing the 12-char short ID prefix so ANSI CSI, OSC, C0, DEL,
// and C1 control bytes in HTTP event responses can never reach the terminal.
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApiClientFactory,
  formatMonitorLine,
  runCli,
} from "../../../src/control/index.js";

function findForbiddenControlBytes(line: string): number[] {
  const bad: number[] = [];
  for (let i = 0; i < line.length; i += 1) {
    const code = line.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      bad.push(code);
    }
  }
  return bad;
}

describe("R20-05 monitor terminal control-character sanitization on event.goal_id and body", () => {
  it("A2 #4: CLI monitor over real HTTP getGoalEvents strips CSI, OSC, C0, DEL, and C1 control bytes from event.goal_id and body before slicing", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r20-05-monitor-"));
    const eventsPage = {
      events: [
        {
          goal_id: "\u001b[31mg_01JD00000000000000000000G1",
          goal_seq: 1,
          type: "worker.output",
          payload: { text: "\u001b]0;pwned\u0007hello\u001b[2J\r\u0000\u0008\u009b31mbody" },
        },
        {
          goal_id: "\u001b]0;title-inject\u0007\u009b32mg_02JD11111111111111111111G2",
          goal_seq: 2,
          type: "agent.decision\u001b[35m",
          payload: { kind: "classify\u009d0;osc8\u009c", size: "small\u0007" },
        },
        {
          goal_id: "\u0000\u0007\u0008\r\u007f\u0085g_03JD22222222222222222222G3",
          goal_seq: 3,
          type: "goal.finished",
          payload: { outcome: "ok\u001b]52;c;ZGF0YQ==\u001b\\" },
        },
      ],
      next_after: null,
      has_more: false,
    };

    const handler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      if (req.url?.includes("/events")) {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(eventsPage));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: "not_found", message: "not found" }));
    };

    // R27-05 (A2 Imp #2): attach an error listener and use real loopback whenever allowed; ONLY on
    // EPERM/EACCES (network-restricted sandbox) run the EXACT same HTTP client + raw JSON response
    // assertions through an injected loopback-free fetch transport — 0 skipped assertions, 0 crashes.
    let server: import("node:http").Server | null = null;
    let apiUrl = "http://127.0.0.1:19961";
    let loopbackDenied = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const s = createServer(handler);
        s.once("error", reject);
        s.listen(0, "127.0.0.1", () => resolve());
        server = s;
      });
      const addr = server!.address();
      if (!addr || typeof addr === "string") throw new Error("failed to bind loopback test server");
      apiUrl = `http://127.0.0.1:${addr.port}`;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") throw err;
      loopbackDenied = true;
      server = null;
    }
    const fallbackFetch = async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/events")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify(eventsPage),
        };
      }
      return {
        ok: false,
        status: 404,
        headers: { get: () => null },
        text: async () => JSON.stringify({ code: "not_found", message: "not found" }),
      };
    };
    const apiClient = loopbackDenied
      ? ApiClientFactory.create("http", {
          baseUrl: apiUrl,
          fetchImpl: fallbackFetch as unknown as typeof fetch,
        }).port
      : undefined;

    try {
      // 1. Plain non-TTY output: zero raw escape or C0/DEL/C1 bytes anywhere!
      let plainOut = "";
      let plainErr = "";
      const exitPlain = await runCli(["monitor", "g_01JD00000000000000000000G1"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: apiUrl,
          CIMEDIC_TOKEN_VIEWER: "v-tok",
        },
        cwd: dataDir,
        pollIntervalMs: 5,
        io: {
          stdout: (s: string) => {
            plainOut += s;
          },
          stderr: (s: string) => {
            plainErr += s;
          },
          isTTY: false,
        },
        ...(apiClient ? { apiClient } : {}),
      });

      expect(exitPlain, `stderr=${plainErr}`).toBe(0);
      const plainLines = plainOut.trimEnd().split("\n");
      expect(plainLines).toHaveLength(3);
      for (const line of plainLines) {
        expect(
          findForbiddenControlBytes(line),
          `plain monitor line MUST contain 0 raw control/escape bytes; line=${JSON.stringify(line)}`,
        ).toEqual([]);
      }
      // Verify short ID prefix was sliced AFTER stripping control sequences (12 printable chars)!
      expect(plainLines[0]).toContain("[monitor] g_01JD000000 worker.output");
      expect(plainLines[1]).toContain("[monitor] g_02JD111111 agent.decision");
      expect(plainLines[2]).toContain("[monitor] g_03JD222222 goal.finished");

      // 2. Colored TTY output: ANSI colour ONLY at line start/end, zero control bytes inside!
      let colorOut = "";
      const exitColor = await runCli(["monitor", "g_01JD00000000000000000000G1"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: apiUrl,
          CIMEDIC_TOKEN_VIEWER: "v-tok",
          FORCE_COLOR: "1",
        },
        cwd: dataDir,
        pollIntervalMs: 5,
        io: {
          stdout: (s: string) => {
            colorOut += s;
          },
          stderr: () => undefined,
          isTTY: true,
        },
        ...(apiClient ? { apiClient } : {}),
      });
      expect(exitColor).toBe(0);
      const colorLines = colorOut.trimEnd().split("\n");
      expect(colorLines).toHaveLength(3);
      for (const line of colorLines) {
        expect(line.startsWith("\u001b[")).toBe(true);
        expect(line.endsWith("\u001b[0m")).toBe(true);
        const inner = line.replace(/^\u001b\[[0-9;]*m/, "").replace(/\u001b\[0m$/, "");
        expect(
          findForbiddenControlBytes(inner),
          `colored monitor inner body MUST contain 0 raw control/escape bytes; inner=${JSON.stringify(inner)}`,
        ).toEqual([]);
      }
    } finally {
      if (server !== null) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #4: formatMonitorLine neutralizes CSI, OSC, C0, DEL, C1, and newline injection in goal_id before 12-char slice", () => {
    const line = formatMonitorLine(
      {
        goal_id: "\u001b[31m\u001b]0;evil\u0007\r\n\u009b1Ag_ABCDEFGHIJKLMNOP",
        type: "worker.output",
        payload: { text: "ok\u001b[33m\u0000" },
      },
      { color: false },
    );
    expect(findForbiddenControlBytes(line)).toEqual([]);
    expect(line).not.toContain("\n");
    expect(line).toContain("[monitor]  g_ABCDEFGHI");
  });
});
