import { generateKeyPairSync, sign } from "node:crypto";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { Agent as HttpsAgent, createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { duplexPair, type Duplex } from "node:stream";
import { connect as tlsConnect, getCACertificates, setDefaultCACertificates, TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69G7${String(n).padStart(2, "0")}`;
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

// Pure-Node ECDSA P-256 self-signed X.509 v3 cert generator (zero external binaries).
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
  const sigAlg = derSeq(derOid("1.2.840.10045.4.3.2"));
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
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([0x02]))),
    derInt(Buffer.from([0x0a, 0x0b, 0x0c])),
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

function makeTurnReq(n: number, overrides: Partial<TurnRequest> = {}): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
  };
  return {
    goal_id: GOAL_A,
    turn_id: turnId(n),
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

function openaiSuccessSse(inputTokens: number, outputTokens: number, reason = "ok"): string {
  const argsJson = JSON.stringify({ size: "small", reason });
  const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "classify", arguments: argsJson };
  return [
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 0, arguments: argsJson })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens } } })}\n\n`,
  ].join("");
}

async function waitForCount(set: Set<unknown>, expected: number, timeoutMs = 500): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (set.size === expected) return set.size;
    await new Promise((r) => setTimeout(r, 10));
  }
  return set.size;
}

describe("R6-05 (A2-C4): capture config.fetch and config scalars immutably at LLMProviderFactory.create()", () => {
  it("ignores post-create mutation of cfg.fetch under NODE_ENV=production on both countInputTokens and stream", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { keyPem, certPem } = generateSelfSignedCert(["api.openai.com", "localhost"]);
    setDefaultCACertificates([...DEFAULT_CA_CERTS, certPem]);

    const httpServer = createHttpServer((req, res) => {
      if (req.url === "/v1/responses/input_tokens") {
        res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
        res.end(JSON.stringify({ input_tokens: 42 }));
        return;
      }
      if (req.url === "/v1/responses") {
        res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
        res.end(openaiSuccessSse(42, 6, "owned-transport"));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    openServers.push(httpServer);

    vi.spyOn(HttpsAgent.prototype, "createConnection").mockImplementation(() => {
      const [clientRaw, serverRaw] = duplexPair();
      clientRaw.once("close", () => {
        if (!serverRaw.destroyed) serverRaw.destroy();
      });
      serverRaw.once("close", () => {
        if (!clientRaw.destroyed) clientRaw.destroy();
      });
      const serverTls = new TLSSocket(asAgentSocket(serverRaw), { isServer: true, key: keyPem, cert: certPem });
      httpServer.emit("connection", serverTls as unknown as Socket);
      const clientTls = tlsConnect({
        socket: asAgentSocket(clientRaw),
        ca: certPem,
        servername: "api.openai.com",
        rejectUnauthorized: true,
      });
      return asAgentSocket(clientTls);
    });

    const rawCfg: Record<string, unknown> = { model: "gpt-test" };
    const created = LLMProviderFactory.create("openai", rawCfg);
    await created.start();

    // Mutate original config object AFTER create() succeeded!
    let hijackedFetchCalls = 0;
    rawCfg["fetch"] = async () => {
      hijackedFetchCalls += 1;
      return new Response(JSON.stringify({ input_tokens: 999 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const rt = AgentRuntimeFactory.create("pi", {
      provider: created.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-immutable-cfg-123456" : undefined),
        allValues: () => ["sk-oai-immutable-cfg-123456"],
      },
      logger: makeLogger(),
    });
    await rt.start();

    const res = await rt.runtime.runTurn({
      ...makeTurnReq(1),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await created.dispose();

    expect(hijackedFetchCalls).toBe(0);
    expect(res).toEqual({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "owned-transport" } },
      prompt_version: "p1",
      usage: { input_tokens: 42, output_tokens: 6 },
    });
  });
});

describe("R6-06 (A1-#4/A2-C5): calling ONLY runtime.dispose() closes all active and idle HTTP/TLS sockets without disrupting sibling runtimes", () => {
  it("closes rt1 active and idle real TLSSockets to 0 on rt1.dispose() alone (listen-free duplexPair) while sibling rt2 sharing the provider stays healthy", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { keyPem, certPem } = generateSelfSignedCert(["api.openai.com", "localhost"]);
    setDefaultCACertificates([...DEFAULT_CA_CERTS, certPem]);

    const openClientSockets = new Set<TLSSocket>();
    const openServerSockets = new Set<TLSSocket>();
    let rt1Agent: HttpsAgent | null = null;
    const countAgentBucket = (
      bucket: NodeJS.ReadOnlyDict<Socket[] | undefined> | undefined,
    ): number => {
      if (!bucket) return 0;
      let total = 0;
      for (const list of Object.values(bucket)) {
        if (list) total += list.length;
      }
      return total;
    };

    let holdCompletion = false;
    let completionSeq = 0;
    const heldResponses: Array<() => void> = [];
    const heldStartedResolvers: Array<() => void> = [];
    const waitForHeldCompletion = (count: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (heldResponses.length >= count) {
          resolve();
          return;
        }
        heldStartedResolvers.push(() => {
          if (heldResponses.length >= count) resolve();
        });
      });

    const httpServer = createHttpServer((req, res) => {
      if (req.url === "/v1/responses/input_tokens") {
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ input_tokens: 45 }));
        return;
      }
      if (req.url === "/v1/responses") {
        completionSeq += 1;
        const seq = completionSeq;
        if (holdCompletion) {
          res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
          res.write(": keep-open\n\n");
          heldResponses.push(() => {
            res.end(openaiSuccessSse(45, 6, `runtime-owned-tls-${seq}`));
          });
          for (const notify of [...heldStartedResolvers]) notify();
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
        res.end(openaiSuccessSse(45, 6, "runtime-owned-tls"));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    openServers.push(httpServer);

    vi.spyOn(HttpsAgent.prototype, "createConnection").mockImplementation(function (
      this: HttpsAgent,
    ) {
      if (rt1Agent === null) {
        rt1Agent = this;
      }
      const [clientRaw, serverRaw] = duplexPair();
      clientRaw.once("close", () => {
        if (!serverRaw.destroyed) serverRaw.destroy();
      });
      serverRaw.once("close", () => {
        if (!clientRaw.destroyed) clientRaw.destroy();
      });
      const serverTls = new TLSSocket(asAgentSocket(serverRaw), { isServer: true, key: keyPem, cert: certPem });
      openServerSockets.add(serverTls);
      serverTls.once("close", () => openServerSockets.delete(serverTls));
      httpServer.emit("connection", serverTls as unknown as Socket);

      const clientTls = tlsConnect({
        socket: asAgentSocket(clientRaw),
        ca: certPem,
        servername: "api.openai.com",
        rejectUnauthorized: true,
      });
      openClientSockets.add(clientTls);
      clientTls.once("close", () => openClientSockets.delete(clientTls));
      return asAgentSocket(clientTls);
    });

    const sharedProvider = LLMProviderFactory.create("openai", { model: "gpt-test" });
    await sharedProvider.start();

    const secrets = {
      get: (k: string) => (k === "OPENAI_API_KEY" ? "sk-oai-rt-dispose-123456" : undefined),
      allValues: () => ["sk-oai-rt-dispose-123456"],
    };

    const rt1 = AgentRuntimeFactory.create("pi", {
      provider: sharedProvider.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets,
      logger: makeLogger(),
    });
    await rt1.start();

    const rt2 = AgentRuntimeFactory.create("pi", {
      provider: sharedProvider.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets,
      logger: makeLogger(),
    });
    await rt2.start();

    // 1. R7-07 (A1-Imp1): Run TWO concurrent turns on rt1 opening TWO distinct real TLSSockets.
    //    Let Turn 1 finish (moving its TLS socket to rt1Agent.freeSockets -> 1 idle) while Turn 2
    //    stays in-flight (holding its TLS socket in rt1Agent.sockets -> 1 active)!
    holdCompletion = true;
    const turn11Promise = rt1.runtime.runTurn({
      ...makeTurnReq(11),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await waitForHeldCompletion(1);

    const turn12Promise = rt1.runtime.runTurn({
      ...makeTurnReq(12),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await waitForHeldCompletion(2);

    // Release ONLY Turn 11 -> Turn 11 completes cleanly and Node moves its socket from sockets
    // to freeSockets on next tick (1 idle TLS socket), while Turn 12 holds 1 active TLS socket!
    heldResponses[0]!();
    const res1 = await turn11Promise;
    expect(res1).toMatchObject({ kind: "decision", usage: { input_tokens: 45, output_tokens: 6 } });

    expect(rt1Agent).not.toBeNull();
    const pollDeadline = Date.now() + 500;
    while (
      Date.now() < pollDeadline &&
      (countAgentBucket(rt1Agent!.sockets) !== 1 || countAgentBucket(rt1Agent!.freeSockets) !== 1)
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(countAgentBucket(rt1Agent!.sockets)).toBe(1);
    expect(countAgentBucket(rt1Agent!.freeSockets)).toBe(1);
    expect(openClientSockets.size).toBe(2);
    expect(openServerSockets.size).toBe(2);

    // 2. Call ONLY rt1.dispose() (NEVER sharedProvider.dispose()!) -> aborts Turn 12 AND closes
    //    BOTH active (1 -> 0) and idle (1 -> 0) TLS sockets to 0!
    await rt1.dispose();
    const res1InFlight = await turn12Promise;
    expect(res1InFlight.kind).toBe("aborted");
    if (res1InFlight.kind === "aborted") {
      expect(res1InFlight.abort_reason).toBe("shutdown");
    }
    expect(await waitForCount(openClientSockets, 0, 500)).toBe(0);
    expect(await waitForCount(openServerSockets, 0, 500)).toBe(0);
    expect(countAgentBucket(rt1Agent!.sockets)).toBe(0);
    expect(countAgentBucket(rt1Agent!.freeSockets)).toBe(0);

    // 3. Sibling rt2 sharing sharedProvider.provider MUST still work cleanly!
    holdCompletion = false;
    const res2 = await rt2.runtime.runTurn({
      ...makeTurnReq(13),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(res2).toMatchObject({ kind: "decision", usage: { input_tokens: 45, output_tokens: 6 } });
    expect(openClientSockets.size).toBeGreaterThanOrEqual(1);

    // 5. Call ONLY rt2.dispose() -> closes all rt2 sockets to 0!
    await rt2.dispose();
    expect(await waitForCount(openClientSockets, 0, 500)).toBe(0);
    expect(await waitForCount(openServerSockets, 0, 500)).toBe(0);

    await sharedProvider.dispose();
  });

  it("closes active and idle real TCP loopback HTTPS sockets to 0 on rt1.dispose() alone while sibling rt2 succeeds (skips only on EPERM/EACCES)", async (ctx) => {
    vi.stubEnv("NODE_ENV", "test");
    const { keyPem, certPem } = generateSelfSignedCert(["127.0.0.1", "localhost"]);
    setDefaultCACertificates([...DEFAULT_CA_CERTS, certPem]);

    const openSockets = new Set<Socket>();
    let holdCompletion = false;
    let heldStarted!: () => void;
    const heldStartedPromise = new Promise<void>((resolve) => {
      heldStarted = resolve;
    });

    const server = createHttpsServer(
      { key: keyPem, cert: certPem, keepAliveTimeout: 60_000 },
      (req, res) => {
        if (req.url === "/responses/input_tokens") {
          res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
          res.end(JSON.stringify({ input_tokens: 45 }));
          return;
        }
        if (req.url === "/responses") {
          if (holdCompletion) {
            res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
            res.write(": keep-open\n\n");
            heldStarted();
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
          res.end(openaiSuccessSse(45, 6, "tcp-runtime-dispose"));
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );
    server.on("connection", (sock) => {
      openSockets.add(sock);
      sock.once("close", () => openSockets.delete(sock));
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onErr = (err: NodeJS.ErrnoException): void => {
          server.off("listening", onListen);
          reject(err);
        };
        const onListen = (): void => {
          server.off("error", onErr);
          resolve();
        };
        server.once("error", onErr);
        server.once("listening", onListen);
        server.listen(0, "127.0.0.1");
      });
      openServers.push(server);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      server.close();
      if (code === "EPERM" || code === "EACCES") {
        ctx.skip();
      }
      throw err;
    }

    const port = (server.address() as AddressInfo).port;
    const baseUrl = `https://127.0.0.1:${port}`;
    const sharedProvider = LLMProviderFactory.create("openai", { model: "gpt-test", base_url: baseUrl });
    await sharedProvider.start();

    const secrets = {
      get: (k: string) => (k === "OPENAI_API_KEY" ? "sk-oai-tcp-rt-dispose-123456" : undefined),
      allValues: () => ["sk-oai-tcp-rt-dispose-123456"],
    };

    const rt1 = AgentRuntimeFactory.create("pi", {
      provider: sharedProvider.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets,
      logger: makeLogger(),
    });
    await rt1.start();

    const rt2 = AgentRuntimeFactory.create("pi", {
      provider: sharedProvider.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets,
      logger: makeLogger(),
    });
    await rt2.start();

    // Idle + active sockets on rt1 -> ONLY rt1.dispose() drops openSockets to 0!
    const r1 = await rt1.runtime.runTurn({
      ...makeTurnReq(21),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(r1).toMatchObject({ kind: "decision", usage: { input_tokens: 45, output_tokens: 6 } });
    expect(openSockets.size).toBeGreaterThanOrEqual(1);

    holdCompletion = true;
    const inFlight = rt1.runtime.runTurn({
      ...makeTurnReq(22),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await heldStartedPromise;

    await rt1.dispose();
    const r1Aborted = await inFlight;
    expect(r1Aborted.kind).toBe("aborted");
    expect(await waitForCount(openSockets, 0, 500)).toBe(0);

    // Sibling rt2 still completes cleanly and drops its sockets to 0 on rt2.dispose() alone!
    holdCompletion = false;
    const r2 = await rt2.runtime.runTurn({
      ...makeTurnReq(23),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(r2).toMatchObject({ kind: "decision", usage: { input_tokens: 45, output_tokens: 6 } });
    expect(openSockets.size).toBeGreaterThanOrEqual(1);

    await rt2.dispose();
    expect(await waitForCount(openSockets, 0, 500)).toBe(0);
    await sharedProvider.dispose();
  });
});
