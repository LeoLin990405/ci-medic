import { generateKeyPairSync, sign } from "node:crypto";
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { Agent as HttpsAgent } from "node:https";
import type { Socket } from "node:net";
import { duplexPair, type Duplex } from "node:stream";
import {
  connect as tlsConnect,
  getCACertificates,
  setDefaultCACertificates,
  TLSSocket,
} from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type Telemetry,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69GC${String(n).padStart(2, "0")}`;
}

const DEFAULT_CA_CERTS = getCACertificates("default");
const openServers: HttpServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setDefaultCACertificates(DEFAULT_CA_CERTS);
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
    });
  }
});

// Pure-Node ECDSA P-256 self-signed X.509 v3 cert generator (listen-free TLS).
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
  const positive = bytes.length > 0 && (bytes[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes;
  return derTag(0x02, positive);
}
function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), bytes]));
}
function derOid(nums: number[]): Buffer {
  const out: number[] = [nums[0]! * 40 + nums[1]!];
  for (let i = 2; i < nums.length; i += 1) {
    let v = nums[i]!;
    const stack: number[] = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      stack.push((v & 0x7f) | 0x80);
      v >>= 7;
    }
    for (let j = stack.length - 1; j >= 0; j -= 1) out.push(stack[j]!);
  }
  return derTag(0x06, Buffer.from(out));
}
function derUtf8(str: string): Buffer {
  return derTag(0x0c, Buffer.from(str, "utf8"));
}
function derUtcTime(d: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const s =
    pad(d.getUTCFullYear() % 100) +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds()) +
    "Z";
  return derTag(0x17, Buffer.from(s, "ascii"));
}
function toPem(label: string, der: Buffer): string {
  const b64 = der.toString("base64").replace(/.{1,64}/g, "$&\n");
  return `-----BEGIN ${label}-----\n${b64}-----END ${label}-----\n`;
}
function generateSelfSignedCert(host: string): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const sigAlg = derSeq(derOid([1, 2, 840, 10045, 4, 3, 2]));
  const cn = derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derUtf8(host))));
  const now = new Date();
  const validity = derSeq(
    derUtcTime(new Date(now.getTime() - 60_000)),
    derUtcTime(new Date(now.getTime() + 86_400_000)),
  );
  const sanExt = derSeq(
    derOid([2, 5, 29, 17]),
    derTag(0x04, derSeq(derTag(0x82, Buffer.from(host, "ascii")))),
  );
  const bcExt = derSeq(
    derOid([2, 5, 29, 19]),
    derTag(0x01, Buffer.from([0xff])),
    derTag(0x04, derSeq(derTag(0x01, Buffer.from([0xff])))),
  );
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([2]))),
    derInt(Buffer.from([1])),
    sigAlg,
    cn,
    validity,
    cn,
    spkiDer,
    derTag(0xa3, derSeq(bcExt, sanExt)),
  );
  const sig = sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(sig));
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: toPem("CERTIFICATE", certDer),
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

function attachPeerPropagation(a: Duplex, b: Duplex): void {
  a.once("close", () => {
    if (!b.destroyed) b.destroy();
  });
  b.once("close", () => {
    if (!a.destroyed) a.destroy();
  });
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
        budget: { max_tokens: 200000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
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

function makeContext(): BuiltContext {
  return {
    prompt_version: "p1",
    system: "prompt_version: p1\nYou are CI Medic.",
    user: "state: classify",
  };
}

function makeTurnReq(idNum: number, overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    goal_id: GOAL_A,
    turn_id: turnId(idNum),
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context: makeContext(),
    budget_remaining_tokens: 100000,
    deadline_ms: 10_000,
    ...overrides,
  };
}

function openAiDecisionSse(callId: string, reason: string): string {
  const argsJson = JSON.stringify({ size: "small", reason });
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", id: "fc_1", call_id: callId, name: "classify", arguments: "" },
    },
    {
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: "fc_1",
      arguments: argsJson,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "function_call", id: "fc_1", call_id: callId, name: "classify", arguments: argsJson },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [{ type: "function_call", id: "fc_1", call_id: callId, name: "classify", arguments: argsJson }],
        usage: { input_tokens: 50, output_tokens: 8, total_tokens: 58 },
      },
    },
  ];
  return events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("");
}

function openBreaker(breakers: BreakerRegistry, providerId: string, hostKey: string, nowMs: number): void {
  const key = { providerId, hostKey };
  for (let i = 0; i < 5; i += 1) {
    const slot = breakers.tryClaimSendSlot(key, nowMs);
    if (slot.ok) {
      breakers.recordFailure(key, slot, "http_5xx", nowMs);
    }
  }
}

describe("R8-02 (A1-1/A1-2/A2-C3/A2-Imp1): atomic pre-write send gate, fail-closed clock, and wire-sent accounting", () => {
  it("writes 0 bytes and returns failed(llm_unavailable, circuit_open) when breaker opens while completion socket is connecting (A1-1)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const host = "r8-breaker-open-connect.local";
    const { key, cert } = generateSelfSignedCert(host);
    setDefaultCACertificates([...DEFAULT_CA_CERTS, cert]);

    let countRequests = 0;
    let completionRequests = 0;
    let completionRawBytes = 0;
    const nowMs = 100;
    const clock: MonotonicClock = { now: () => nowMs };
    const breakers = new BreakerRegistry(clock);

    const server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/v1/responses/input_tokens") {
          countRequests += 1;
          res.writeHead(200, { "content-type": "application/json", connection: "close" });
          res.end(JSON.stringify({ input_tokens: 50 }));
          return;
        }
        completionRequests += 1;
        res.writeHead(503, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: "should_never_be_reached" }));
      });
    });
    openServers.push(server);

    let connSeq = 0;
    vi.spyOn(
      HttpsAgent.prototype as unknown as { createConnection: (opts: unknown) => Socket },
      "createConnection",
    ).mockImplementation(() => {
      connSeq += 1;
      const idx = connSeq;
      const [clientRaw, serverRaw] = duplexPair();
      attachPeerPropagation(clientRaw, serverRaw);

      if (idx === 1) {
        const serverTls = new TLSSocket(asAgentSocket(serverRaw), { isServer: true, key, cert });
        serverTls.on("error", () => {});
        server.emit("connection", serverTls);
        const clientTls = tlsConnect({ socket: asAgentSocket(clientRaw), servername: host });
        clientTls.on("error", () => {});
        return asAgentSocket(clientTls);
      }

      // Completion connection: open the shared breaker BEFORE handshake completes!
      const clientTls = tlsConnect({ socket: asAgentSocket(clientRaw), servername: host });
      clientTls.on("error", () => {});
      setTimeout(() => {
        openBreaker(breakers, "openai", host, nowMs);
        const serverTls = new TLSSocket(asAgentSocket(serverRaw), { isServer: true, key, cert });
        serverTls.on("error", () => {});
        serverTls.on("data", (chunk: Buffer) => {
          completionRawBytes += chunk.byteLength;
        });
        server.emit("connection", serverTls);
      }, 20);
      return asAgentSocket(clientTls);
    });

    const spanAttrs: Record<string, unknown> = {};
    const telemetry: Telemetry = {
      startSpan(name) {
        return {
          setAttr(k, v) {
            if (name === "reasoning.turn") spanAttrs[k] = v;
          },
          end() {},
        };
      },
    };

    const provHandle = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: `https://${host}:443/v1`,
    });
    await provHandle.start();

    const rt = AgentRuntimeFactory.create("pi", {
      provider: provHandle.provider,
      goalView: makeGoalView(),
      breakers,
      secrets: {
        get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r8-breaker-gate-123456" : undefined),
        allValues: () => ["sk-oai-r8-breaker-gate-123456"],
      },
      logger: makeLogger(),
      telemetry,
      clock,
    });
    await rt.start();

    const res = await rt.runtime.runTurn({
      ...makeTurnReq(1),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    await new Promise((r) => setTimeout(r, 30));
    await rt.dispose();
    await provHandle.dispose();

    expect(countRequests).toBe(1);
    expect(completionRequests).toBe(0);
    expect(completionRawBytes).toBe(0);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "circuit_open",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(spanAttrs["request_attempts"]).toBe(0);
    expect(spanAttrs["logical_steps"]).toBe(0);
  });

  it("fails closed with 0 bytes and adapter_internal_error when clock.now() throws or returns NaN at socket ready, and returns turn_timeout when clock crosses latestSendAtMs (A1-2/A2-Imp1)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const host = "r8-clock-failclosed.local";
    const { key, cert } = generateSelfSignedCert(host);
    setDefaultCACertificates([...DEFAULT_CA_CERTS, cert]);

    for (const [modeIdx, mode] of (["throw", "nan", "expired"] as const).entries()) {
      let countRequests = 0;
      let completionRequests = 0;
      let completionRawBytes = 0;
      let clockPhase: "normal" | "fault" = "normal";
      const clock: MonotonicClock = {
        now() {
          if (clockPhase === "normal") return 0;
          if (mode === "throw") throw new Error("clock hardware fault");
          if (mode === "nan") return Number.NaN;
          return 1500; // 500ms left on 2000ms turn (< 1000ms first-attempt minNeeded)
        },
      };

      const server = createHttpServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (req.url === "/v1/responses/input_tokens") {
            countRequests += 1;
            res.writeHead(200, { "content-type": "application/json", connection: "close" });
            res.end(JSON.stringify({ input_tokens: 50 }));
            return;
          }
          completionRequests += 1;
          res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
          res.end(openAiDecisionSse("call_clock", "should_not_send"));
        });
      });
      openServers.push(server);

      let connSeq = 0;
      const spy = vi
        .spyOn(
          HttpsAgent.prototype as unknown as { createConnection: (opts: unknown) => Socket },
          "createConnection",
        )
        .mockImplementation(() => {
          connSeq += 1;
          const idx = connSeq;
          const [clientRaw, serverRaw] = duplexPair();
          attachPeerPropagation(clientRaw, serverRaw);

          if (idx === 1) {
            const serverTls = new TLSSocket(asAgentSocket(serverRaw), { isServer: true, key, cert });
            serverTls.on("error", () => {});
            server.emit("connection", serverTls);
            const clientTls = tlsConnect({ socket: asAgentSocket(clientRaw), servername: host });
            clientTls.on("error", () => {});
            return asAgentSocket(clientTls);
          }

          const clientTls = tlsConnect({ socket: asAgentSocket(clientRaw), servername: host });
          clientTls.on("error", () => {});
          setTimeout(() => {
            // Trigger clock fault right before socket completes handshake (still < 2000ms timer!).
            clockPhase = "fault";
            const serverTls = new TLSSocket(asAgentSocket(serverRaw), { isServer: true, key, cert });
            serverTls.on("error", () => {});
            serverTls.on("data", (chunk: Buffer) => {
              completionRawBytes += chunk.byteLength;
            });
            server.emit("connection", serverTls);
          }, 20);
          return asAgentSocket(clientTls);
        });

      const spanAttrs: Record<string, unknown> = {};
      const provHandle = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: `https://${host}:443/v1`,
      });
      await provHandle.start();

      const rt = AgentRuntimeFactory.create("pi", {
        provider: provHandle.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry({ now: () => 0 }),
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r8-clock-gate-123456" : undefined),
          allValues: () => ["sk-oai-r8-clock-gate-123456"],
        },
        logger: makeLogger(),
        telemetry: {
          startSpan(name) {
            return {
              setAttr(k, v) {
                if (name === "reasoning.turn") spanAttrs[k] = v;
              },
              end() {},
            };
          },
        },
        clock,
      });
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq(10 + modeIdx, { deadline_ms: 2000 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });

      await new Promise((r) => setTimeout(r, 30));
      await rt.dispose();
      await provHandle.dispose();
      spy.mockRestore();

      expect(countRequests).toBe(1);
      expect(completionRequests).toBe(0);
      expect(completionRawBytes).toBe(0);
      expect(spanAttrs["request_attempts"]).toBe(0);
      expect(spanAttrs["logical_steps"]).toBe(0);

      if (mode === "expired") {
        expect(res).toEqual({
          kind: "aborted",
          abort_reason: "turn_timeout",
          usage: { input_tokens: 0, output_tokens: 0 },
        });
      } else {
        expect(res).toEqual({
          kind: "failed",
          failure: "llm_unavailable",
          detail: "adapter_internal_error",
          invalid_args_preview: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        });
      }
    }
  });

  it("charges 0 usage and 0 sent attempts when aborted during TLS handshake or pooled socket queue, but retains conservative pre-charge when aborted after wire write (A2-C3)", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // --- Subcase A: Abort during TLS handshake (req.end() NEVER called) -> 0 usage, 0 attempts, 0 logical_steps ---
    {
      const host = "r8-abort-handshake.local";
      const { key, cert } = generateSelfSignedCert(host);
      setDefaultCACertificates([...DEFAULT_CA_CERTS, cert]);

      let completionRequests = 0;
      let completionRawBytes = 0;
      let handshakeWaiting!: () => void;
      const handshakeWaitingPromise = new Promise<void>((r) => {
        handshakeWaiting = r;
      });

      const server = createHttpServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (req.url === "/v1/responses/input_tokens") {
            res.writeHead(200, { "content-type": "application/json", connection: "close" });
            res.end(JSON.stringify({ input_tokens: 50 }));
            return;
          }
          completionRequests += 1;
          res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
          res.end(openAiDecisionSse("call_hs", "never"));
        });
      });
      openServers.push(server);

      let connSeq = 0;
      const spy = vi
        .spyOn(
          HttpsAgent.prototype as unknown as { createConnection: (opts: unknown) => Socket },
          "createConnection",
        )
        .mockImplementation(() => {
          connSeq += 1;
          const idx = connSeq;
          const [clientRaw, serverRaw] = duplexPair();
          attachPeerPropagation(clientRaw, serverRaw);

          if (idx === 1) {
            const serverTls = new TLSSocket(asAgentSocket(serverRaw), { isServer: true, key, cert });
            serverTls.on("error", () => {});
            server.emit("connection", serverTls);
            const clientTls = tlsConnect({ socket: asAgentSocket(clientRaw), servername: host });
            clientTls.on("error", () => {});
            return asAgentSocket(clientTls);
          }

          // Hold TLS handshake indefinitely until caller aborts!
          const clientTls = tlsConnect({ socket: asAgentSocket(clientRaw), servername: host });
          clientTls.on("error", () => {});
          serverRaw.on("data", (chunk: Buffer) => {
            // Only TLS ClientHello bytes occur; server never connects so HTTP request cannot be written.
            void chunk;
          });
          handshakeWaiting();
          return asAgentSocket(clientTls);
        });

      const spanAttrs: Record<string, unknown> = {};
      const provHandle = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: `https://${host}:443/v1`,
      });
      await provHandle.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: provHandle.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r8-abort-hs-123456" : undefined),
          allValues: () => ["sk-oai-r8-abort-hs-123456"],
        },
        logger: makeLogger(),
        telemetry: {
          startSpan(name) {
            return {
              setAttr(k, v) {
                if (name === "reasoning.turn") spanAttrs[k] = v;
              },
              end() {},
            };
          },
        },
      });
      await rt.start();

      const ac = new AbortController();
      const turnPromise = rt.runtime.runTurn({
        ...makeTurnReq(21),
        signal: ac.signal,
        onEvent: async () => {},
      });
      await handshakeWaitingPromise;
      ac.abort("kill");

      const res = await turnPromise;
      await rt.dispose();
      await provHandle.dispose();
      spy.mockRestore();

      expect(completionRequests).toBe(0);
      expect(completionRawBytes).toBe(0);
      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "kill",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(spanAttrs["request_attempts"]).toBe(0);
      expect(spanAttrs["logical_steps"]).toBe(0);
    }

    // --- Subcases B & C: Pooled HTTP socket queue abort on COMPLETION (0 usage/0 sent) vs wire-sent abort (conservative pre-charge 562/2048 & 1 sent) ---
    {
      const host = "r8-abort-pool-vs-sent.local";
      let countCalls = 0;
      let completionCalls = 0;
      let capturedHttpAgent: HttpAgent | null = null;
      let completion1Held!: () => void;
      const completion1HeldPromise = new Promise<void>((r) => {
        completion1Held = r;
      });
      let turn2CountDone!: () => void;
      const turn2CountDonePromise = new Promise<void>((r) => {
        turn2CountDone = r;
      });
      let releaseCompletion1: (() => void) | null = null;

      const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (req.url === "/v1/responses/input_tokens") {
            countCalls += 1;
            if (countCalls === 2) {
              // Shrink pool maxSockets to 1 and close this count socket so Turn 23's COMPLETION
              // request MUST queue in HttpAgent behind Turn 22's active keep-alive socket!
              if (capturedHttpAgent) capturedHttpAgent.maxSockets = 1;
              res.writeHead(200, { "content-type": "application/json", connection: "close" });
              res.end(JSON.stringify({ input_tokens: 50 }));
              turn2CountDone();
              return;
            }
            res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
            res.end(JSON.stringify({ input_tokens: 50 }));
            return;
          }
          completionCalls += 1;
          if (completionCalls === 1) {
            res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
            res.flushHeaders();
            completion1Held();
            releaseCompletion1 = () => {
              if (!res.destroyed) res.end(openAiDecisionSse("call_sent_1", "done"));
            };
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
          res.end(openAiDecisionSse("call_queued_2", "never"));
        });
      });
      openServers.push(server);

      const spy = vi
        .spyOn(
          HttpAgent.prototype as unknown as { createConnection: (opts: unknown) => Socket },
          "createConnection",
        )
        .mockImplementation(function (this: HttpAgent) {
          capturedHttpAgent = this;
          if (countCalls < 2) this.maxSockets = 2;
          const [clientSock, serverSock] = duplexPair();
          attachPeerPropagation(clientSock, serverSock);
          server.emit("connection", asAgentSocket(serverSock));
          return asAgentSocket(clientSock);
        });

      const spanByTurn = new Map<string, Record<string, unknown>>();
      const provHandle = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: `http://${host}:80/v1`,
      });
      await provHandle.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: provHandle.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r8-abort-pool-123456" : undefined),
          allValues: () => ["sk-oai-r8-abort-pool-123456"],
        },
        logger: makeLogger(),
        telemetry: {
          startSpan(name, attrs) {
            const tid = String(attrs?.["turn_id"] ?? "");
            const rec = spanByTurn.get(tid) ?? {};
            if (name === "reasoning.turn") spanByTurn.set(tid, rec);
            return {
              setAttr(k, v) {
                if (name === "reasoning.turn") rec[k] = v;
              },
              end() {},
            };
          },
        },
      });
      await rt.start();

      // Turn 22 (wire-sent): sends count + /v1/responses and holds socket #1 active!
      const ac1 = new AbortController();
      const t1Req = makeTurnReq(22);
      const t1Promise = rt.runtime.runTurn({
        ...t1Req,
        signal: ac1.signal,
        onEvent: async () => {},
      });
      await completion1HeldPromise;

      // Turn 23: count completes on socket #2, then shrinks maxSockets = 1 so Turn 23's COMPLETION
      // request queues inside HttpAgent.requests waiting for Turn 22's socket!
      const ac2 = new AbortController();
      const t2Req = makeTurnReq(23);
      const t2Promise = rt.runtime.runTurn({
        ...t2Req,
        signal: ac2.signal,
        onEvent: async () => {},
      });
      await turn2CountDonePromise;
      await new Promise((r) => setTimeout(r, 25));

      // Abort Turn 23 while its COMPLETION request is STILL queued in HttpAgent (0 completion bytes sent)
      ac2.abort("kill");
      const resQueued = await t2Promise;

      // Abort Turn 22 while ALREADY wire-sent (in-flight SSE stream)
      ac1.abort("kill");
      releaseCompletion1?.();
      const resWireSent = await t1Promise;

      await new Promise((r) => setTimeout(r, 30));
      await rt.dispose();
      await provHandle.dispose();
      spy.mockRestore();

      expect(countCalls).toBe(2);
      expect(completionCalls).toBe(1);

      // Subcase B (queued pooled socket abort): 0 usage, 0 request_attempts, 0 logical_steps!
      expect(resQueued).toEqual({
        kind: "aborted",
        abort_reason: "kill",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(spanByTurn.get(t2Req.turn_id)?.["request_attempts"]).toBe(0);
      expect(spanByTurn.get(t2Req.turn_id)?.["logical_steps"]).toBe(0);

      // Subcase C (wire-sent abort): retains conservative pre-charge (50 + 512 = 562 input, 2048 output) and 1 sent attempt!
      expect(resWireSent).toEqual({
        kind: "aborted",
        abort_reason: "kill",
        usage: { input_tokens: 562, output_tokens: 2048 },
      });
      expect(spanByTurn.get(t1Req.turn_id)?.["request_attempts"]).toBe(1);
      expect(spanByTurn.get(t1Req.turn_id)?.["logical_steps"]).toBe(1);
    }
  });
});
