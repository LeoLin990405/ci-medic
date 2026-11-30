// R22-05 Canon TDD tests (A2 #3: C7-CLI-04, C7-KILL-03):
// `formatKillReport` MUST sanitize EVERY rendered field (task_id, workspace, process, state,
// goal_id, terminal detail): strip ANSI CSI/OSC + C0/C1/DEL + Unicode line/bidi controls and
// neutralize `|` inside cells, so anomalous event payloads cannot forge report lines or emit raw
// control bytes to the terminal.
// R28-02 update: the C1 confirmation boundary now REJECTS these malicious payloads before any
// rendering (fail closed, key retained, zero control bytes in CLI output). The renderer
// sanitization regression is preserved by exercising formatKillReport directly as defense-in-depth.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApiClientFactory,
  EXIT_CODES,
  listPendingKills,
  runCli,
  savePendingKill,
} from "../../../src/control/index.js";
import { deriveKillReport, formatKillReport, type KillReport } from "../../../src/orchestration/index.js";

const GOAL_ID = "g_01JD000000000000000000R22K";
const EVIL_TASK = "t_01JD000000000000000000T1\u001b[31m\r\n| forged-task";
const EVIL_WS = "ws-ref\u001b[31m\r\n| evil-ws\u2028\u202e";
const EVIL_PROC = "proc\u0007ess|name\u001b[0m";
const EVIL_REASON = "kill_switch\r\nforged terminal | line\u0007";

const evilEvents = [
  {
    goal_id: GOAL_ID,
    goal_seq: 1,
    type: "task.created",
    ts: "2026-11-28T12:00:00Z",
    task_id: EVIL_TASK,
    payload: { task_id: EVIL_TASK, workspace_ref: EVIL_WS },
  },
  {
    goal_id: GOAL_ID,
    goal_seq: 2,
    type: "outbox.enqueued",
    ts: "2026-11-28T12:00:01Z",
    task_id: EVIL_TASK,
    payload: { kind: "start_worker", task_id: EVIL_TASK },
  },
  {
    goal_id: GOAL_ID,
    goal_seq: 3,
    type: "worker.started",
    ts: "2026-11-28T12:00:02Z",
    task_id: EVIL_TASK,
    payload: { handle: { container_name: EVIL_PROC } },
  },
  {
    goal_id: GOAL_ID,
    goal_seq: 4,
    type: "worker.exited",
    ts: "2026-11-28T12:00:03Z",
    task_id: EVIL_TASK,
    payload: { reason: "cancelled" },
  },
  {
    goal_id: GOAL_ID,
    goal_seq: 5,
    type: "goal.stopped",
    ts: "2026-11-28T12:00:04Z",
    task_id: null,
    payload: { reason: EVIL_REASON },
  },
];

function findForbiddenControlBytes(text: string): number[] {
  const bad: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) continue; // report line separator
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      bad.push(code);
    }
    if (
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      bad.push(code);
    }
  }
  return bad;
}

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (c: string) => {
        stdout += c;
      },
      stderr: (c: string) => {
        stderr += c;
      },
      isTTY: false,
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function makeFakeApi() {
  return ApiClientFactory.create("fake", {
    handler: {
      killGoal: async () => ({
        accepted: true,
        request_id: "r_r2205",
        kill_id: "kill-44444444444444444444444444444444",
      }),
      getGoal: async (gid: string) => ({ id: gid, state: "stopped", last_seq: 5 }),
      getGoalEvents: async () => ({ events: evilEvents, next_after: null, has_more: false }),
    },
  }).port;
}

function assertCleanFailClosedOutput(stdout: string, stderr: string, label: string): void {
  const combined = stdout + stderr;
  expect(
    findForbiddenControlBytes(combined),
    `${label}: 0 raw control/escape/Unicode line-bidi bytes; output=${JSON.stringify(combined)}`,
  ).toEqual([]);
  expect(combined, `${label}: no forged task line`).not.toContain("| forged-task");
  expect(combined, `${label}: no forged workspace line`).not.toContain("| evil-ws");
  expect(combined, `${label}: no forged terminal line`).not.toContain("| line");
  expect(combined, `${label}: malicious payloads must not render a cleanup row`).not.toContain("gone (cancelled)");
}

describe("R22-05 formatKillReport terminal control-byte and table-delimiter sanitization", () => {
  it("A2 #3 + R28-02: CLI kill rejects malicious task_id/workspace_ref/process/terminal reason at the C1 boundary (fail closed, clean output, key retained)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r22-05-kill-"));
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      const io = makeIo();
      const code = await runCli(["kill", GOAL_ID], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "tok-op-r22-05" },
        cwd: tmp,
        io: io.io,
        apiClient: makeFakeApi(),
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 500,
      });
      expect(code, `stderr=${io.stderr}`).not.toBe(EXIT_CODES.SUCCESS);
      assertCleanFailClosedOutput(io.stdout, io.stderr, "kill");
      expect(listPendingKills(dataDir), "recovery key MUST be preserved on corrupt evidence").toHaveLength(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2 #3 + R28-02: CLI kill --resume rejects the same malicious event fields at the C1 boundary (fail closed, clean output, key retained)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r22-05-resume-"));
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      savePendingKill(dataDir, {
        idempotency_key: "cli-kill-r22-05-resume",
        scope: "goal",
        actor_role: "operator",
        goal_id: GOAL_ID,
        api_url: "http://127.0.0.1:19895",
        instance_id: "inst-r22-05",
      });
      const io = makeIo();
      const code = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: "http://127.0.0.1:19895",
          CIMEDIC_TOKEN_OPERATOR: "tok-op-r22-05",
        },
        cwd: tmp,
        io: io.io,
        apiClient: makeFakeApi(),
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 500,
      });
      expect(code, `stderr=${io.stderr}`).not.toBe(EXIT_CODES.SUCCESS);
      assertCleanFailClosedOutput(io.stdout, io.stderr, "kill --resume");
      expect(listPendingKills(dataDir), "recovery key MUST be preserved on corrupt evidence").toHaveLength(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2 #3: formatKillReport strips Unicode line/bidi controls and neutralizes | inside every rendered cell (defense-in-depth)", () => {
    // R28-02: deriveKillReport now rejects the malicious stream at the C1 boundary...
    const derived = deriveKillReport(GOAL_ID, evilEvents as unknown as Parameters<typeof deriveKillReport>[1]);
    expect(derived.confirmed).toBe(false);
    // ...while the renderer itself MUST still sanitize every cell should a report ever carry
    // anomalous fields (exact line/column structure preserved).
    const report: KillReport = {
      goal_id: GOAL_ID,
      rows: [{ task_id: EVIL_TASK, kind: "worker", workspace: EVIL_WS, process: EVIL_PROC, state: "gone (cancelled)" }],
      terminal: { state: "stopped", detail: EVIL_REASON },
      confirmed: true,
    };
    const formatted = formatKillReport(report);
    expect(findForbiddenControlBytes(formatted)).toEqual([]);
    const lines = formatted.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("task | kind | workspace | process | state");
    expect(lines[1]!.split(" | ")).toHaveLength(5);
    expect(lines[2]!.startsWith(`goal ${GOAL_ID} stopped(`)).toBe(true);
    expect(formatted).not.toContain("\u2028");
    expect(formatted).not.toContain("\u202e");
    expect(formatted).not.toContain("| forged-task");
    expect(formatted).not.toContain("| evil-ws");
    expect(formatted).not.toContain("| line");
  });
});