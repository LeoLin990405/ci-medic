// Developer tests for C2-FACT-01. The acceptance suite is the tester's.
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const ioCalls: string[] = [];

function watchIo(label: string, actual: Record<string, unknown>, names: readonly string[]): Record<string, unknown> {
  const wrapped: Record<string, unknown> = { ...actual };
  for (const name of names) {
    const original = actual[name];
    if (typeof original !== "function") continue;
    wrapped[name] = (...args: unknown[]) => {
      ioCalls.push(label);
      return (original as (...a: unknown[]) => unknown).apply(actual, args);
    };
  }
  return wrapped;
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return watchIo("fs", actual, ["openSync", "readFileSync", "writeFileSync", "mkdirSync", "readdirSync"]);
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return watchIo("fs.promises", actual, ["open", "readFile", "writeFile", "mkdir", "readdir"]);
});
vi.mock("node:net", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return watchIo("net", actual, ["connect", "createConnection"]);
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return watchIo("child_process", actual, ["spawn", "spawnSync", "execFile", "execFileSync"]);
});

const SECRET = "synthetic-factory-secret";
const METHODS = [
  "start",
  "dispose",
  "createGoal",
  "getGoal",
  "listGoalsToAdvance",
  "listKillPending",
  "requestKill",
  "listIncompleteKills",
  "takeOverForKill",
  "resumeKill",
  "withGoalTx",
  "withEmergencyTx",
  "readEvents",
  "readSnapshot",
  "subscribe",
  "getTask",
  "acquireLease",
  "renewLease",
  "releaseLease",
  "recordHeartbeat",
  "schedulerAlive",
  "claimCommands",
  "assertCommandLive",
  "beginSpawn",
  "appendCommandEvents",
  "completeCommand",
  "failCommand",
  "getCommand",
  "findCommandByIdemKey",
  "noteDelivery",
  "countRecentEvents",
  "revokeLease",
  "recordOperatorAction",
  "migrationStatus",
  "appRoleCanMutateEvents",
  "putBlob",
  "putArtifact",
  "getArtifact",
] as const;

function caught(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (error) {
    const err = error as { code?: string; message?: string };
    return { code: err.code ?? "", message: err.message ?? "" };
  }
  return { code: "", message: "(no error)" };
}

async function factory(): Promise<{
  create: (kind: string, config: unknown, options?: unknown) => Record<string, unknown>;
}> {
  return importOrFail("src/infra/store/index.ts", "EventStoreFactory");
}

it("C2-FACT-01 sqlite is an unknown kind", async () => {
  const EventStoreFactory = await factory();
  const error = caught(() => EventStoreFactory.create("sqlite", { database_url: `postgres://u:${SECRET}@db/cimedic` }));
  expect(error.code).toBe("factory_unknown_kind");
  expect(error.message).not.toContain(SECRET);
});

it("C2-FACT-01 postgres config without database_url is invalid and leaks no value", async () => {
  const EventStoreFactory = await factory();
  const error = caught(() => EventStoreFactory.create("postgres", { note: SECRET }));
  expect(error.code).toBe("factory_invalid_config");
  expect(error.message).toContain("/database_url");
  expect(error.message).not.toContain(SECRET);
});

it("C2-FACT-01 fake outside test is rejected", async () => {
  const EventStoreFactory = await factory();
  vi.stubEnv("NODE_ENV", "production");
  try {
    const error = caught(() => EventStoreFactory.create("fake", {}));
    expect(error.code).toBe("factory_fake_in_production");
    expect(error.message).not.toContain(SECRET);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("C2-FACT-01 test options outside test are rejected with a field path only", async () => {
  const EventStoreFactory = await factory();
  vi.stubEnv("NODE_ENV", "production");
  try {
    const error = caught(() =>
      EventStoreFactory.create("postgres", { database_url: "postgres://cimedic_app@127.0.0.1/cimedic" }, {
        hooks: { beforeCommandDone: () => SECRET },
        migrationsDir: "/tmp/not-read",
      }),
    );
    expect(error.code).toBe("factory_invalid_config");
    expect(error.message).toContain("/options");
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain("beforeCommandDone");
    expect(error.message).not.toContain("/tmp/not-read");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("C2-FACT-01 create does no IO and returns the port object", async () => {
  vi.stubEnv("NODE_ENV", "test");
  ioCalls.length = 0;
  try {
    const EventStoreFactory = await factory();
    const store = EventStoreFactory.create("fake", {});
    expect(store).not.toBeInstanceOf(Promise);
    expect("port" in store).toBe(false);
    expect("store" in store).toBe(false);
    for (const name of METHODS) expect(typeof store[name], name).toBe("function");
    const postgres = EventStoreFactory.create("postgres", {
      database_url: "postgres://cimedic_app@127.0.0.1:5432/cimedic",
    }, { hooks: { beforeCommandDone() {} }, migrationsDir: "migrations" });
    expect(typeof postgres["start"]).toBe("function");
    expect(ioCalls).toEqual([]);
    await (store["dispose"] as () => Promise<void>)();
    await (store["dispose"] as () => Promise<void>)();
    await (postgres["dispose"] as () => Promise<void>)();
  } finally {
    vi.unstubAllEnvs();
  }
});
