// v6.4 acceptance encodings that the frozen schema file does not rename.
import { expect, it } from "vitest";
import { aLockEntry, anEvent, ID } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";

it("reads a result batch from event envelopes", async () => {
  const checkResultBatch = await importOrFail<
    (
      claim: null,
      target: Record<string, unknown>,
      events: Array<Record<string, unknown>>,
    ) => { ok: true } | { code: string }
  >(KERNEL, "checkResultBatch");
  const dead = anEvent("outbox.dead");
  Object.assign(dead["payload"] as Record<string, unknown>, {
    outbox_id: "S", kind: "start_worker", error_code: "claims_exhausted",
  });
  const exited = anEvent("worker.exited");
  Object.assign(exited["payload"] as Record<string, unknown>, {
    outbox_id: "S", reason: "crashed", exit_code: null, signal: null, detail: "no trace of a start",
  });
  expect(checkResultBatch(null, {
    kind: "start_worker", outbox_id: "S", task_id: ID.task, state: "dead", error_code: "claims_exhausted",
    spawn_intent_at: null, worker_started: false,
  }, [dead, exited])).toEqual({ ok: true });
});

it("validates one trusted-lock entry by the #/$defs/entry name", async () => {
  const validator = await importOrFail<
    (name: string) => (value: unknown) => { ok: boolean }
  >(KERNEL, "validator");
  const check = validator("trusted-lock.v1.schema.json#/$defs/entry");
  const entry = aLockEntry("shop", "a".repeat(64)) as {
    scenarios: Array<{ base_tree: string; expected: Record<string, unknown> }>;
  };
  expect(check(entry).ok).toBe(true);
  delete entry.scenarios[0]?.expected[entry.scenarios[0].base_tree];
  expect(check(entry).ok).toBe(false);
});
