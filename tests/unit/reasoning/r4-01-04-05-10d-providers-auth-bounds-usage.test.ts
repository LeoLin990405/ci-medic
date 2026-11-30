import { generateKeyPairSync, sign } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import type { Socket } from "node:net";
import { duplexPair, type Duplex } from "node:stream";
import { connect as tlsConnect, getCACertificates, setDefaultCACertificates, TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createPiAgentRuntime, setTestSleep } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R41";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R42";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R43";
const TURN_4 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R44";
const TURN_5 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R45";
const TURN_6 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R46";
const TURN_7 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R47";
const TURN_8 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R48";

const DEFAULT_CA_CERTS = getCACertificates("default");

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setDefaultCACertificates(DEFAULT_CA_CERTS);
});

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x100) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}
function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}
function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}
function derInt(bytes: Buffer): Buffer {
  const positive = bytes.length > 0 && (bytes[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes;
  return derTag(0x02, positive);
}
function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}
function derOid(oid: string): Buffer {
  const parts = oid.split(".").map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i]!;
    const stack: number[] = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      stack.push((val & 0x7f) | 0x80);
      val >>= 7;
    }
    while (stack.length > 0) out.push(stack.pop()!);
  }
  return derTag(0x06, Buffer.from(out));
}
function derUtf8(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, "utf8"));
}
function derUtcTime(date: Date): Buffer {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const yy = pad(date.getUTCFullYear() % 100);
  const s = `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, "ascii"));
}
function generateTestTlsCert(dnsNames: readonly string[]): { keyPem: string; certPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const sigAlg = derSeq(derOid("1.2.840.10045.4.3.2"));
  const cn = derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8(dnsNames[0] ?? "localhost"))));
  const validity = derSeq(
    derUtcTime(new Date(Date.now() - 86_400_000)),
    derUtcTime(new Date(Date.now() + 86_400_000 * 30)),
  );
  const sanEntries = dnsNames.map((dns) => derTag(0x82, Buffer.from(dns, "ascii")));
  const sanExt = derSeq(derOid("2.5.29.17"), derTag(0x04, derSeq(...sanEntries)));
  const bcExt = derSeq(derOid("2.5.29.19"), derTag(0x01, Buffer.from([0xff])), derTag(0x04, derSeq(derTag(0x01, Buffer.from([0xff])))));
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([0x02]))),
    derInt(Buffer.from([0x07, 0x08, 0x09])),
    sigAlg,
    cn,
    validity,
    cn,
    spkiDer,
    derTag(0xa3, derSeq(bcExt, sanExt)),
  );
  const sig = sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(sig));
  const b64 = certDer.toString("base64").replace(/.{1,64}/g, "$&\n");
  return { keyPem, certPem: `-----BEGIN CERTIFICATE-----\n${b64}-----END CERTIFICATE-----\n` };
}
function asAgentSocket(duplex: Duplex): Socket {
  const sock = duplex as unknown as Socket & Record<string, unknown>;
  if (typeof sock.setKeepAlive !== "function") sock.setKeepAlive = () => sock;
  if (typeof sock.setNoDelay !== "function") sock.setNoDelay = () => sock;
  if (typeof sock.setTimeout !== "function") sock.setTimeout = () => sock;
  if (typeof sock.ref !== "function") sock.ref = () => sock;
  if (typeof sock.unref !== "function") sock.unref = () => sock;
  return sock;
}
function installInMemoryProductionHttps(
  dnsNames: readonly string[],
  handler: (req: IncomingMessage, bodyText: string, res: ServerResponse) => void,
): { close: () => void } {
  const { keyPem, certPem } = generateTestTlsCert(dnsNames);
  setDefaultCACertificates([...DEFAULT_CA_CERTS, certPem]);
  const httpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  vi.spyOn(HttpsAgent.prototype, "createConnection").mockImplementation((options: unknown) => {
    const host =
      (options as { host?: string; servername?: string } | undefined)?.servername ??
      (options as { host?: string } | undefined)?.host ??
      dnsNames[0] ??
      "localhost";
    const [clientRaw, serverRaw] = duplexPair();
    const serverTls = new TLSSocket(asAgentSocket(serverRaw), { isServer: true, key: keyPem, cert: certPem });
    httpServer.emit("connection", serverTls as unknown as Socket);
    const clientTls = tlsConnect({
      socket: asAgentSocket(clientRaw),
      ca: certPem,
      servername: host,
      rejectUnauthorized: true,
    });
    return asAgentSocket(clientTls);
  });
  return { close: () => httpServer.close() };
}

function makeLogger(): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return logger;
}

function makeGoalView(): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      };
    },
    async listTasks() {
      return [];
    },
    async getTaskResult() {
      return null;
    },
    async readPointer() {
      return null;
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeTurnReq(overrides: Partial<TurnRequest> = {}): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
  };
  return {
    goal_id: GOAL_A,
    turn_id: TURN_1,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 30000,
    ...overrides,
  };
}

function anthropicSuccessSse(inputTokens: number, startOutput: number, finalOutput?: number): string {
  const deltaUsage = finalOutput !== undefined ? { usage: { output_tokens: finalOutput } } : {};
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_r4", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: startOutput } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_r4", name: "classify", input: {} } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ size: "small", reason: "ok" }) } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, ...deltaUsage })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");
}

function openaiSuccessSse(inputTokens: number, outputTokens: number): string {
  const argsJson = JSON.stringify({ size: "small", reason: "ok" });
  const item = { type: "function_call", id: "fc_r4", call_id: "call_r4", name: "classify", arguments: argsJson };
  return [
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc_r4", output_index: 0, arguments: argsJson })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r4", status: "completed", output: [item], usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens } } })}\n\n`,
  ].join("");
}

