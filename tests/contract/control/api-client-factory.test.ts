// Contract test for ApiClientFactory (C1-ARCH-02, C7-CLI-01b, C7-CLI-05a).
import { describe, expect, it, vi } from "vitest";
import { ApiClientFactory, ApiHttpError, ApiUnreachableError } from "../../../src/control/index.js";

function errorCodeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return `${e.code ?? ""} ${e.message ?? ""}`;
  }
  return "(no error)";
}

describe("ApiClientFactory contract (C1-ARCH-02)", () => {
  it("registers http and fake kinds, validates config, blocks fake in production, and disposes idempotently", async () => {
    expect(ApiClientFactory.kinds()).toEqual(["http", "fake"]);

    expect(errorCodeOf(() => ApiClientFactory.create("unknown-kind", {}))).toContain("factory_unknown_kind");
    const invalid = errorCodeOf(() => ApiClientFactory.create("http", { baseUrl: "ftp://secret-token" }));
    expect(invalid).toContain("factory_invalid_config");
    expect(invalid).toContain("/baseUrl");
    expect(invalid).not.toContain("secret-token");

    // create() performs no I/O even with unreachable URL
    const httpCreated = ApiClientFactory.create("http", { baseUrl: "http://127.0.0.1:1" });
    expect(typeof httpCreated.port.submitGoal).toBe("function");
    expect(typeof httpCreated.port.getGoal).toBe("function");
    expect(typeof httpCreated.port.getGoalEvents).toBe("function");
    expect(typeof httpCreated.port.killGoal).toBe("function");
    expect(typeof httpCreated.port.killAll).toBe("function");
    expect(typeof httpCreated.port.getTrace).toBe("function");
    await httpCreated.dispose?.();
    await httpCreated.dispose?.();

    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(errorCodeOf(() => ApiClientFactory.create("fake", {}))).toContain("factory_fake_in_production");
    } finally {
      vi.unstubAllEnvs();
    }

    vi.stubEnv("NODE_ENV", "test");
    try {
      const fakeCreated = ApiClientFactory.create("fake", ApiClientFactory.exampleConfig("fake"));
      expect(typeof fakeCreated.port.getGoal).toBe("function");
      await fakeCreated.dispose?.();
      await fakeCreated.dispose?.();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("http adapter retries write operations up to 3 times on 503/network error with identical Idempotency-Key and does not retry reads", async () => {
    const keys: string[] = [];
    let writeAttempts = 0;
    const fakeFetch = async (_url: string, init?: { headers?: Record<string, string> }) => {
      const hdrs = init?.headers ?? {};
      if (hdrs["idempotency-key"]) keys.push(hdrs["idempotency-key"]);
      writeAttempts += 1;
      if (writeAttempts <= 2) {
        return {
          ok: false,
          status: 503,
          text: async () => JSON.stringify({ error: { code: "not_ready", message: "not ready", request_id: "r_1" } }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: "g_01JD00000000000000000000G1", state: "classify" }),
      };
    };

    const { port } = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:8787",
      retryDelaysMs: [1, 1, 1],
      fetchImpl: fakeFetch,
    });
    const res = await port.submitGoal({ idempotencyKey: "k-retry-0001", body: { objective: "fix" } }, "tok");
    expect(res.created).toBe(false);
    expect(writeAttempts).toBe(3);
    expect(keys).toEqual(["k-retry-0001", "k-retry-0001", "k-retry-0001"]);

    // 4 consecutive 503s -> ApiHttpError(503) after 4 total attempts (initial + 3 retries)
    let failAttempts = 0;
    const always503 = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:8787",
      retryDelaysMs: [1, 1, 1],
      fetchImpl: async () => {
        failAttempts += 1;
        return {
          ok: false,
          status: 503,
          text: async () => JSON.stringify({ error: { code: "not_ready", message: "not ready", request_id: "r_503" } }),
        };
      },
    }).port;
    await expect(always503.killGoal("g_01JD00000000000000000000G1", "k-fail-0001", "tok")).rejects.toBeInstanceOf(
      ApiHttpError,
    );
    expect(failAttempts).toBe(4);

    // Read does NOT retry on network error
    let readAttempts = 0;
    const netFail = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:8787",
      retryDelaysMs: [1, 1, 1],
      fetchImpl: async () => {
        readAttempts += 1;
        throw new Error("ECONNREFUSED");
      },
    }).port;
    await expect(netFail.getGoal("g_01JD00000000000000000000G1", "tok")).rejects.toBeInstanceOf(ApiUnreachableError);
    expect(readAttempts).toBe(1);
  });
});
