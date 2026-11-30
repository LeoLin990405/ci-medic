// R25-04 Canon TDD (A2 #3): when the unknown-Goal `goal_kill_not_found` audit row itself fails to
// persist, GoalService.killGoal MUST NOT leak a 404 (which would let the CLI delete pending-kill without
// a durable audit row). Unless the audit error is a non-not_found GoalServiceError (re-thrown as-is),
// it MUST map to `not_ready` (HTTP 503) carrying the kill_id, and the CLI MUST retain pending-kill.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGoalService, GoalServiceError } from "../../../src/orchestration/index.js";
import type {
  ArtifactBlobStorePort,
  GoalEventStorePort,
} from "../../../src/orchestration/ports/goal-service-ports.js";
import {
  ApiClientFactory,
  EXIT_CODES,
  listPendingKills,
  runCli,
} from "../../../src/control/index.js";
import { ApiHttpError } from "../../../src/control/ports/api-client.js";
import { mapErrorToControl, STATUS_BY_CODE } from "../../../src/control/adapters/http/http-protocol.js";

const FLAGS = {
  "worker.real": false,
  "sandbox.container": false,
  "review.llm": false,
  "trigger.github": false,
  "workflow.large": false,
  "telemetry.otlp": false,
} as const;

const UNKNOWN = "g_01JD0000000000000000000099";
const OP_TOKEN = ["tok", "op", "r25", "04"].join("-");

function noopArtifact(): ArtifactBlobStorePort {
  return {
    putBlob: async () => ({ sha256: "0".repeat(64), bytes: 0 }),
    getArtifact: async () => null,
  };
}

function makeAuditFailStore(auditError: () => unknown): GoalEventStorePort {
  return {
    findGoalByExternalRef: async () => null,
    countActiveGoals: async () => 0,
    createGoal: async () => {
      throw new Error("unused");
    },
    getGoal: async () => null,
    readEvents: async () => [],
    async requestKill() {
      const err = new Error("missing") as Error & { name: string };
      err.name = "GoalNotFound";
      throw err;
    },
    resumeKill: async () => ({ goal_ids: [] }),
    recordOperatorAction: async () => {
      throw auditError();
    },
  };
}

function makeSvc(auditError: () => unknown) {
  return createGoalService({
    store: makeAuditFailStore(auditError),
    artifactStore: noopArtifact(),
    fixtureLoader: { loadForTarget: () => null },
    flags: { ...FLAGS },
    knownSecrets: [],
    maxActiveGoals: 5,
  });
}

describe("R25-04 unknown-Goal audit failure maps to 503 not_ready (never 404)", () => {
  const auditFailures: Array<{ name: string; make: () => unknown }> = [
    { name: "plain { name: GoalNotFound }", make: () => Object.assign(new Error("nf"), { name: "GoalNotFound" }) },
    { name: "GoalServiceError(not_found)", make: () => new GoalServiceError("not_found") },
    { name: "plain { code: not_found }", make: () => Object.assign(new Error("nf"), { code: "not_found" }) },
  ];

  for (const failure of auditFailures) {
    it(`A2 #3: audit failure ${failure.name} yields not_ready (503) with kill_id, never not_found (404)`, async () => {
      const svc = makeSvc(failure.make);
      try {
        await svc.killGoal({
          goalId: UNKNOWN,
          idempotencyKey: "kill-r25-04-unknown",
          actorRole: "operator",
          requestId: "r_01JD0000000000000000000001",
        });
        expect.unreachable("killGoal must reject");
      } catch (err) {
        expect((err as { code?: string }).code, `audit failure ${failure.name}`).toBe("not_ready");
        expect((err as { killId?: string }).killId).toMatch(/^kill-[0-9a-f]{32}$/);
        // The HTTP control mapping MUST be 503, never 404.
        const control = mapErrorToControl(err);
        expect(STATUS_BY_CODE[control.code]).toBe(503);
      }
    });
  }

  it("A2 #3: a non-not_found GoalServiceError from the audit port is re-thrown unchanged", async () => {
    const svc = makeSvc(() => new GoalServiceError("idempotency_conflict"));
    await expect(
      svc.killGoal({
        goalId: UNKNOWN,
        idempotencyKey: "kill-r25-04-conflict",
        actorRole: "operator",
        requestId: "r_01JD0000000000000000000002",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
  });

  it("A2 #3: CLI kill against a 503 not_ready unknown-Goal response retains pending-kill and exits non-zero", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r25-04-cli-"));
    try {
      const G1 = "g_01JD00000000000000000000G1";
      const api = ApiClientFactory.create("fake", {
        handler: {
          killGoal: async () => {
            throw new ApiHttpError(503, "not_ready", "audit unavailable", "r_r2504");
          },
        },
      }).port;
      let stderr = "";
      const code = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
        cwd: dataDir,
        io: {
          stdout: () => undefined,
          stderr: (s: string) => {
            stderr += s;
          },
          isTTY: false,
        },
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(code, `stderr=${stderr}`).not.toBe(EXIT_CODES.SUCCESS);
      expect(listPendingKills(dataDir), "pending-kill MUST be retained on 503").toHaveLength(1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