describe("R4-01 (A1-#1): isolate SDK env custom auth headers on Anthropic and OpenAI in production profile", () => {
  it("strips ANTHROPIC_CUSTOM_HEADERS / ANTHROPIC_AUTH_TOKEN and OPENAI_CUSTOM_HEADERS / ORG / PROJECT so count and completion strictly use SecretProvider", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv(
      "ANTHROPIC_CUSTOM_HEADERS",
      "x-api-key: sk-ant-env-hijack-999999\nAuthorization: Bearer env-bearer-hijack\nX-Env-Leak: evil",
    );
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "env-auth-token-hijack");
    vi.stubEnv(
      "OPENAI_CUSTOM_HEADERS",
      "Authorization: Bearer sk-oai-env-hijack-999999\nOpenAI-Organization: org-hijack\nX-Env-Leak: evil",
    );
    vi.stubEnv("OPENAI_ORG_ID", "org-env-hijack");
    vi.stubEnv("OPENAI_PROJECT_ID", "proj-env-hijack");

    const antRecorded: Array<{ url: string; headers: Headers }> = [];
    const oaiRecorded: Array<{ url: string; headers: Headers }> = [];

    const tlsMock = installInMemoryProductionHttps(["api.anthropic.com", "api.openai.com"], (req, _body, res) => {
      const host = String(req.headers["host"] ?? "");
      const url = `https://${host}${req.url ?? ""}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        }
      }
      if (host.includes("api.anthropic.com")) {
        antRecorded.push({ url, headers });
        if (url.includes("/count_tokens")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ input_tokens: 40 }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(anthropicSuccessSse(40, 1, 6));
        return;
      }
      if (host.includes("api.openai.com")) {
        oaiRecorded.push({ url, headers });
        if (url.includes("/input_tokens")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ input_tokens: 40 }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(openaiSuccessSse(40, 6));
        return;
      }
      res.writeHead(404);
      res.end("unexpected host");
    });

    // 1. Anthropic production adapter
    const ant = LLMProviderFactory.create("anthropic", { model: "claude-test" });
    await ant.start();
    const rtAnt = createPiAgentRuntime({
      provider: ant.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "ANTHROPIC_API_KEY" ? "sk-ant-explicit-secret-123456" : undefined),
        allValues: () => ["sk-ant-explicit-secret-123456"],
      },
      logger: makeLogger(),
    });
    const resAnt = await rtAnt.runTurn(makeTurnReq({ turn_id: TURN_1 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rtAnt.dispose();
    await ant.dispose();

    expect(resAnt.kind).toBe("decision");
    expect(antRecorded).toHaveLength(2);
    for (const call of antRecorded) {
      expect(call.headers.get("x-api-key")).toBe("sk-ant-explicit-secret-123456");
      expect(call.headers.get("authorization")).toBeNull();
      expect(call.headers.get("x-env-leak")).toBeNull();
    }

    // 2. OpenAI production adapter
    const oai = LLMProviderFactory.create("openai", { model: "gpt-test" });
    await oai.start();
    const rtOai = createPiAgentRuntime({
      provider: oai.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-explicit-secret-123456" : undefined),
        allValues: () => ["sk-oai-explicit-secret-123456"],
      },
      logger: makeLogger(),
    });
    const resOai = await rtOai.runTurn(makeTurnReq({ turn_id: TURN_2 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rtOai.dispose();
    await oai.dispose();
    tlsMock.close();

    expect(resOai.kind).toBe("decision");
    expect(oaiRecorded).toHaveLength(2);
    for (const call of oaiRecorded) {
      expect(call.headers.get("authorization")).toBe("Bearer sk-oai-explicit-secret-123456");
      expect(call.headers.get("x-api-key")).toBeNull();
      expect(call.headers.get("openai-organization")).toBeNull();
      expect(call.headers.get("openai-project")).toBeNull();
      expect(call.headers.get("x-env-leak")).toBeNull();
    }
  });
});

describe("R4-04 (A1-#4): enforce max_output_tokens / max_tokens and temperature: 0 on all key prefixes", () => {
  it("sends explicit max_output_tokens=2048 and temperature=0 on OpenAI production endpoint even when API key lacks 'sk-' prefix", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];

    const tlsMock = installInMemoryProductionHttps(["api.openai.com"], (req, bodyText, res) => {
      const host = String(req.headers["host"] ?? "");
      const url = `https://${host}${req.url ?? ""}`;
      bodies.push({ url, body: JSON.parse(bodyText) as Record<string, unknown> });
      if (url.includes("/input_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 50 }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(openaiSuccessSse(50, 7));
    });

    const oai = LLMProviderFactory.create("openai", { model: "gpt-test", max_output_tokens: 2048 });
    await oai.start();
    const rt = createPiAgentRuntime({
      provider: oai.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: {
        // Valid-length synthetic credential WITHOUT `sk-` prefix (triggers pi-ai isChatGPTSignIn unless enforced!)
        get: (k) => (k === "OPENAI_API_KEY" ? "tok-nonsk-valid-credential-123456" : undefined),
        allValues: () => ["tok-nonsk-valid-credential-123456"],
      },
      logger: makeLogger(),
    });
    const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_3 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await oai.dispose();
    tlsMock.close();

    expect(res.kind).toBe("decision");
    const completion = bodies.find((b) => b.url.endsWith("/responses"));
    expect(completion).toBeDefined();
    expect(completion!.body["max_output_tokens"]).toBe(2048);
    expect(completion!.body["temperature"]).toBe(0);
  });
});

