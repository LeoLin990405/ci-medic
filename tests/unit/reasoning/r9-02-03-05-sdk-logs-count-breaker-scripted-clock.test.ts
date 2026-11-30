import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  type Server as HttpServer,
} from "node:http";
import { Agent as HttpsAgent } from "node:https";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  return `turn_01ARZ3NDEKTSV4RRFFQ69GF${String(n).padStart(2, "0")}`;
}

const DEFAULT_CA_CERTS = getCACertificates("default");
const openServers: HttpServer[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cimedic-r9-b2-"));
  tempDirs.push(dir);
  return dir;
}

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
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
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

function asAgentSocket(stream: Duplex): Socket {
  const s = stream as unknown as Socket & Record<string, unknown>;
  if (typeof s.setKeepAlive !== "function") s.setKeepAlive = () => s;
  if (typeof s.setNoDelay !== "function") s.setNoDelay = () => s;
  if (typeof s.setTimeout !== "function") s.setTimeout = () => s;
  if (typeof s.ref !== "function") s.ref = () => s;
  if (typeof s.unref !== "function") s.unref = () => s;
  return s;
}

function attachPeerPropagation(a: Duplex, b: Duplex): void {
  a.on("close", () => {
    if (!b.destroyed) b.destroy();
  });
  b.on("close", () => {
    if (!a.destroyed) a.destroy();
  });
}

function makeCapturingLogger(): { logger: Logger; entries: unknown[] } {
  const entries: unknown[] = [];
  const logger: Logger = {
    debug(obj, msg) {
      entries.push({ level: "debug", obj, msg });
    },
    info(obj, msg) {
      entries.push({ level: "info", obj, msg });
    },
    warn(obj, msg) {
      entries.push({ level: "warn", obj, msg });
    },
    error(obj, msg) {
      entries.push({ level: "error", obj, msg });
    },
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return { logger, entries };
}

function makeTelemetry(): Telemetry {
  return {
    startSpan() {
      return { setAttr() {}, recordError() {}, end() {} };
    },
    counter() {
      return { inc() {} };
    },
    histogram() {
      return { observe() {} };
    },
    flush: async () => {},
  };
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
        usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
      },
    },
  ];
  return events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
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

describe("R9-02 (A1 #2): silence OpenAI and Anthropic SDK native console logging", () => {
  it("emits zero synthetic credential bytes to console, stdout, stderr, or host logger when OPENAI_LOG=debug and ANTHROPIC_LOG=debug receive 401 plaintext echoing credentials", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("OPENAI_LOG", "debug");
    vi.stubEnv("ANTHROPIC_LOG", "debug");

    const oaiSecret = "sk-r9-oai-sdk-console-secret-111122223333";
    const antSecret = "sk-ant-r9-sdk-console-secret-444455556666";

    const consoleOutput: string[] = [];
    const recordConsole = (...args: unknown[]) => {
      consoleOutput.push(
        args
          .map((a) => {
            if (typeof a === "string") return a;
            try {
              return JSON.stringify(a);
            } catch {
              return String(a);
            }
          })
          .join(" "),
      );
    };
    vi.spyOn(console, "debug").mockImplementation(recordConsole);
    vi.spyOn(console, "info").mockImplementation(recordConsole);
    vi.spyOn(console, "log").mockImplementation(recordConsole);
    vi.spyOn(console, "warn").mockImplementation(recordConsole);
    vi.spyOn(console, "error").mockImplementation(recordConsole);

    const streamOutput: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      streamOutput.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      streamOutput.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write);

    const { logger, entries } = makeCapturingLogger();

    // 1. OpenAI provider: count succeeds, completion returns 401 plaintext echoing oaiSecret
    const oaiFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 20 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(`Unauthorized: invalid key ${oaiSecret}`, {
        status: 401,
        headers: { "content-type": "text/plain" },
      });
    });

    const oaiProv = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://127.0.0.1:49921/v1",
      fetch: oaiFetch as unknown as typeof fetch,
    });
    await oaiProv.start();
    const oaiRt = AgentRuntimeFactory.create("pi", {
      provider: oaiProv.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "OPENAI_API_KEY" ? oaiSecret : undefined),
        allValues: () => [oaiSecret],
      },
      logger,
      telemetry: makeTelemetry(),
    });
    await oaiRt.start();

    const oaiRes = await oaiRt.runtime.runTurn({
      ...makeTurnReq(1),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await oaiRt.dispose();
    await oaiProv.dispose();

    expect(oaiRes.kind).toBe("failed");
    if (oaiRes.kind === "failed") {
      expect(oaiRes.failure).toBe("llm_unavailable");
      expect(oaiRes.detail).toBe("auth_failed");
    }

    // 2. Anthropic provider: count succeeds, completion returns 401 plaintext echoing antSecret
    const antFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 20 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(`Unauthorized: invalid key ${antSecret}`, {
        status: 401,
        headers: { "content-type": "text/plain" },
      });
    });

    const antProv = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: "http://127.0.0.1:49922",
      fetch: antFetch as unknown as typeof fetch,
    });
    await antProv.start();
    const antRt = AgentRuntimeFactory.create("pi", {
      provider: antProv.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "ANTHROPIC_API_KEY" ? antSecret : undefined),
        allValues: () => [antSecret],
      },
      logger,
      telemetry: makeTelemetry(),
    });
    await antRt.start();

    const antRes = await antRt.runtime.runTurn({
      ...makeTurnReq(2),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await antRt.dispose();
    await antProv.dispose();

    expect(antRes.kind).toBe("failed");
    if (antRes.kind === "failed") {
      expect(antRes.failure).toBe("llm_unavailable");
      expect(antRes.detail).toBe("auth_failed");
    }

    const allConsole = consoleOutput.join("\n");
    const allStreams = streamOutput.join("\n");
    const allLogs = JSON.stringify(entries);

    expect(allConsole).not.toContain(oaiSecret);
    expect(allConsole).not.toContain("oai-sdk-console-secret");
    expect(allConsole).not.toContain(antSecret);
    expect(allConsole).not.toContain("sdk-console-secret");
    expect(allStreams).not.toContain(oaiSecret);
    expect(allStreams).not.toContain(antSecret);
    expect(allLogs).not.toContain(oaiSecret);
    expect(allLogs).not.toContain(antSecret);
    // Env vars must be restored cleanly after calls.
    expect(process.env["OPENAI_LOG"]).toBe("debug");
    expect(process.env["ANTHROPIC_LOG"]).toBe("debug");
  });
});

