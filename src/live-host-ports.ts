// Live HTTP ports for the host composition root. main.ts cannot import context adapters.
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createFailClosedHostPorts, type HostWiredPorts } from "./control/index.js";
import { readRegularFileNoFollow } from "./intake/index.js";
import type { LoadedFixtureInfo } from "./orchestration/index.js";
import { gatherFixtureFacts } from "./shared-kernel/workcopy/read.js";

const FIXTURE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const LOCK_BYTES = 1024 * 1024;
/** Domain initial-state output cap. goal-validation refuses to embed this; the live host supplies it. */
const GUARD_OUTPUT_BYTES_MAX = 4_194_304;

export function liveGoalServiceLimits(): {
  limitsDefaults: { guard_output_bytes_max: number };
} {
  return { limitsDefaults: { guard_output_bytes_max: GUARD_OUTPUT_BYTES_MAX } };
}

interface LiveStore {
  putBlob?(
    bytes: Uint8Array,
    opts?: { signal?: AbortSignal },
  ): Promise<{ sha256: string; bytes: number }>;
  getArtifact?(goalId: string, sha: string, opts?: { signal?: AbortSignal }): Promise<Uint8Array | null>;
  getGoal?(goalId: string, opts?: { signal?: AbortSignal }): Promise<Record<string, unknown> | null>;
  readSnapshot?(goalId: string): Promise<{
    events: readonly Record<string, unknown>[];
    head: { last_seq: number; last_hash: string };
  } | null>;
  recordOperatorAction?(entry: {
    role: string;
    action: string;
    target: string;
    request_id: string;
    kill_id?: string;
  }): Promise<unknown>;
  migrationStatus?(): Promise<{ current: string | number; latest: string | number; checksums_ok: boolean }>;
  appRoleCanMutateEvents?(): Promise<boolean>;
  schedulerAlive?(windowS: number): Promise<boolean>;
  ping?(): Promise<boolean>;
}

interface LockScenario {
  id?: string;
  base_commit?: string;
  trusted_trees?: string[];
}

interface LockEntry {
  name?: string;
  manifest_sha256?: string;
  scenarios?: LockScenario[];
}

export function createLiveHostHttpPorts(input: {
  store: LiveStore;
  fixturesRoot: string;
  repoRoot: string;
}): HostWiredPorts {
  const base = createFailClosedHostPorts();
  const store = input.store;
  return {
    ...base,
    artifactStore: {
      async putBlob(bytes, opts) {
        if (typeof store.putBlob !== "function") throw new Error("artifact store unavailable");
        const body = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
        return store.putBlob(body, opts?.signal !== undefined ? { signal: opts.signal } : undefined);
      },
      async getArtifact(goalId, sha256) {
        if (typeof store.getArtifact !== "function") return null;
        const bytes = await store.getArtifact(goalId, sha256);
        if (bytes === null || bytes === undefined) return null;
        return new TextDecoder().decode(bytes);
      },
    },
    fixtureLoader: {
      loadForTarget(fixtureName: string): LoadedFixtureInfo | null {
        return loadFixture(input.fixturesRoot, input.repoRoot, fixtureName);
      },
    },
    eventReader: {
      async getGoal(goalId) {
        if (typeof store.getGoal !== "function") return null;
        const goal = await store.getGoal(goalId);
        if (goal === null || goal === undefined || typeof goal["id"] !== "string") return null;
        return { id: goal["id"] };
      },
      async readSnapshot(goalId) {
        if (typeof store.readSnapshot !== "function") return null;
        const snapshot = await store.readSnapshot(goalId);
        if (snapshot === null || snapshot === undefined) return null;
        return { events: snapshot.events, head: snapshot.head };
      },
      async recordOperatorAction(record) {
        if (typeof store.recordOperatorAction !== "function") throw new Error("audit unavailable");
        await store.recordOperatorAction(record);
      },
    },
    auditSink: {
      async recordOperatorAction(entry) {
        if (typeof store.recordOperatorAction !== "function") throw new Error("audit unavailable");
        await store.recordOperatorAction(entry);
      },
    },
    readiness: {
      ...base.readiness,
      db: async () => {
        if (typeof store.ping !== "function") return false;
        try {
          return await store.ping();
        } catch {
          return false;
        }
      },
      migrations: async () => {
        if (typeof store.migrationStatus !== "function") return false;
        try {
          const status = await store.migrationStatus();
          return status.current === status.latest && status.checksums_ok === true;
        } catch {
          return false;
        }
      },
      events_append_only: async () => {
        if (typeof store.appRoleCanMutateEvents !== "function") return false;
        try {
          const canMutate = await store.appRoleCanMutateEvents();
          return canMutate === false;
        } catch {
          return false;
        }
      },
      scheduler: async () => {
        if (typeof store.schedulerAlive !== "function") return false;
        try {
          return await store.schedulerAlive(30);
        } catch {
          return false;
        }
      },
      agent_runtime: async () => true,
    },
  };
}

function loadFixture(fixturesRoot: string, repoRoot: string, fixtureName: string): LoadedFixtureInfo | null {
  if (!FIXTURE_NAME.test(fixtureName)) return null;
  const factsRepo = anchoredRepo(fixturesRoot, repoRoot);
  if (factsRepo === null) return null;
  const home = join(factsRepo, "fixtures");
  const manifestPath = join(home, fixtureName, "cimedic.json");
  const lockPath = join(home, "TRUSTED.lock");
  const lockRead = readRegularFileNoFollow(lockPath, LOCK_BYTES, home);
  if (!lockRead.ok) return null;
  let parsed: { entries?: LockEntry[] };
  try {
    parsed = JSON.parse(lockRead.bytes.toString("utf8")) as { entries?: LockEntry[] };
  } catch {
    return null;
  }
  const entry = Array.isArray(parsed.entries)
    ? parsed.entries.find((item) => item.name === fixtureName)
    : undefined;
  if (entry === undefined || typeof entry.manifest_sha256 !== "string") return null;
  const manifestRead = readRegularFileNoFollow(manifestPath, LOCK_BYTES, home);
  if (!manifestRead.ok) return null;
  const gathered = gatherFixtureFacts({ repoRoot: factsRepo, manifestPath });
  if (gathered === undefined) return null;
  return {
    manifestBytes: manifestRead.bytes.toString("utf8"),
    lockEntry: entry,
    fsFacts: {
      repoRoot: gathered.repoRoot,
      fixturesRoot: gathered.fixturesRoot,
      fixturesRootConfigured: resolve(fixturesRoot),
      manifest: gathered.manifest,
      refs: gathered.refs,
    },
  };
}

function anchoredRepo(fixturesRoot: string, repoRoot: string): string | null {
  try {
    const realFixtures = realpathSync(resolve(fixturesRoot));
    const realRepo = realpathSync(resolve(repoRoot));
    if (realFixtures === join(realRepo, "fixtures")) return realRepo;
    if (basename(realFixtures) !== "fixtures") return null;
    return dirname(realFixtures);
  } catch {
    return null;
  }
}
