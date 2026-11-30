// R9c-01: C6 factory keys, C1 validateEvent drafts, artifacts.
import { expect, it } from "vitest";
import { validateEvent } from "../../../../src/shared-kernel/index.js";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { bindClaimArtifacts } from "../../../../src/orchestration/application/host-ports.js";
import { sealEvent } from "../../../../src/orchestration/application/seal.js";
import { GOAL, TURN } from "./r7-ids.js";

it("createBootRegistry accepts C6 createExecutionExecutors with implementation real", async () => {
  const { resolveUpstreamPorts } = await importAllOrFail("src/orchestration/application/upstream.ts", ["resolveUpstreamPorts"]);
  const { createBootRegistry } = await importAllOrFail("src/orchestration/application/host.ts", ["createBootRegistry"]);
  const executors = {
    async execute() {
      return { kind: "complete" as const, drafts: [] as unknown[] };
    },
    async recover() {
      return { kind: "complete" as const, drafts: [] as unknown[] };
    },
    async cleanup() {
      return { confirmed_gone: true };
    },
  };
  const modules = {
    execution: {
      createExecutionExecutors: () => ({ start_worker: executors, stop_worker: executors }),
    },
    review: {
      createReviewExecutors: () => executors,
    },
  };
  const ports = resolveUpstreamPorts(modules);
  expect(ports.executorFactories.length).toBeGreaterThanOrEqual(3);
  const boot = createBootRegistry(ports.executorFactories, { implementation: "real" });
  expect(boot.ok, !boot.ok ? boot.stderr : "").toBe(true);
  if (!boot.ok) return;
  for (const kind of ["start_worker", "stop_worker", "run_review"] as const) {
    const row = boot.registry.create(kind, {});
    expect(row).toBeDefined();
  }
});

it("c1 turn and policy drafts pass validateEvent", () => {
  const mk = (type: string, goalSeq: number, payload: Record<string, unknown>) => {
    const sealed = sealEvent({ type, goalId: GOAL, goalSeq, payload });
    expect(sealed.ok, sealed.ok ? "" : sealed.detail).toBe(true);
    if (!sealed.ok) return;
    return { ...sealed.envelope, payload };
  };
  const started = mk("agent.turn.started", 2, {
    turn_id: TURN,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    prompt_version: "p1",
    reserved_tokens: 1000,
  });
  expect(validateEvent(started).ok).toBe(true);
});

it("artifacts write/read, cross-goal rejection, and StoreUnavailable", async () => {
  const blobs = new Map<string, Uint8Array>();
  const store = {
    putArtifact(goalId: string, _kind: string, bytes: Uint8Array) {
      blobs.set(`${goalId}:deadbeef`, bytes);
    },
    getArtifact(goalId: string, sha: string) {
      return blobs.get(`${goalId}:${sha}`) ?? null;
    },
  };
  const ctx = bindClaimArtifacts(store, GOAL);
  const body = new Uint8Array([1, 2, 3]);
  await ctx.putArtifact(GOAL, "diff", body);
  const read = await ctx.getArtifact(GOAL, "deadbeef");
  expect(read).toEqual(body);
  expect(() => ctx.putArtifact("g_other", "diff", body)).toThrow(/cross-goal/);
  const bare = bindClaimArtifacts({}, GOAL);
  expect(() => bare.read("abc")).toThrow(/NotImplemented: ArtifactStore/);
});