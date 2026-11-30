import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { openaiChatReply } from "../../helpers/c5/recording-server.js";
import {
  LLMProviderFactory,
  createDeepSeekProvider,
  type LLMRequestPayload,
} from "../../../src/reasoning/index.js";

const SECRET = "ds-unit-secret-provider-key-0001";
const ENV_DECOY = "ds-unit-env-decoy-key-should-not-leak";

const countPayload: Omit<LLMRequestPayload, "max_tokens"> = {
  model: "deepseek-flash",
  system: "You are a test harness.",
  messages: [{ role: "user", content: "ping" }],
  tools: [],
  tool_choice: "auto",
};

function secrets() {
  return {
    get(name: string): string | undefined {
      return name === "DEEPSEEK_API_KEY" ? SECRET : undefined;
    },
    allValues(): string[] {
      return [SECRET];
    },
  };
}

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void>; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method ?? "GET"} ${req.url ?? ""}`);
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      (req as IncomingMessage & { bodyText?: string }).bodyText = Buffer.concat(chunks).toString("utf8");
      handler(req, res);
    });
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        reject(new Error("no port"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        hits,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it("counts locally, then streams with the SecretProvider bearer and no redirects", async () => {
  vi.stubEnv("DEEPSEEK_API_KEY", ENV_DECOY);
  vi.stubEnv("OPENAI_API_KEY", ENV_DECOY);
  const seenAuth: string[] = [];
  const server = await listen((req, res) => {
    const auth = req.headers.authorization ?? "";
    seenAuth.push(auth);
    if (req.url?.includes("/redirect")) {
      res.writeHead(302, { location: "/gone" });
      res.end();
      return;
    }
    const planned = openaiChatReply({ text: "pong", usage: { input: 12, output: 4 } }, true);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(planned.text ?? "");
  });
  const built = createDeepSeekProvider({
    model: "deepseek-flash",
    base_url: server.url,
    secrets: secrets(),
  });
  try {
    const ac = new AbortController();
    const counted = await built.provider.countInputTokens(countPayload, {
      signal: ac.signal,
      timeoutMs: 5000,
      secrets: secrets(),
    });
    expect(server.hits).toEqual([]);
    expect(counted.ok).toBe(true);
    if (!counted.ok) return;
    expect(counted.input_tokens).toBeGreaterThan(0);
    expect(counted.counted_payload_hash).toMatch(/^[0-9a-f]{64}$/);

    const again = await built.provider.countInputTokens(countPayload, {
      signal: ac.signal,
      timeoutMs: 5000,
      secrets: secrets(),
    });
    expect(again).toEqual(counted);

    const streamed = await built.provider.stream(
      { ...countPayload, max_tokens: 32 },
      {
        signal: ac.signal,
        timeoutMs: 5000,
        secrets: secrets(),
        expectedCountPayloadHash: counted.counted_payload_hash,
      },
    );
    expect(streamed.ok, JSON.stringify(streamed)).toBe(true);
    if (!streamed.ok) return;
    expect(streamed.text).toBe("pong");
    expect(streamed.usage).toEqual({ input_tokens: 12, output_tokens: 4 });
    expect(seenAuth).toEqual([`Bearer ${SECRET}`]);
    expect(seenAuth.join(" ")).not.toContain(ENV_DECOY);
    expect(server.hits).toEqual(["POST /chat/completions"]);

    const redirected = createDeepSeekProvider({
      model: "deepseek-chat",
      base_url: `${server.url}/redirect`,
      secrets: secrets(),
    });
    const blocked = await redirected.provider.stream(
      { ...countPayload, model: "deepseek-chat", max_tokens: 16 },
      { signal: ac.signal, timeoutMs: 5000, secrets: secrets() },
    );
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.error_kind).toBe("http_other_4xx");
    expect(blocked.http_status).toBe(302);
    expect(server.hits.filter((hit) => hit.includes("/gone"))).toEqual([]);
    await redirected.dispose();
  } finally {
    await built.dispose();
    await server.close();
  }
});

it("honors abort, clock, deadline, and circuit gates without opening a socket", async () => {
  vi.stubEnv("DEEPSEEK_API_KEY", ENV_DECOY);
  const server = await listen((_req, res) => {
    res.writeHead(500);
    res.end();
  });
  const built = LLMProviderFactory.create("deepseek", {
    model: "deepseek-reasoner",
    base_url: server.url,
  });
  try {
    const aborted = new AbortController();
    aborted.abort();
    const early = await built.provider.countInputTokens(countPayload, {
      signal: aborted.signal,
      timeoutMs: 5000,
      secrets: secrets(),
    });
    expect(early).toEqual({ ok: false, error_kind: "aborted" });

    const clock = await built.provider.countInputTokens(countPayload, {
      signal: new AbortController().signal,
      timeoutMs: 5000,
      secrets: secrets(),
      clock: { now: () => { throw new Error("clock down"); } },
    });
    expect(clock).toEqual({ ok: false, error_kind: "clock_error" });

    const deadline = await built.provider.countInputTokens(countPayload, {
      signal: new AbortController().signal,
      timeoutMs: 5000,
      secrets: secrets(),
      clock: { now: () => 50 },
      deadlineAtMs: 50,
    });
    expect(deadline).toEqual({ ok: false, error_kind: "pre_send_deadline" });

    const gated = await built.provider.countInputTokens(countPayload, {
      signal: new AbortController().signal,
      timeoutMs: 5000,
      secrets: secrets(),
      useDeferredSendGate: () => ({
        preCheck: () => ({ ok: false, reason: "circuit_open" }),
        authorizeWrite: () => ({ ok: true }),
      }),
    });
    expect(gated).toEqual({ ok: false, error_kind: "circuit_open" });
    expect(server.hits).toEqual([]);
    expect(built.provider.secretName).toBe("DEEPSEEK_API_KEY");
    expect(built.provider.model).toBe("deepseek-reasoner");
  } finally {
    await built.dispose();
    await server.close();
  }
});
