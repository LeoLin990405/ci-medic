// Sandbox loopback denial is EPERM or EACCES, sometimes nested on cause.
// Those stay inside the connect budget and dispose cancels them. An auth
// refusal is still immediate.
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

const pgState = vi.hoisted(() => {
  const state: { code: string | undefined; causeCode: string | undefined; connects: number } = {
    code: undefined,
    causeCode: undefined,
    connects: 0,
  };
  class Client {
    on(): void {
      return undefined;
    }

    async connect(): Promise<void> {
      state.connects += 1;
      const error = Object.assign(new Error(state.code ?? "connect"), { code: state.code });
      if (state.causeCode !== undefined) {
        throw Object.assign(new Error("wrapped"), { cause: Object.assign(new Error(state.causeCode), { code: state.causeCode }) });
      }
      throw error;
    }

    async query(): Promise<{ rows: Record<string, unknown>[] }> {
      return { rows: [] };
    }

    async end(): Promise<void> {
      return undefined;
    }
  }
  return { state, Client };
});

vi.mock("pg", () => ({
  default: { Client: pgState.Client },
}));

function reset(code: string | undefined, causeCode?: string): void {
  pgState.state.code = code;
  pgState.state.causeCode = causeCode;
  pgState.state.connects = 0;
}

function session(name: string): { kind: "postgres"; config: Record<string, unknown> } {
  return {
    kind: "postgres",
    config: {
      tenant_id: "default",
      data_dir: tmp(name),
      host_id: "r4-host",
      database_url: "postgres://app@127.0.0.1:1/cimedic",
    },
  };
}

async function open(): Promise<{
  startPostgres: (store: object, session: { kind: "postgres"; config: Record<string, unknown> }) => Promise<void>;
  disposePostgres: (store: object) => Promise<void>;
}> {
  const startPostgres = await importOrFail<
    (store: object, session: { kind: "postgres"; config: Record<string, unknown> }) => Promise<void>
  >("src/infra/store/postgres.ts", "startPostgres");
  const disposePostgres = await importOrFail<(store: object) => Promise<void>>(
    "src/infra/store/postgres.ts",
    "disposePostgres",
  );
  return { startPostgres, disposePostgres };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function refused(
  name: string,
  code: string | undefined,
  causeCode?: string,
): Promise<{ during: unknown; settled: unknown; connects: number }> {
  reset(code, causeCode);
  const { startPostgres, disposePostgres } = await open();
  const store = {};
  let settled: unknown = "pending";
  const pending = startPostgres(store, session(name)).then(() => {
    settled = "ok";
  }, (error: unknown) => {
    settled = error;
  });
  await delay(300);
  const during = settled;
  const connects = pgState.state.connects;
  await disposePostgres(store);
  await pending;
  return { during, settled, connects };
}

it("R5-08 EPERM and EACCES stay inside the connect budget until dispose", async () => {
  for (const code of ["EPERM", "EACCES"]) {
    const result = await refused(`r5-${code}`, code);
    expect(result.during, code).toBe("pending");
    expect(result.connects, code).toBeGreaterThan(1);
    expect(result.settled, code).toMatchObject({ name: "Aborted" });
  }
});

it("R5-08 a wrapped EPERM stays inside the connect budget until dispose", async () => {
  const result = await refused("r5-wrapped", undefined, "EPERM");
  expect(result.during).toBe("pending");
  expect(result.connects).toBeGreaterThan(1);
  expect(result.settled).toMatchObject({ name: "Aborted" });
});

it("R5-08 an auth refusal is not retried", async () => {
  const result = await refused("r5-auth", "28P01");
  expect(result.during).toMatchObject({ name: "StoreUnavailable" });
  expect(result.connects).toBe(1);
  expect(result.settled).toMatchObject({ name: "StoreUnavailable" });
});
