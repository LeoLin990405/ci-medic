import { generateKeyPairSync, sign } from "node:crypto";
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import {
  Agent as HttpsAgent,
  type Server as HttpsServer,
} from "node:https";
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
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69G8${String(n).padStart(2, "0")}`;
}

const DEFAULT_CA_CERTS = getCACertificates("default");
const openServers: Array<HttpServer | HttpsServer> = [];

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

function makeTurnReq(
  idNum: number,
  overrides: Partial<TurnRequest> = {},
): TurnRequest {
  return {
    goal_id: GOAL_A,
    turn_id: turnId(idNum),
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context: makeContext(),
    budget_remaining_tokens: 100000,
    deadline_ms: 2000,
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
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: "fc_1",
      delta: argsJson,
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

function attachPeerPropagation(a: Duplex, b: Duplex): void {
  a.once("close", () => {
    if (!b.destroyed) b.destroy();
  });
  b.once("close", () => {
    if (!a.destroyed) a.destroy();
  });
}

describe("R7-01 (A1-C1/A2-C1): normalize CRLF/CR -> LF during validateDecisionCall redaction while preserving raw pre-coercion validation", () => {
  it("redacts unlisted synthetic CRLF PEM private keys in BOTH valid TurnResult.decision and TurnEvent previews via AgentRuntimeFactory", async () => {
    const PEM_BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7R7DECISION01";
    const CRLF_PEM = [
      "-----BEGIN PRIVATE KEY-----",
      PEM_BODY,
      "-----END PRIVATE KEY-----",
    ].join("\r\n");

    const scriptedProv = LLMProviderFactory.create("scripted", {
      entry: {
        steps: [
          {
            tool_calls: [
              {
                name: "classify",
                arguments: {
                  size: "small",
                  reason: `leak check:\r\n${CRLF_PEM}\r\ndone`,
                },
              },
            ],
          },
        ],
      },
    });
    await scriptedProv.start();

    const rt = AgentRuntimeFactory.create("pi", {
      provider: scriptedProv.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await rt.start();

    const events: TurnEvent[] = [];
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(1, { deadline_ms: 60_000 }),
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        events.push(ev);
      },
    });
    await rt.dispose();
    await scriptedProv.dispose();

    expect(res.kind).toBe("decision");
    if (res.kind === "decision") {
      expect(res.decision.tool).toBe("classify");
      if (res.decision.tool === "classify") {
        expect(res.decision.args.reason).not.toContain(PEM_BODY);
        expect(res.decision.args.reason).toContain("[REDACTED:private_key]");
      }
    }

    const called = events.find((e) => e.kind === "tool_called" && e.tool === "classify");
    expect(called).toBeDefined();
    expect(called!.preview).not.toContain(PEM_BODY);
    expect(called!.preview).toContain("[REDACTED:private_key]");
  });

  it("also redacts standalone CR PEM in stop decision while still rejecting invalid raw ScopeGlob containing CR/LF before normalization", async () => {
    const PEM_BODY_CR = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7R7CRONLY0002";
    const CR_PEM = `-----BEGIN RSA PRIVATE KEY-----\r${PEM_BODY_CR}\r-----END RSA PRIVATE KEY-----`;

    const scriptedProv = LLMProviderFactory.create("scripted", {
      entry: {
        steps: [
          {
            tool_calls: [
              {
                name: "dispatch",
                arguments: {
                  objective: "patch bug",
                  // Raw ScopeGlob with CR MUST still fail strict raw validation before normalization
                  scope_globs: ["src/**\r\n"],
                },
              },
            ],
          },
          {
            tool_calls: [
              {
                name: "stop",
                arguments: {
                  reason_code: "bad_input",
                  summary: `found key:\r${CR_PEM}`,
                },
              },
            ],
          },
        ],
      },
    });
    await scriptedProv.start();

    const rt = AgentRuntimeFactory.create("pi", {
      provider: scriptedProv.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await rt.start();

    const events: TurnEvent[] = [];
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(2, {
        phase: "dispatch",
        allowed_tools: ["dispatch", "stop"],
        deadline_ms: 60_000,
      }),
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        events.push(ev);
      },
    });
    await rt.dispose();
    await scriptedProv.dispose();

    // Step 1 dispatch with CR in scope_globs MUST be rejected
    const step1Ret = events.find((e) => e.kind === "tool_returned" && e.step === 1);
    expect(step1Ret?.ok).toBe(false);
    expect(step1Ret?.preview).toContain("invalid_arguments");

    // Step 2 valid stop with CR PEM MUST be accepted & redacted
    expect(res.kind).toBe("decision");
    if (res.kind === "decision" && res.decision.tool === "stop") {
      expect(res.decision.args.summary).not.toContain(PEM_BODY_CR);
      expect(res.decision.args.summary).toContain("[REDACTED:private_key]");
    }
    const stopCalled = events.find((e) => e.kind === "tool_called" && e.tool === "stop");
    expect(stopCalled).toBeDefined();
    expect(stopCalled!.preview).not.toContain(PEM_BODY_CR);
    expect(stopCalled!.preview).toContain("[REDACTED:private_key]");
  });
});

describe("R7-02 (A1-C2/A2-C2): re-check signal.aborted and latestSendAtMs at socket ready before writing headers/body", () => {
  it("blocks sending when monotonic clock crosses latestSendAtMs during delayed new TLS handshake (0 completion bytes sent, 0/0 usage, aborted turn_timeout)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const host = "r7-tls-handshake.local";
    const { key, cert } = generateSelfSignedCert(host);
    setDefaultCACertificates([...DEFAULT_CA_CERTS, cert]);

    let countRequests = 0;
    let completionRequests = 0;
    let completionRawBytes = 0;
    let nowMs = 0;
    const clock: MonotonicClock = { now: () => nowMs };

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
        res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
        res.end(openAiDecisionSse("call_late_tls", "should_not_send"));
      });
    });
    openServers.push(server);

    let connectionIndex = 0;
    vi.spyOn(
      HttpsAgent.prototype as unknown as { createConnection: (opts: unknown) => Socket },
      "createConnection",
    ).mockImplementation(() => {
      connectionIndex += 1;
      const idx = connectionIndex;
      const [clientRaw, serverRaw] = duplexPair();
      attachPeerPropagation(clientRaw, serverRaw);

      if (idx === 1) {
        // Count connection completes TLS handshake immediately.
        const serverTls = new TLSSocket(serverRaw, { isServer: true, key, cert });
        serverTls.on("error", () => {});
        server.emit("connection", serverTls);
        const clientTls = tlsConnect({ socket: clientRaw, servername: host });
        clientTls.on("error", () => {});
        return clientTls as unknown as Socket;
      }

      // Completion connection: delay server-side TLS handshake until clock advances past
      // latestSendAtMs (1000ms) while STILL before absolute deadlineAt (2000ms)!
      const clientTls = tlsConnect({ socket: clientRaw, servername: host });
      clientTls.on("error", () => {});
      setTimeout(() => {
        nowMs = 1500; // remaining = 500ms (< 1000ms first-attempt minNeeded), still < deadlineAt 2000ms
        const serverTls = new TLSSocket(serverRaw, { isServer: true, key, cert });
        serverTls.on("error", () => {});
        serverTls.on("data", (chunk: Buffer) => {
          completionRawBytes += chunk.byteLength;
        });
        server.emit("connection", serverTls);
      }, 25);
      return clientTls as unknown as Socket;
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
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r7-tls-deadline-123456" : undefined),
        allValues: () => ["sk-oai-r7-tls-deadline-123456"],
      },
      logger: makeLogger(),
      telemetry,
      clock,
    });
    await rt.start();

    const res = await rt.runtime.runTurn({
      ...makeTurnReq(3, { deadline_ms: 2000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    await new Promise((r) => setTimeout(r, 40));
    await rt.dispose();
    await provHandle.dispose();

    expect(countRequests).toBe(1);
    expect(completionRequests).toBe(0);
    expect(completionRawBytes).toBe(0);
    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(spanAttrs["request_attempts"]).toBe(0);
    expect(spanAttrs["logical_steps"]).toBe(0);
  });

  it("blocks sending when monotonic clock crosses latestSendAtMs while queued for a reused pooled keep-alive socket (0 bytes written to peer)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const host = "r7-http-pool-queue.local";
    let nowMs = 0;
    const clock: MonotonicClock = { now: () => nowMs };

    let releaseHeldResponse: (() => void) | null = null;
    let heldStarted!: () => void;
    const heldStartedPromise = new Promise<void>((r) => {
      heldStarted = r;
    });

    let countCalls = 0;
    let completionCalls = 0;

    const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/v1/responses/input_tokens") {
          countCalls += 1;
          res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
          res.end(JSON.stringify({ input_tokens: 40 }));
          return;
        }
        completionCalls += 1;
        if (completionCalls === 1) {
          // Hold Turn 1's completion so the single pooled socket (maxSockets = 1) is occupied
          // while Turn 2 queues for that exact socket!
          res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
          res.flushHeaders();
          heldStarted();
          releaseHeldResponse = () => {
            res.end(openAiDecisionSse("call_pool_1", "turn1_ok"));
          };
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
        res.end(openAiDecisionSse("call_pool_2", "turn2_must_not_send"));
      });
    });
    openServers.push(server);

    // Restrict HttpAgent to maxSockets = 1 so Turn 2 queues on the exact pooled keep-alive socket,
    // and route connections through listen-free duplexPair.
    let createdSockets = 0;
    vi.spyOn(
      HttpAgent.prototype as unknown as { createConnection: (opts: unknown) => Socket },
      "createConnection",
    ).mockImplementation(function (this: HttpAgent) {
      this.maxSockets = 1;
      createdSockets += 1;
      const [clientSock, serverSock] = duplexPair();
      attachPeerPropagation(clientSock, serverSock);
      const netLike = clientSock as unknown as Socket & Record<string, unknown>;
      netLike.setKeepAlive = () => netLike;
      netLike.setNoDelay = () => netLike;
      netLike.setTimeout = () => netLike;
      netLike.ref = () => netLike;
      netLike.unref = () => netLike;
      const serverNetLike = serverSock as unknown as Socket & Record<string, unknown>;
      serverNetLike.setKeepAlive = () => serverNetLike;
      serverNetLike.setNoDelay = () => serverNetLike;
      serverNetLike.setTimeout = () => serverNetLike;
      serverNetLike.ref = () => serverNetLike;
      serverNetLike.unref = () => serverNetLike;
      server.emit("connection", serverSock);
      return clientSock as unknown as Socket;
    });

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
        get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r7-pool-queue-123456" : undefined),
        allValues: () => ["sk-oai-r7-pool-queue-123456"],
      },
      logger: makeLogger(),
      clock,
    });
    await rt.start();

    // Turn 1 starts at now = 0 with generous deadline (60s), opens the single keep-alive socket
    // and holds it active inside /v1/responses.
    const turn1Promise = rt.runtime.runTurn({
      ...makeTurnReq(4, { deadline_ms: 60_000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await heldStartedPromise;

    // Turn 2 starts at now = 0 with deadline_ms = 2000 (latestSendAtMs = 1000).
    // Its count request queues in HttpAgent behind Turn 1's active socket.
    const turn2Promise = rt.runtime.runTurn({
      ...makeTurnReq(5, { deadline_ms: 2000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    // Give Turn 2 a tick to enqueue its ClientRequest in HttpAgent.requests while now = 0.
    await new Promise((r) => setTimeout(r, 25));

    // Advance monotonic clock past Turn 2's latestSendAtMs (1000ms) while STILL < deadlineAt (2000ms),
    // then release Turn 1's response so the pooled socket is handed to queued Turn 2!
    nowMs = 1500;
    releaseHeldResponse?.();

    const [res1, res2] = await Promise.all([turn1Promise, turn2Promise]);
    await new Promise((r) => setTimeout(r, 40));
    await rt.dispose();
    await provHandle.dispose();

    expect(createdSockets).toBe(1);
    expect(res1.kind).toBe("decision");
    // Turn 2's queued request MUST NOT have been written to the reused pooled socket!
    expect(countCalls).toBe(1);
    expect(completionCalls).toBe(1);
    expect(res2).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });
});