describe("R4-05 (A1-#5/A2-C2): Anthropic requires final cumulative message_delta.usage.output_tokens", () => {
  it("rejects Anthropic SSE missing message_delta.usage.output_tokens with conservative pre-charge (602/2048) while accepting explicit final 0", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // 1. Start has 90/0, message_delta omits usage.output_tokens -> MUST fail with conservative 602/2048!
    const missingFinalFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 90 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(anthropicSuccessSse(90, 0, undefined), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const antMissing = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: "http://127.0.0.1:19999",
      fetch: missingFinalFetch,
    });
    await antMissing.start();
    const rt1 = createPiAgentRuntime({
      provider: antMissing.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "ANTHROPIC_API_KEY" ? "sk-ant-test" : undefined), allValues: () => ["sk-ant-test"] },
      logger: makeLogger(),
    });
    const resMissing = await rt1.runTurn(makeTurnReq({ turn_id: TURN_4 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt1.dispose();
    await antMissing.dispose();

    expect(resMissing).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 602, output_tokens: 2048 },
    });

    // 2. Positive control: message_delta EXPLICITLY reports output_tokens: 0 -> accepted with 90/0!
    const explicitZeroFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 90 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(anthropicSuccessSse(90, 0, 0), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const antZero = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: "http://127.0.0.1:19999",
      fetch: explicitZeroFetch,
    });
    await antZero.start();
    const rt2 = createPiAgentRuntime({
      provider: antZero.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "ANTHROPIC_API_KEY" ? "sk-ant-test" : undefined), allValues: () => ["sk-ant-test"] },
      logger: makeLogger(),
    });
    const resZero = await rt2.runTurn(makeTurnReq({ turn_id: TURN_5 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt2.dispose();
    await antZero.dispose();

    expect(resZero).toMatchObject({
      kind: "decision",
      usage: { input_tokens: 90, output_tokens: 0 },
    });
  });
});

