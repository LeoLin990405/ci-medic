// R24-04 Canon TDD (A2 Imp #3): bound request_id/kill_id in parseErrorBody and sanitize EVERY
// operator-printed error/Goal field (code, request_id, kill_id, message, state, outcome, stop_reason)
// before it reaches stdout/stderr so a hostile backend cannot drive the operator terminal.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApiClientFactory,
  ApiHttpError,
  EXIT_CODES,
  runCli,
} from "../../../src/control/index.js";
import type { HttpFetchLike } from "../../../src/control/adapters/cli/api-client-factory.js";

const VALID_GOAL = "g_01JD00000000000000000000G1";
const API_URL = "http://127.0.0.1:19970";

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

function hasControl(s: string): boolean {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0080-\u009f\u001b]/.test(s);
}

async function errorFrom(body: unknown): Promise<ApiHttpError> {
  const fetchImpl: HttpFetchLike = async () => ({
    ok: false,
    status: 500,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  });
  const client = ApiClientFactory.create("http", { baseUrl: API_URL, fetchImpl }).port;
  try {
    await client.getGoal(VALID_GOAL, "tok");
  } catch (err) {
    return err as ApiHttpError;
  }
  throw new Error("expected getGoal to throw");
}

describe("R24-04 terminal sanitization of CLI error and Goal display fields", () => {
  it("A2 Imp #3: handleApiError strips terminal control sequences from code, request_id, kill_id, and message", async () => {
    const api = ApiClientFactory.create("fake", {
      handler: {
        getGoal: async () => {
          throw new ApiHttpError(
            500,
            "internal\u001b[31m",
            "msg\u001b[2J",
            "r_\u001b]0;evil\u0007x",
            "kill-\u0000abc",
          );
        },
      },
    }).port;
    const io = makeIo();
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r24-04-sanitize-"));
    let code: number;
    try {
      code = await runCli(["goal", "show", VALID_GOAL], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_VIEWER: "vw-token-0123456789abcdef" },
        cwd: dataDir,
        io: io.io,
        apiClient: api,
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
    expect(code).toBe(EXIT_CODES.UNEXPECTED);
    expect(hasControl(io.stderr), `stderr must be terminal-safe: ${JSON.stringify(io.stderr)}`).toBe(false);
  });

  it("A2 Imp #3: goal show strips terminal control sequences from id, state, and stop_reason fields", async () => {
    const api = ApiClientFactory.create("fake", {
      handler: {
        getGoal: async () => ({
          id: `${VALID_GOAL}\u001b[31m`,
          state: "classify\u001b]0;evil\u0007",
          size: null,
          outcome: null,
          stop_reason: "\u0000\u0007evil\r\n",
          budget: null,
          spent: null,
        }),
      },
    }).port;
    const io = makeIo();
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r24-04-sanitize-"));
    let code: number;
    try {
      code = await runCli(["goal", "show", VALID_GOAL], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_VIEWER: "vw-token-0123456789abcdef" },
        cwd: dataDir,
        io: io.io,
        apiClient: api,
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
    expect(code).toBe(EXIT_CODES.SUCCESS);
    expect(hasControl(io.stdout), `stdout must be terminal-safe: ${JSON.stringify(io.stdout)}`).toBe(false);
  });

  it("A2 Imp #3: parseErrorBody bounds request_id to <=80 chars and kill_id to the strict grammar", async () => {
    const longReq = await errorFrom({
      error: { code: "internal", message: "m", request_id: "x".repeat(81), kill_id: `kill-${"a".repeat(32)}` },
    });
    expect(longReq.requestId, "over-length request_id must be dropped").toBeNull();

    const badKill = await errorFrom({
      error: { code: "internal", message: "m", request_id: "r_ok", kill_id: "not-a-kill" },
    });
    expect(badKill.killId, "malformed kill_id must be dropped").toBeUndefined();

    const valid = await errorFrom({
      error: { code: "internal", message: "m", request_id: "r_ok", kill_id: `kill-${"a".repeat(32)}` },
    });
    expect(valid.requestId).toBe("r_ok");
    expect(valid.killId).toBe(`kill-${"a".repeat(32)}`);
  });
});