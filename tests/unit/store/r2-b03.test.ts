// Secret rejection must happen before an allow-list error can echo the raw value.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath } from "../../helpers/repo.js";

const SECRET = "s3cretvalue";
const GOAL = "g_01JD00000000000000000000C2";

it("C2-PORT-03 a rejected event does not echo a secret in its idem key or trace id", async () => {
  const prepareEvent = await importOrFail<(draft: Record<string, unknown>, ctx: Record<string, unknown>) => unknown>(
    "src/infra/store/common/prepare.ts",
    "prepareEvent",
  );
  const ctx = {
    entry: "withGoalTx",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 2,
    id: "e_01JD00000000000000000000E1",
    ts: "2026-11-28T00:00:00.000Z",
    prev_hash: "ab".repeat(32),
    knownSecrets: [SECRET],
  };
  await expect(Promise.resolve().then(() => prepareEvent({
    type: "not.allowed",
    v: 1,
    actor: "host",
    payload: {},
    idem_key: `key-${SECRET}`,
    task_id: null,
    causation_id: null,
  }, ctx))).rejects.toMatchObject({
    name: "InvalidEvent",
    errors: [{ path: "/idem_key", code: "secret_in_structural_field" }],
  });
  try {
    prepareEvent({
      type: "not.allowed",
      v: 1,
      actor: "host",
      payload: {},
      idem_key: `key-${SECRET}`,
      task_id: null,
      causation_id: null,
    }, ctx);
  } catch (error) {
    expect(JSON.stringify(error)).not.toContain(SECRET);
  }

  try {
    prepareEvent({
      type: "agent.turn.started",
      v: 1,
      actor: "host",
      payload: { trace_id: SECRET },
      idem_key: "turn-1",
      task_id: null,
      causation_id: "e_01JD00000000000000000000E1",
    }, ctx);
  } catch (error) {
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(error).toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/trace_id", code: "secret_in_structural_field" }],
    });
  }
});

it("C2-PORT-02 the host store is created with the logger secret set", () => {
  const main = readFileSync(repoPath("src/main.ts"), "utf8");
  const host = readFileSync(repoPath("src/orchestration/application/host.ts"), "utf8");
  expect(main).toContain("known_secrets: knownSecrets");
  expect(main).toContain("const knownSecrets = infra.createSecretProvider(process.env).allValues()");
  expect(main).toContain("known: knownSecrets");
  expect(host).toContain("resolveStoreCreate(input.domain.EventStoreFactory)");
  expect(host).toContain("createdStore.start()");
});