describe("R4-10d (A2-Imp3): narrow pre_send_connection classification to structured connect-phase errors only", () => {
  it("does NOT retry or zero-charge on loose text mentioning ECONNREFUSED, while still retrying structured connect syscall ECONNREFUSED", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // 1. Plain Error whose message text mentions ECONNREFUSED without structured connect syscall -> unknown_outcome (1 attempt, NO retry, conservative usage)
    let looseStreamCalls = 0;
    const looseFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 50 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      looseStreamCalls += 1;
      throw new Error("gateway proxy mentioned ECONNREFUSED after forwarding body");
    };

    const pLoose = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://127.0.0.1:19999",
      fetch: looseFetch,
    });
    await pLoose.start();
    const rtLoose = createPiAgentRuntime({
      provider: pLoose.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-test" : undefined), allValues: () => ["sk-oai-test"] },
      logger: makeLogger(),
    });
    setTestSleep(rtLoose, async () => {});
    const resLoose = await rtLoose.runTurn(makeTurnReq({ turn_id: TURN_6 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rtLoose.dispose();
    await pLoose.dispose();

    expect(looseStreamCalls).toBe(1);
    expect(resLoose).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 562, output_tokens: 2048 },
    });

    // 2. Structured connect-phase ECONNREFUSED -> pre_send_connection (retries and succeeds on attempt 2, charging only attempt 2 usage)
    let structuredCalls = 0;
    const structuredFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 50 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      structuredCalls += 1;
      if (structuredCalls === 1) {
        const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:19999"), {
          code: "ECONNREFUSED",
          syscall: "connect",
        });
        throw new TypeError("fetch failed", { cause });
      }
      return new Response(openaiSuccessSse(50, 5), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const pStruct = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://127.0.0.1:19999",
      fetch: structuredFetch,
    });
    await pStruct.start();
    const rtStruct = createPiAgentRuntime({
      provider: pStruct.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-test" : undefined), allValues: () => ["sk-oai-test"] },
      logger: makeLogger(),
    });
    setTestSleep(rtStruct, async () => {});
    const resStruct = await rtStruct.runTurn(makeTurnReq({ turn_id: TURN_7 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rtStruct.dispose();
    await pStruct.dispose();

    expect(structuredCalls).toBe(2);
    expect(resStruct).toMatchObject({
      kind: "decision",
      usage: { input_tokens: 50, output_tokens: 5 },
    });

    // 3. Also verify non-connect syscall (e.g. syscall: "read") with ECONNREFUSED code is NOT classified pre_send_connection
    let readErrCalls = 0;
    const readErrFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 50 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      readErrCalls += 1;
      const cause = Object.assign(new Error("read error"), {
        code: "ECONNREFUSED",
        syscall: "read",
      });
      throw new TypeError("fetch failed", { cause });
    };
    const pRead = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://127.0.0.1:19999",
      fetch: readErrFetch,
    });
    await pRead.start();
    const rtRead = createPiAgentRuntime({
      provider: pRead.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-test" : undefined), allValues: () => ["sk-oai-test"] },
      logger: makeLogger(),
    });
    setTestSleep(rtRead, async () => {});
    const resRead = await rtRead.runTurn(makeTurnReq({ turn_id: TURN_8 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rtRead.dispose();
    await pRead.dispose();

    expect(readErrCalls).toBe(1);
    expect(resRead).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 562, output_tokens: 2048 },
    });
  });
});
