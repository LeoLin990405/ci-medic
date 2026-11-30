// R26-02 Canon TDD (A1 #2 + A2 #4): on initial single-Goal kill, the CLI MUST retain the pending-kill
// resume key until confirmed cleanup (exit 0). A generic / wrong-instance HTTP 404 (proxy, wrong service)
// and even a backend unknown-Goal 404 that has NO verifiable refusal receipt MUST BOTH leave the key on
// disk and exit non-zero (never delete pending-kill on an unverified/foreign 404). The HTTP client MUST
// also surface the response instance identity on the error so the CLI could verify a receipt if one were
// ever defined.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApiClientFactory,
  ApiHttpError,
  EXIT_CODES,
  listPendingKills,
  runCli,
  type ApiClient,
} from "../../../src/control/index.js";

const G1 = "g_01JD00000000000000000000G1";
const API_URL = "http://127.0.0.1:19964";
const OP_TOKEN = ["tok", "op", "r26", "02"].join("-");
const INSTANCE_ID = "inst-r26-02";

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

function fakeApi(killGoal: ApiClient["killGoal"]): ApiClient {
  return ApiClientFactory.create("fake", {
    handler: {
      probeInstanceId: async () => INSTANCE_ID,
      killGoal,
    } as never,
  }).port;
}

describe("R26-02 preserve pending-kill resume key across unverified initial single-Goal HTTP 404", () => {
  const scenarios: Array<{ name: string; killGoal: ApiClient["killGoal"] }> = [
    {
      name: "generic / wrong-instance 404 (no matching instance identity)",
      killGoal: async () => {
        throw new ApiHttpError(404, "not_found", "HTTP 404", null);
      },
    },
    {
      name: "backend unknown-Goal 404 without a verifiable refusal receipt",
      killGoal: async () => {
        throw new ApiHttpError(404, "not_found", "goal not found", null, undefined, INSTANCE_ID);
      },
    },
  ];

  for (const scenario of scenarios) {
    it(`A1 #2 / A2 #4: CLI kill on ${scenario.name} retains pending-kill and exits non-zero`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r26-02-"));
      try {
        const { io, err } = makeIo();
        const code = await runCli(["kill", G1], {
          env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
          cwd: dataDir,
          io,
          apiClient: fakeApi(scenario.killGoal),
          killConfirmTimeoutMs: 200,
          pollIntervalMs: 5,
        });
        expect(code, `${scenario.name} stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
        expect(listPendingKills(dataDir), `${scenario.name} pending-kill MUST be retained`).toHaveLength(1);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  }

  it("A2 #4: HTTP client surfaces the response instance identity on a non-ok error instead of rejecting before reading it", async () => {
    const { port } = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:8787",
      retryDelaysMs: [1, 1, 1],
      fetchImpl: async () => ({
        ok: false,
        status: 404,
        headers: { get: (n: string) => (n.toLowerCase() === "x-cimedic-instance-id" ? INSTANCE_ID : null) },
        text: async () => JSON.stringify({ error: { code: "not_found", message: "nf" } }),
      }),
    });
    let caught: unknown;
    try {
      await port.killGoal(G1, "cli-kill-r26-02", "tok");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiHttpError);
    expect((caught as ApiHttpError).status).toBe(404);
    expect((caught as ApiHttpError).instanceId).toBe(INSTANCE_ID);
  });
});
