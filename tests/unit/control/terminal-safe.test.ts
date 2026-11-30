// INV-CLI-1 (C7-CLI-04a, C7-CLI-03b):
// Untrusted event text is stripped of C0/C1 control characters & ESC sequences, truncated to 160 chars,
// and ANSI colours only wrap line start/end according to TTY / NO_COLOR / FORCE_COLOR rules.
import { describe, expect, it } from "vitest";
import {
  formatMonitorLine,
  shouldUseColor,
  stripTerminalControl,
  truncateSummary,
} from "../../../src/control/index.js";

describe("INV-CLI-1 terminal-safe output and colour rules", () => {
  it("C7-CLI-04a: neutralises OSC, CSI, CR, C0/C1 sequences and truncates summaries to 160 chars", () => {
    const hostile = "\u001b]0;pwned\u0007hello\u001b[2Jworld\r\u009b31mred\u0000\u0008" + "A".repeat(250);
    const cleaned = stripTerminalControl(hostile);
    expect(cleaned).not.toContain("\u001b");
    expect(cleaned).not.toContain("\u0007");
    expect(cleaned).not.toContain("\r");
    expect(cleaned).not.toContain("\u009b");
    expect(cleaned).not.toContain("\u0000");
    expect(cleaned).toContain("hello");
    expect(cleaned).toContain("world");

    const truncated = truncateSummary(cleaned, 160);
    expect(truncated.length).toBeLessThanOrEqual(160);

    const coloredLine = formatMonitorLine(
      {
        goal_id: "g_01JD00000000000000000000G1",
        type: "worker.output",
        payload: { text: hostile },
      },
      { color: true },
    );
    // ANSI colour sequence ONLY at start and reset ONLY at end
    expect(coloredLine.startsWith("\u001b[")).toBe(true);
    expect(coloredLine.endsWith("\u001b[0m")).toBe(true);
    const inner = coloredLine.replace(/^\u001b\[[0-9;]*m/, "").replace(/\u001b\[0m$/, "");
    expect(inner).not.toContain("\u001b");
    expect(inner).not.toContain("\u0007");
    expect(inner).not.toContain("\r");
    const summaryPart = inner.split("worker.output ")[1] ?? "";
    expect(summaryPart.length).toBeLessThanOrEqual(160);
  });

  it("C7-CLI-03b: respects TTY, NO_COLOR, FORCE_COLOR, and gives [guard] a distinct colour", () => {
    expect(shouldUseColor({ isTTY: true, env: {} })).toBe(true);
    expect(shouldUseColor({ isTTY: true, env: { NO_COLOR: "1" } })).toBe(false);
    expect(shouldUseColor({ isTTY: false, env: {} })).toBe(false);
    expect(shouldUseColor({ isTTY: false, env: { FORCE_COLOR: "1" } })).toBe(true);

    const guardLine = formatMonitorLine(
      {
        goal_id: "g_01JD00000000000000000000G1",
        type: "guard.escalated",
        payload: { level: "warn", detector: "repeat_tool_signature", observed: 3, threshold: 3 },
      },
      { color: true },
    );
    const workerLine = formatMonitorLine(
      {
        goal_id: "g_01JD00000000000000000000G1",
        type: "worker.started",
        payload: { task_id: "t_01JD00000000000000000000T1", handle: "pid:123" },
      },
      { color: true },
    );
    const guardCode = /^\u001b\[[0-9;]*m/.exec(guardLine)?.[0];
    const workerCode = /^\u001b\[[0-9;]*m/.exec(workerLine)?.[0];
    expect(guardCode).toBeTruthy();
    expect(workerCode).toBeTruthy();
    expect(guardCode).not.toBe(workerCode);
    expect(guardLine).toContain("[guard]");
  });
});
