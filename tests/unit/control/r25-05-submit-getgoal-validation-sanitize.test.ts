// R25-05 Canon TDD (A1 #5 + A2 Imp #2): the HTTP client MUST strictly validate submitGoal/getGoal
// response payloads (status, plain object, GOAL_ID_RE id, numeric budget/spent); the CLI MUST guard
// GOAL_ID_RE before saveLastGoal and before printing in goal submit / cli-main / runLocalCi; saveLastGoal
// MUST reject malformed ids; and `goal show` MUST terminal-sanitize nested budget/spent so C0/DEL/C1,
// ESC/CSI/OSC, and bidi controls never reach stdout. Malicious injected Goal IDs leave last-goal untouched.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApiClientFactory,
  EXIT_CODES,
  runCli,
  saveLastGoal,
} from "../../../src/control/index.js";
import { ApiHttpError } from "../../../src/control/ports/api-client.js";

const REPO_ROOT = resolve(process.cwd());
const G1 = "g_01JD00000000000000000000G1";
const API_URL = "http://127.0.0.1:19963";
const OP_TOKEN = ["tok", "op", "r25", "05"].join("-");
const VIEW_TOKEN = ["tok", "vw", "r25", "05"].join("-");
const ESC = "\u001b";
const CSI = "\u009b";
const MALICIOUS_ID = ["g", "bad"].join("_") + ESC + "[31m";

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
      isTTY: false,
    },
    out: () => stdout,
    err: () => stderr,
  };
}

function hasRawControl(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c === 0x0a) continue; // legitimate line separator between report lines
    if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f)) return true;
    if (c === 0x2028 || c === 0x2029 || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return true;
  }
  return false;
}

describe("R25-05 strict submitGoal/getGoal validation, Goal-ID guard, and compound terminal sanitization", () => {
  it("A1 #5: HTTP submitGoal rejects a malicious/non-ULID goal id payload with invalid_goal_response", async () => {
    const api = ApiClientFactory.create("http", {
      baseUrl: API_URL,
      fetchImpl: async () => ({
        ok: true,
        status: 201,
        headers: { get: () => null },
        text: async () => JSON.stringify({ id: MALICIOUS_ID, state: "classify" }),
      }),
    }).port;
    await expect(
      api.submitGoal({ idempotencyKey: "idem-r25-05-bad", body: { objective: "x" } }, OP_TOKEN),
    ).rejects.toMatchObject({ code: "invalid_goal_response" });
  });

  it("A1 #5: HTTP submitGoal rejects a non-200/201 status and a non-object payload", async () => {
    for (const resp of [
      { status: 500, body: { id: G1, state: "classify" } },
      { status: 201, body: [G1] },
      { status: 201, body: { id: G1, state: "classify", budget: { max_tokens: "lots" } } },
    ]) {
      const api = ApiClientFactory.create("http", {
        baseUrl: API_URL,
        fetchImpl: async () => ({
          ok: resp.status < 400,
          status: resp.status,
          headers: { get: () => null },
          text: async () => JSON.stringify(resp.body),
        }),
      }).port;
      await expect(
        api.submitGoal({ idempotencyKey: "idem-r25-05-bad2", body: { objective: "x" } }, OP_TOKEN),
      ).rejects.toBeInstanceOf(ApiHttpError);
    }
  });

  it("A1 #5: HTTP getGoal rejects id mismatch and C1/CSI-contaminated numeric budget/spent", async () => {
    const badPayloads = [
      { id: "g_01JD00000000000000000000G2", state: "stopped" },
      { id: G1, state: "stopped", budget: { nested: CSI + "31m" } },
      { id: G1, state: "stopped", spent: { tokens: -5 } },
      { id: G1, state: 42 },
    ];
    for (const body of badPayloads) {
      const api = ApiClientFactory.create("http", {
        baseUrl: API_URL,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify(body),
        }),
      }).port;
      await expect(api.getGoal(G1, VIEW_TOKEN)).rejects.toBeInstanceOf(ApiHttpError);
    }
  });

  it("A2 Imp #2: saveLastGoal rejects malformed Goal IDs and writes nothing", () => {
    for (const bad of ["..", "../kill", MALICIOUS_ID, "g_bad"]) {
      const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r25-05-lastgoal-"));
      try {
        expect(() => saveLastGoal(dataDir, bad), `saveLastGoal(${JSON.stringify(bad)})`).toThrow();
        expect(existsSync(join(dataDir, "cli", "last-goal"))).toBe(false);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    }
  });

  it("A1 #5 / A2 Imp #2: CLI goal submit --request-file with malicious response id leaves last-goal untouched and emits 0 raw control sequences", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r25-05-submit-"));
    try {
      const reqFile = join(dataDir, "req.json");
      writeFileSync(reqFile, JSON.stringify({ idempotency_key: "idem-r25-05-submit", body: { objective: "x" } }), { mode: 0o600 });
      const api = ApiClientFactory.create("fake", {
        handler: {
          submitGoal: async () => ({ created: true, goal: { id: MALICIOUS_ID, state: "classify" } }),
        },
      }).port;
      const { io, out, err } = makeIo();
      const code = await runCli(["goal", "submit", "--request-file", reqFile], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
      });
      expect(code, `stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
      expect(existsSync(join(dataDir, "cli", "last-goal")), "last-goal MUST be untouched").toBe(false);
      expect(hasRawControl(out()), "0 raw terminal control sequences on stdout").toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 Imp #2: CLI goal show terminal-sanitizes C1/CSI bytes nested in budget/spent (0 raw control sequences)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r25-05-show-"));
    try {
      const api = ApiClientFactory.create("fake", {
        handler: {
          getGoal: async (gid: string) => ({
            id: gid,
            state: "stopped",
            budget: { max_tokens: 300000, evil: CSI + "31m" + ESC + "]0;title\u0007" },
            spent: { tokens: 0, evil: ESC + "[31mRED" + "\u202e" },
          }),
        },
      }).port;
      const { io, out } = makeIo();
      const code = await runCli(["goal", "show", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_VIEWER: VIEW_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
      });
      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(out()).toContain("budget:");
      expect(out()).toContain("spent:");
      expect(hasRawControl(out()), `0 raw terminal control sequences; out=${JSON.stringify(out())}`).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A1 #5: cli-main.ts and runLocalCi (trigger.ts) guard GOAL_ID_RE before saveLastGoal / stdout print", () => {
    const cliMain = readFileSync(join(REPO_ROOT, "src/cli-main.ts"), "utf8");
    const submitIdx = cliMain.indexOf("submitGoal: async (idempotencyKey, body, signal)");
    expect(submitIdx).toBeGreaterThan(-1);
    const submitSlice = cliMain.slice(submitIdx, submitIdx + 900);
    expect(submitSlice, "cli-main must guard GOAL_ID_RE before saveLastGoal").toMatch(/GOAL_ID_RE\.test\(goalId\)[\s\S]*?saveLastGoal/);

    const trigger = readFileSync(join(REPO_ROOT, "src/intake/adapters/local-ci/trigger.ts"), "utf8");
    const printIdx = trigger.indexOf('options.stdout(`${submitted.created ? "created" : "replayed"} ${submitted.goalId}');
    expect(printIdx).toBeGreaterThan(-1);
    const beforePrint = trigger.slice(Math.max(0, printIdx - 400), printIdx);
    expect(beforePrint, "trigger must guard GOAL_ID_RE before printing goalId").toMatch(/GOAL_ID_RE\.test\(submitted\.goalId\)/);
  });
});
