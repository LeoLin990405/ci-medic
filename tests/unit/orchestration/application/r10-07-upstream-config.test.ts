// R10-07: C6 factory create(cfg) forwards data_dir and implementation per kind.
import { expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";

it("C6 createExecutionExecutors receives custom dataDir from registry create(cfg)", async () => {
  const seen: Record<string, unknown>[] = [];
  const modules = {
    execution: {
      createExecutionExecutors: (cfg: Record<string, unknown>) => {
        seen.push(cfg);
        return {
          start_worker: { execute: async () => ({ kind: "complete", drafts: [] }) },
          stop_worker: { execute: async () => ({ kind: "complete", drafts: [] }) },
        };
      },
    },
    review: {
      createReviewExecutors: (cfg: Record<string, unknown>) => {
        seen.push(cfg);
        return { execute: async () => ({ kind: "complete", drafts: [] }) };
      },
    },
  };
  const { resolveUpstreamPorts } = await importAllOrFail("src/orchestration/application/upstream.ts", ["resolveUpstreamPorts"]);
  const { createBootRegistry } = await importAllOrFail("src/orchestration/application/host.ts", ["createBootRegistry"]);
  // R25-05: the test-env decision is injected by the composition root; the fake C6 implementation
  // is registered only when allowTestExecutors is true (main.ts passes NODE_ENV === "test").
  const ports = resolveUpstreamPorts(modules, { allowTestExecutors: true });
  const boot = createBootRegistry(ports.executorFactories, {
    implementation: "fake",
    config: { data_dir: "/tmp/c4-custom", testTimeScale: 0.01 },
  });
  expect(boot.ok).toBe(true);
  if (!boot.ok) return;
  boot.registry.create("start_worker", { data_dir: "/tmp/c4-custom", testTimeScale: 0.01 });
  boot.registry.create("stop_worker", { data_dir: "/tmp/c4-custom", testTimeScale: 0.01 });
  expect(seen.some((row) => row["dataDir"] === "/tmp/c4-custom" && row["implementation"] === "fake")).toBe(true);
  const real = createBootRegistry(ports.executorFactories, { implementation: "real" });
  expect(real.ok).toBe(true);
  if (!real.ok) return;
  seen.length = 0;
  real.registry.create("start_worker", { dataDir: "/data/real" });
  expect(seen.some((row) => row["dataDir"] === "/data/real" && row["implementation"] === "real")).toBe(true);
});

it("bindClaimArtifacts preserves store receiver for class stores", async () => {
  const { bindClaimArtifacts } = await importAllOrFail("src/orchestration/application/host-ports.ts", ["bindClaimArtifacts"]);
  class BlobStore {
    blobs = new Map<string, Uint8Array>();
    putArtifact(goalId: string, _kind: string, bytes: Uint8Array) {
      this.blobs.set(`${goalId}:sha`, bytes);
    }
    getArtifact(goalId: string, sha: string) {
      return this.blobs.get(`${goalId}:${sha}`) ?? null;
    }
  }
  const store = new BlobStore();
  const ctx = bindClaimArtifacts(store, "g1");
  const body = new Uint8Array([9]);
  await ctx.putArtifact("g1", "diff", body);
  expect(await ctx.getArtifact("g1", "sha")).toEqual(body);
});