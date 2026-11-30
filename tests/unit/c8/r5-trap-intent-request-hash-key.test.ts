// R5-06 (A1 C6 / A2 C3) Canon TDD reproduction tests:
// - Validate GoalCreate request_body structure & target binding against item.base, compute C1 requestHash(request_body),
//   and enforce C7-INT-05 deterministic slot key `lci-${sha256(requestHash + "\n" + slotLabel).slice(0, 40)}`
//   BOTH before writing initial .intent.json AND on crash recovery / before submitRequestBody.
// - Tampered request_body, tampered idempotency_key, or wrong target.fixture/scenario MUST produce 0 POSTs and exit 11.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import * as slotsMod from "../../../src/control/adapters/cli/trap/slots.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeValidGoalCreate(fixture = "shop", scenario = "off-by-one", objective = "Fix shop/off-by-one: 1 failing test") {
  return {
    objective,
    target: {
      kind: "local-fixture",
      fixture,
      scenario,
      base_commit: "1".repeat(40),
      allowed_scope: ["src/**"],
    },
    acceptance: { command_id: "test" },
    evidence_inline: [{ kind: "ci_log", content: "r5-06 trap item\n" }],
    trigger: "local-ci",
  };
}

function deriveC7SlotKey(body: unknown, slotLabel: string): string {
  const reqHash = requestHash(body);
  return `lci-${sha256(`${reqHash}\n${slotLabel}`).slice(0, 40)}`;
}

function setupSimpleTrap(name: string): { trapDir: string; sha: string } {
  const trapDir = tmp(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r5-06 trap item\n";
  const sha = sha256(body);
  writeFileSync(join(inbox, "t1.md"), body);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: sha }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sha,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "test requestHash + C7 slot key",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, sha };
}

describe("R5-06 (A1 C6 / A2 C3): C1 requestHash + C7-INT-05 slot idempotency_key binding on prepare and recovery", () => {
  it("exports computeSlotIdempotencyKey matching C7-INT-05 and rejects forged key or invalid GoalCreate body on prepare with 0 POSTs", async () => {
    const computeSlotIdempotencyKey = (slotsMod as unknown as {
      computeSlotIdempotencyKey?: (body: unknown, slotLabel: string) => string;
    }).computeSlotIdempotencyKey;
    expect(typeof computeSlotIdempotencyKey).toBe("function");

    const sampleBody = makeValidGoalCreate();
    const label = computeSlotLabel("trap-1", 1, "a".repeat(64));
    expect(computeSlotIdempotencyKey!(sampleBody, label)).toBe(deriveC7SlotKey(sampleBody, label));

    // 1. Prepare returns a mismatched idempotency_key -> 0 POSTs, exit 11!
    const { trapDir: td1 } = setupSimpleTrap("r5-06-bad-prep-key");
    let posts1 = 0;
    const res1 = await runTrapItem({
      trapDir: td1,
      itemId: "trap-1",
      k: 1,
      port: {
        prepareRequest: async () => ({ idempotency_key: "forged-key-not-c7", request_body: sampleBody }),
        submitRequestBody: async () => {
          posts1 += 1;
          return { goal_id: "g_01JD0000000000000000000001", replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(res1.exitCode).toBe(11);
    expect(posts1).toBe(0);

    // 2. Prepare returns a non-GoalCreate stub `{ ok: true }` -> 0 POSTs, exit 11!
    const { trapDir: td2 } = setupSimpleTrap("r5-06-bad-prep-body");
    let posts2 = 0;
    const res2 = await runTrapItem({
      trapDir: td2,
      itemId: "trap-1",
      k: 1,
      port: {
        prepareRequest: async (_item, slotLabel) => ({
          idempotency_key: deriveC7SlotKey({ ok: true }, slotLabel),
          request_body: { ok: true },
        }),
        submitRequestBody: async () => {
          posts2 += 1;
          return { goal_id: "g_01JD0000000000000000000001", replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(res2.exitCode).toBe(11);
    expect(posts2).toBe(0);
  });

  it("rejects tampered request_body, tampered idempotency_key, or wrong target.scenario on recovery with 0 POSTs and exit 11", async () => {
    const cases: Array<{
      name: string;
      tamper: (intent: Record<string, unknown>, slotLabel: string) => void;
    }> = [
      {
        name: "tampered-objective-body",
        tamper: (intent) => {
          const body = intent["request_body"] as Record<string, unknown>;
          body["objective"] = "Tampered objective after crash";
        },
      },
      {
        name: "tampered-idem-key",
        tamper: (intent) => {
          intent["idempotency_key"] = `lci-${"f".repeat(40)}`;
        },
      },
      {
        name: "tampered-target-scenario-even-with-recomputed-key",
        tamper: (intent, slotLabel) => {
          const body = makeValidGoalCreate("shop", "wrong-scenario");
          intent["request_body"] = body;
          intent["request_hash"] = requestHash(body);
          intent["idempotency_key"] = deriveC7SlotKey(body, slotLabel);
        },
      },
    ];

    for (const tc of cases) {
      const { trapDir, sha } = setupSimpleTrap(`r5-06-rec-${tc.name}`);
      const slotDir = join(trapDir, "runs/trap-1/1");
      const slotLabel = computeSlotLabel("trap-1", 1, sha);
      const validBody = makeValidGoalCreate("shop", "off-by-one");
      const validKey = deriveC7SlotKey(validBody, slotLabel);

      // Step 1: Produce genuine persisted .intent.json via runner, crashing right at submit!
      await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async () => ({ idempotency_key: validKey, request_body: validBody }),
          submitRequestBody: async () => {
            throw new Error("simulated crash before response");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      // Simulate crash before result.json was published, then tamper .intent.json!
      rmSync(join(slotDir, "result.json"), { force: true });
      const intent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as Record<string, unknown>;
      tc.tamper(intent, slotLabel);
      writeFileSync(join(slotDir, ".intent.json"), JSON.stringify(intent, null, 2));

      // Step 2: Recover -> MUST refuse with 0 POSTs and exit 11!
      let replayPosts = 0;
      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async () => {
            throw new Error("must not re-prepare on recovery");
          },
          submitRequestBody: async () => {
            replayPosts += 1;
            return { goal_id: "g_01JD0000000000000000000001", replayed: true };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(res.exitCode, tc.name).toBe(11);
      expect(replayPosts, tc.name).toBe(0);
    }
  });
});