describe("R9-03 (A1 #3 / A2 #2): pre-write circuit-breaker gate on countInputTokens", () => {
  it("writes 0 HTTP bytes and returns failed(llm_unavailable, circuit_open) when breaker opens during countInputTokens TLS connect handshake (OpenAI & Anthropic)", async () => {
    vi.stubEnv("NODE_ENV", "test");

    for (const providerKind of ["openai", "anthropic"] as const) {
      const host = `r9-count-breaker-${providerKind}.local`;
      const { key, cert } = generateSelfSignedCert(host);
      setDefaultCACertificates([...DEFAULT_CA_CERTS, cert]);

      let countRequests = 0;
      let completionRequests = 0;
      let countRawBytes = 0;
      const nowMs = 100;
      const clock: MonotonicClock = { now: () => nowMs };
      const breakers = new BreakerRegistry(clock);

      const server = createHttpServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (req.url?.includes("input_tokens") || req.url?.includes("count_tokens")) {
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

      vi.spyOn(
        HttpsAgent.prototype as unknown as { createConnection: (opts: unknown) => Socket },
        "createConnection",
      ).mockImplementation(() => {
        const [clientRaw, serverRaw] = duplexPair();
        attachPeerPropagation(clientRaw, serverRaw);

        // Count connection: open shared breaker BEFORE TLS handshake completes!
        const clientTls = tlsConnect({ socket: asAgentSocket(clientRaw), servername: host });
        clientTls.on("error", () => {});
        setTimeout(() => {
          openBreaker(breakers, providerKind, host, nowMs);
          const serverTls = new TLSSocket(asAgentSocket(serverRaw), { isServer: true, key, cert });
          serverTls.on("error", () => {});
          serverTls.on("data", (chunk: Buffer) => {
            countRawBytes += chunk.byteLength;
          });
          server.emit("connection", serverTls);
        }, 20);
        return asAgentSocket(clientTls);
      });

      const baseUrl = providerKind === "openai" ? `https://${host}:443/v1` : `https://${host}:443`;
      const provHandle = LLMProviderFactory.create(providerKind, {
        model: providerKind === "openai" ? "gpt-test" : "claude-test",
        base_url: baseUrl,
      });
      await provHandle.start();

      const { logger } = makeCapturingLogger();
      const secretKey = providerKind === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
      const secretVal =
        providerKind === "openai"
          ? "sk-oai-r9-count-breaker-123456"
          : "sk-ant-r9-count-breaker-123456";

      const rt = AgentRuntimeFactory.create("pi", {
        provider: provHandle.provider,
        goalView: makeGoalView(),
        breakers,
        secrets: {
          get: (k) => (k === secretKey ? secretVal : undefined),
          allValues: () => [secretVal],
        },
        logger,
        telemetry: makeTelemetry(),
        clock,
      });
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq(providerKind === "openai" ? 10 : 11),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });

      await new Promise((r) => setTimeout(r, 35));
      await rt.dispose();
      await provHandle.dispose();
      vi.restoreAllMocks();

      expect(countRawBytes, `${providerKind} count wrote raw bytes after breaker opened`).toBe(0);
      expect(countRequests, `${providerKind} received count HTTP request`).toBe(0);
      expect(completionRequests, `${providerKind} received completion HTTP request`).toBe(0);
      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "circuit_open",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
    }
  });

  it("writes 0 HTTP bytes and returns failed(llm_unavailable, circuit_open) when breaker opens while countInputTokens waits for a pooled maxSockets=1 slot", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const host = "r9-count-pool-breaker.local";
    const nowMs = 100;
    const clock: MonotonicClock = { now: () => nowMs };
    const breakers = new BreakerRegistry(clock);

    let countCalls = 0;
    let completionCalls = 0;
    let releaseHeldResponse: (() => void) | null = null;
    let heldStarted!: () => void;
    const heldStartedPromise = new Promise<void>((resolve) => {
      heldStarted = resolve;
    });

    const server = createHttpServer((req, res) => {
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

    let createdSockets = 0;
    vi.spyOn(
      HttpAgent.prototype as unknown as { createConnection: (opts: unknown) => Socket },
      "createConnection",
    ).mockImplementation(function (this: HttpAgent) {
      this.maxSockets = 1;
      createdSockets += 1;
      const [clientSock, serverSock] = duplexPair();
      attachPeerPropagation(clientSock, serverSock);
      asAgentSocket(clientSock);
      asAgentSocket(serverSock);
      server.emit("connection", serverSock);
      return clientSock as unknown as Socket;
    });

    const provHandle = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: `http://${host}:80/v1`,
    });
    await provHandle.start();

    const { logger } = makeCapturingLogger();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: provHandle.provider,
      goalView: makeGoalView(),
      breakers,
      secrets: {
        get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r9-pool-breaker-123456" : undefined),
        allValues: () => ["sk-oai-r9-pool-breaker-123456"],
      },
      logger,
      clock,
    });
    await rt.start();

    // Turn 1 holds the single pooled socket open during /v1/responses.
    const turn1Promise = rt.runtime.runTurn({
      ...makeTurnReq(20, { deadline_ms: 60_000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await heldStartedPromise;

    // Turn 2's countInputTokens queues behind Turn 1's occupied maxSockets=1 pool slot.
    const turn2Promise = rt.runtime.runTurn({
      ...makeTurnReq(21, { deadline_ms: 60_000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    await new Promise((r) => setTimeout(r, 25));

    // Open shared breaker BEFORE Turn 1 releases the pooled socket!
    openBreaker(breakers, "openai", host, nowMs);
    releaseHeldResponse?.();

    const [res1, res2] = await Promise.all([turn1Promise, turn2Promise]);
    await new Promise((r) => setTimeout(r, 40));
    await rt.dispose();
    await provHandle.dispose();

    expect(createdSockets).toBe(1);
    expect(res1.kind).toBe("decision");
    // Turn 2's queued count request MUST write 0 bytes to the reused socket!
    expect(countCalls).toBe(1);
    expect(completionCalls).toBe(1);
    expect(res2).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "circuit_open",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });
});

describe("R9-05 (A1 #4): scripted runtime fail-closed final clock check", () => {
  it("fails closed with adapter_internal_error and preserves inner usage when final post-step clock throws, returns NaN/Infinity, or moves backward under NODE_ENV=production", async () => {
    vi.stubEnv("NODE_ENV", "production");

    const dir = makeTempDir();
    const scriptPath = join(dir, "script.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                {
                  tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }],
                },
              ],
            },
          ],
        },
      }),
    );

    const makeScriptedRuntime = (clock: MonotonicClock) => {
      const { logger } = makeCapturingLogger();
      return AgentRuntimeFactory.create("scripted", {
        script_path: scriptPath,
        turnIndex: {
          async targetOf() {
            return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
          },
          async countTurnsStartedBefore() {
            return 0;
          },
        },
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
        clock,
      });
    };

    // Baseline: count total clock.now() calls on a clean run and confirm inner usage.
    let baselineCalls = 0;
    const baseClock: MonotonicClock = {
      now: () => {
        baselineCalls += 1;
        return 1000 + baselineCalls;
      },
    };
    const baseRt = makeScriptedRuntime(baseClock);
    await baseRt.start();
    const baseRes = await baseRt.runtime.runTurn({
      ...makeTurnReq(30, { deadline_ms: 60_000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await baseRt.dispose();

    expect(baseRes.kind).toBe("decision");
    expect(baseRes.usage.input_tokens).toBeGreaterThan(0);
    expect(baseRes.usage.output_tokens).toBeGreaterThan(0);
    expect(baselineCalls).toBeGreaterThanOrEqual(2);

    // Fault modes on the EXACT final post-step clock check (`baselineCalls`-th read).
    const faultModes: Array<{ name: string; fault: () => number }> = [
      {
        name: "throws",
        fault: () => {
          throw new Error("final_clock_fault");
        },
      },
      { name: "NaN", fault: () => Number.NaN },
      { name: "Infinity", fault: () => Number.POSITIVE_INFINITY },
      { name: "backward", fault: () => 500 },
    ];

    let idOffset = 31;
    for (const mode of faultModes) {
      let calls = 0;
      const faultClock: MonotonicClock = {
        now: () => {
          calls += 1;
          if (calls === baselineCalls) {
            return mode.fault();
          }
          return 1000 + calls;
        },
      };
      const rt = makeScriptedRuntime(faultClock);
      await rt.start();
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(idOffset, { deadline_ms: 60_000 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      idOffset += 1;
      await rt.dispose();

      expect(res.kind, `final clock ${mode.name} must never return decision`).toBe("failed");
      expect(res, `final clock ${mode.name} mismatch`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: baseRes.usage,
      });
    }
  });
});
