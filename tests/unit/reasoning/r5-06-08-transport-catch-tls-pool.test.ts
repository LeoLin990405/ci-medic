import { generateKeyPairSync, sign } from "node:crypto";
import { Agent as HttpAgent, createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { duplexPair } from "node:stream";
import { connect as tlsConnect, getCACertificates, setDefaultCACertificates, TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOwnedHttpTransport } from "../../../src/reasoning/adapters/pi/http-transport.js";
import {
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createPiAgentRuntime } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA2";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA3";

const DEFAULT_CA_CERTS = getCACertificates("default");
const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  globalThis.fetch = ORIGINAL_FETCH;
  setDefaultCACertificates(DEFAULT_CA_CERTS);
});

// Minimal DER/X.509 v3 self-signed ECDSA P-256 certificate generator (zero external tools, works offline in any sandbox).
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
function generateSelfSignedCert(dnsNames: readonly string[]): { keyPem: string; certPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  const sigAlg = derSeq(derOid("1.2.840.10045.4.3.2")); // ecdsa-with-SHA256
  const cn = derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8(dnsNames[0] ?? "localhost"))));
  const validity = derSeq(
    derUtcTime(new Date(Date.now() - 86_400_000)),
    derUtcTime(new Date(Date.now() + 86_400_000 * 30)),
  );
  const sanEntries = [
    ...dnsNames.map((dns) => derTag(0x82, Buffer.from(dns, "ascii"))),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  ];
  const sanExt = derSeq(derOid("2.5.29.17"), derTag(0x04, derSeq(...sanEntries)));
  const bcExt = derSeq(derOid("2.5.29.19"), derTag(0x01, Buffer.from([0xff])), derTag(0x04, derSeq(derTag(0x01, Buffer.from([0xff])))));
  const extensions = derTag(0xa3, derSeq(bcExt, sanExt));

  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([0x02]))),
    derInt(Buffer.from([0x02, 0x03, 0x04, 0x05])),
    sigAlg,
    cn,
    validity,
    cn,
    spkiDer,
    extensions,
  );
  const sig = sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(sig));
  const b64 = certDer.toString("base64").replace(/.{1,64}/g, "$&\n");
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}-----END CERTIFICATE-----\n`;
  return { keyPem, certPem };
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
    async getGoal(goal_id) {
      return {
        goal_id,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix bug",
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

function asAgentSocket(duplex: Duplex): Socket {
  const sock = duplex as unknown as Socket & Record<string, unknown>;
  if (typeof sock.setKeepAlive !== "function") sock.setKeepAlive = () => sock;
  if (typeof sock.setNoDelay !== "function") sock.setNoDelay = () => sock;
  if (typeof sock.setTimeout !== "function") sock.setTimeout = () => sock;
  if (typeof sock.ref !== "function") sock.ref = () => sock;
  if (typeof sock.unref !== "function") sock.unref = () => sock;
  return sock;
}

async function waitForCount(set: Set<unknown>, expected: number, timeoutMs = 500): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (set.size === expected) return set.size;
    await new Promise((r) => setTimeout(r, 10));
  }
  return set.size;
}

describe("R5-06 (A2-C4): catch synchronous Headers/Response construction errors inside http-transport response callback", () => {
  it("converts malformed HTTP/1.1 status (999) into rejected promise with 0 uncaught exceptions, conservative pre-charge, and 0 retries", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown): void => {
      uncaught.push(err);
    };
    process.on("uncaughtException", onUncaught);

    let completionRequests = 0;
    const rawConnSpy = vi.spyOn(HttpAgent.prototype, "createConnection").mockImplementation(() => {
      const [clientSock, serverSock] = duplexPair();
      let buf = "";
      serverSock.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (!buf.includes("\r\n\r\n")) return;
        const headerEnd = buf.indexOf("\r\n\r\n");
        const reqHead = buf.slice(0, headerEnd);
        const firstLine = reqHead.split("\r\n")[0] ?? "";
        const contentLengthMatch = /content-length:\s*(\d+)/i.exec(reqHead);
        const expectedBodyLen = contentLengthMatch ? Number(contentLengthMatch[1]) : 0;
        const bodySoFar = Buffer.byteLength(buf.slice(headerEnd + 4), "utf8");
        if (bodySoFar < expectedBodyLen) return;
        buf = "";

        if (firstLine.includes("/input_tokens")) {
          const body = JSON.stringify({ input_tokens: 50 });
          serverSock.write(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          );
          serverSock.end();
        } else {
          completionRequests += 1;
          // Valid HTTP/1.1 wire syntax parsed by Node llhttp, but status 999 makes `new Response(..., { status: 999 })` throw synchronously!
          serverSock.write("HTTP/1.1 999 WeirdStatus\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
          serverSock.end();
        }
      });
      return asAgentSocket(clientSock);
    });

    try {
      const created = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "http://127.0.0.1:19991",
      });
      await created.start();
      const rt = createPiAgentRuntime({
        provider: created.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-test-123456" : undefined),
          allValues: () => ["sk-oai-test-123456"],
        },
        logger: makeLogger(),
      });

      const turnPromise = rt.runTurn({
        ...makeTurnReq({ turn_id: TURN_1 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });

      // Bound wait in case RED path throws uncaughtException and leaves promise unsettled.
      const raced = await Promise.race([
        turnPromise.then((value) => ({ timedOut: false as const, value })),
        new Promise<{ timedOut: true }>((resolve) => setTimeout(() => resolve({ timedOut: true }), 400)),
      ]);

      await rt.dispose();
      await created.dispose();

      expect(uncaught).toHaveLength(0);
      expect(raced.timedOut).toBe(false);
      if (!raced.timedOut) {
        expect(completionRequests).toBe(1);
        expect(raced.value).toEqual({
          kind: "failed",
          failure: "llm_unavailable",
          detail: "retries_exhausted",
          invalid_args_preview: null,
          usage: { input_tokens: 562, output_tokens: 2048 },
        });
      }
    } finally {
      rawConnSpy.mockRestore();
      process.off("uncaughtException", onUncaught);
    }
  });
});

describe("R5-08a / R5-08d (A2-C6/A1-Imp1/A2-Imp3): sandbox-safe real TLSSocket duplexPair pool disposal, no duplicate close listeners, and production ownedTransport enforcement", () => {
  it("does not accumulate duplicate close listeners when reusing a keep-alive socket", async () => {
    const httpServer: HttpServer = createHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
      res.end(JSON.stringify({ ok: true }));
    });
    const createdClientSockets: Socket[] = [];
    vi.spyOn(HttpAgent.prototype, "createConnection").mockImplementation(() => {
      const [clientSock, serverSock] = duplexPair();
      const agentClient = asAgentSocket(clientSock);
      createdClientSockets.push(agentClient);
      httpServer.emit("connection", asAgentSocket(serverSock));
      return agentClient;
    });

    const transport = createOwnedHttpTransport();
    const listenerCounts: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const resp = await transport.fetch("http://127.0.0.1:19992/ping", { method: "GET" });
      await resp.text();
      expect(createdClientSockets).toHaveLength(1);
      listenerCounts.push(createdClientSockets[0]!.listenerCount("close"));
    }
    await transport.dispose();
    httpServer.close();

    expect(listenerCounts[5]).toBe(listenerCounts[0]);
  });

  it("enforces ownedTransport in production even if globalThis.fetch is patched and closes idle & active real TLSSockets to 0 on dispose()", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { keyPem, certPem } = generateSelfSignedCert(["api.openai.com", "localhost"]);
    setDefaultCACertificates([...DEFAULT_CA_CERTS, certPem]);

    // Monkey-patch globalThis.fetch to prove production NEVER abandons ownedTransport for globalThis.fetch!
    let globalFetchCalls = 0;
    globalThis.fetch = async () => {
      globalFetchCalls += 1;
      throw new Error("globalThis.fetch must not be used in production profile");
    };

    const openClientTlsSockets = new Set<TLSSocket>();
    const openServerTlsSockets = new Set<TLSSocket>();
    let holdCompletion = false;
    let completionStarted!: () => void;
    const completionStartedPromise = new Promise<void>((resolve) => {
      completionStarted = resolve;
    });

    const httpServer: HttpServer = createHttpServer((req, res) => {
      if (req.url === "/v1/responses/input_tokens") {
        res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
        res.end(JSON.stringify({ input_tokens: 45 }));
        return;
      }
      if (req.url === "/v1/responses") {
        if (holdCompletion) {
          res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
          res.write(": keep-open\n\n");
          completionStarted();
          return;
        }
        const duplexArgs = JSON.stringify({ size: "small", reason: "duplex-tls-ok" });
        const duplexItem = { type: "function_call", id: "fc_tls", call_id: "call_tls", name: "classify", arguments: duplexArgs };
        const sse = [
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...duplexItem, arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc_tls", output_index: 0, arguments: duplexArgs })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: duplexItem })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_tls", status: "completed", output: [duplexItem], usage: { input_tokens: 45, output_tokens: 6, total_tokens: 51 } } })}\n\n`,
        ].join("");
        res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
        res.end(sse);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    vi.spyOn(HttpsAgent.prototype, "createConnection").mockImplementation(() => {
      const [clientRaw, serverRaw] = duplexPair();
      // Emulate TCP FIN/RST propagation across in-memory duplexPair when either peer destroys its socket.
      clientRaw.once("close", () => {
        if (!serverRaw.destroyed) serverRaw.destroy();
      });
      serverRaw.once("close", () => {
        if (!clientRaw.destroyed) clientRaw.destroy();
      });
      const serverTls = new TLSSocket(asAgentSocket(serverRaw), { isServer: true, key: keyPem, cert: certPem });
      openServerTlsSockets.add(serverTls);
      serverTls.once("close", () => openServerTlsSockets.delete(serverTls));
      httpServer.emit("connection", serverTls as unknown as Socket);

      const clientTls = tlsConnect({
        socket: asAgentSocket(clientRaw),
        ca: certPem,
        servername: "api.openai.com",
        rejectUnauthorized: true,
      });
      openClientTlsSockets.add(clientTls);
      clientTls.once("close", () => openClientTlsSockets.delete(clientTls));
      return asAgentSocket(clientTls);
    });

    // 1. Production OpenAI provider completes a turn over real keep-alive TLS -> idle TLSSocket stays pooled -> dispose() drops to 0!
    const created1 = LLMProviderFactory.create("openai", { model: "gpt-test" });
    await created1.start();
    const rt1 = createPiAgentRuntime({
      provider: created1.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-prod-tls-123456" : undefined),
        allValues: () => ["sk-oai-prod-tls-123456"],
      },
      logger: makeLogger(),
    });
    const res1 = await rt1.runTurn({
      ...makeTurnReq({ turn_id: TURN_2 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(globalFetchCalls).toBe(0);
    expect(res1).toMatchObject({ kind: "decision", usage: { input_tokens: 45, output_tokens: 6 } });
    expect(openClientTlsSockets.size).toBeGreaterThanOrEqual(1);
    expect(openServerTlsSockets.size).toBeGreaterThanOrEqual(1);

    await rt1.dispose();
    await created1.dispose();
    expect(await waitForCount(openClientTlsSockets, 0, 500)).toBe(0);
    expect(await waitForCount(openServerTlsSockets, 0, 500)).toBe(0);

    // 2. Active in-flight TLS SSE stream -> dispose() aborts stream AND drops active TLSSockets to 0!
    holdCompletion = true;
    const created2 = LLMProviderFactory.create("openai", { model: "gpt-test" });
    await created2.start();
    const rt2 = createPiAgentRuntime({
      provider: created2.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-prod-tls-123456" : undefined),
        allValues: () => ["sk-oai-prod-tls-123456"],
      },
      logger: makeLogger(),
    });
    const inFlight = rt2.runTurn({
      ...makeTurnReq({ turn_id: TURN_3 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await completionStartedPromise;
    expect(openClientTlsSockets.size).toBeGreaterThanOrEqual(1);
    expect(openServerTlsSockets.size).toBeGreaterThanOrEqual(1);

    await created2.dispose();
    await rt2.dispose();
    const res2 = await inFlight;
    expect(res2.kind).toBe("aborted");
    expect(await waitForCount(openClientTlsSockets, 0, 500)).toBe(0);
    expect(await waitForCount(openServerTlsSockets, 0, 500)).toBe(0);
    expect(globalFetchCalls).toBe(0);
    httpServer.close();
  });
});
