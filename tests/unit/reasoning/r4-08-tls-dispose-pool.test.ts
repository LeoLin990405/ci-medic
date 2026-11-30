import { generateKeyPairSync, sign } from "node:crypto";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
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
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5T81";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5T82";

const DEFAULT_CA_CERTS = getCACertificates("default");
const openServers: HttpsServer[] = [];

afterEach(async () => {
  setDefaultCACertificates(DEFAULT_CA_CERTS);
  vi.unstubAllEnvs();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    s.closeAllConnections?.();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

// Minimal DER ASN.1 helpers to synthesize a valid self-signed ECDSA P-256 TLS cert for 127.0.0.1 / localhost.
function derLen(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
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

function derInt(value: number): Buffer {
  const bytes: number[] = [];
  let n = value;
  do {
    bytes.unshift(n & 0xff);
    n >>= 8;
  } while (n > 0);
  if ((bytes[0]! & 0x80) !== 0) bytes.unshift(0x00);
  return derTag(0x02, Buffer.from(bytes));
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function generateLocalhostTlsCert(): { keyPem: string; certPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });

  // OID 1.2.840.10045.4.3.2 (ecdsa-with-SHA256)
  const sigAlg = derSeq(Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  // Name: CN=127.0.0.1
  const cnOid = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]);
  const name = derSeq(derSet(derSeq(cnOid, derTag(0x0c, Buffer.from("127.0.0.1", "utf8")))));
  // Validity: 2020-01-01 to 2035-12-31
  const validity = derSeq(
    derTag(0x17, Buffer.from("200101000000Z", "ascii")),
    derTag(0x17, Buffer.from("351231235959Z", "ascii")),
  );
  // BasicConstraints CA:TRUE (so tls.setDefaultCACertificates trusts it as root CA)
  const extBasicConstraints = derSeq(
    Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13]),
    Buffer.from([0x01, 0x01, 0xff]),
    derTag(0x04, derSeq(Buffer.from([0x01, 0x01, 0xff]))),
  );
  // SubjectAltName: DNS:localhost, IP:127.0.0.1
  const extSan = derSeq(
    Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11]),
    derTag(
      0x04,
      derSeq(
        derTag(0x82, Buffer.from("localhost", "ascii")),
        derTag(0x87, Buffer.from([127, 0, 0, 1])),
      ),
    ),
  );
  const extensions = derTag(0xa3, derSeq(extBasicConstraints, extSan));

  const tbs = derSeq(
    derTag(0xa0, derInt(2)), // v3
    derInt(1), // serialNumber
    sigAlg,
    name, // issuer
    validity,
    name, // subject
    spki,
    extensions,
  );

  const signature = sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(signature));
  const b64 = certDer.toString("base64").replace(/(.{64})/g, "$1\n");
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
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

async function waitForSocketCount(sockets: Set<Socket>, target: number, timeoutMs: number): Promise<number> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (sockets.size === target) return sockets.size;
    await new Promise((r) => setTimeout(r, 15));
  }
  return sockets.size;
}

describe("R4-08 (A2-C4): provider dispose() deterministically closes active and idle HTTPS keep-alive sockets", () => {
  it("closes idle and active keep-alive TLS sockets to 0 upon LLMProviderFactory.dispose()", async (ctx) => {
    vi.stubEnv("NODE_ENV", "test");
    const { keyPem, certPem } = generateLocalhostTlsCert();
    setDefaultCACertificates([...DEFAULT_CA_CERTS, certPem]);

    const openSockets = new Set<Socket>();
    let holdCompletion = false;
    let completionStarted!: () => void;
    const completionStartedPromise = new Promise<void>((resolve) => {
      completionStarted = resolve;
    });

    const server = createHttpsServer(
      { key: keyPem, cert: certPem, keepAliveTimeout: 60_000 },
      (req, res) => {
        if (req.url === "/responses/input_tokens") {
          res.writeHead(200, {
            "content-type": "application/json",
            connection: "keep-alive",
          });
          res.end(JSON.stringify({ input_tokens: 45 }));
          return;
        }
        if (req.url === "/responses") {
          if (holdCompletion) {
            res.writeHead(200, {
              "content-type": "text/event-stream",
              connection: "keep-alive",
            });
            res.write(": keep-open\n\n");
            completionStarted();
            return;
          }
          const tlsArgs = JSON.stringify({ size: "small", reason: "tls-ok" });
          const tlsItem = { type: "function_call", id: "fc_tls", call_id: "call_tls", name: "classify", arguments: tlsArgs };
          const sse = [
            `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...tlsItem, arguments: "" } })}\n\n`,
            `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc_tls", output_index: 0, arguments: tlsArgs })}\n\n`,
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: tlsItem })}\n\n`,
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_tls", status: "completed", output: [tlsItem], usage: { input_tokens: 45, output_tokens: 6, total_tokens: 51 } } })}\n\n`,
          ].join("");
          res.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "keep-alive",
          });
          res.end(sse);
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );
    server.on("connection", (socket) => {
      openSockets.add(socket);
      socket.once("close", () => openSockets.delete(socket));
    });

    let bound = false;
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
      bound = true;
      openServers.push(server);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      server.close();
      if (code === "EPERM" || code === "EACCES") {
        // R5-08a (A2-C6/A1-Imp1): Explicitly skip loopback bind test when sandbox forbids listen()
        // instead of silently returning a false green pass.
        ctx.skip();
      }
      throw err;
    }

    expect(bound).toBe(true);
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `https://127.0.0.1:${port}`;

    // 1. Complete a turn over HTTPS keep-alive -> idle TLS socket stays pooled -> dispose() MUST close it to 0!
    const created1 = LLMProviderFactory.create("openai", { model: "gpt-test", base_url: baseUrl });
    await created1.start();
    const rt1 = createPiAgentRuntime({
      provider: created1.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-tls-test" : undefined), allValues: () => ["sk-oai-tls-test"] },
      logger: makeLogger(),
    });
    const res1 = await rt1.runTurn(makeTurnReq({ turn_id: TURN_1 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(res1).toMatchObject({ kind: "decision", usage: { input_tokens: 45, output_tokens: 6 } });
    // Confirm keep-alive TLS socket is genuinely pooled before dispose()!
    expect(openSockets.size).toBeGreaterThanOrEqual(1);

    await rt1.dispose();
    await created1.dispose();
    expect(await waitForSocketCount(openSockets, 0, 500)).toBe(0);

    // 2. Active in-flight TLS stream -> dispose() aborts stream AND drops active TLS sockets to 0!
    holdCompletion = true;
    const created2 = LLMProviderFactory.create("openai", { model: "gpt-test", base_url: baseUrl });
    await created2.start();
    const rt2 = createPiAgentRuntime({
      provider: created2.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-tls-test" : undefined), allValues: () => ["sk-oai-tls-test"] },
      logger: makeLogger(),
    });
    const inFlight = rt2.runTurn(makeTurnReq({ turn_id: TURN_2 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await completionStartedPromise;
    expect(openSockets.size).toBeGreaterThanOrEqual(1);

    await created2.dispose();
    await rt2.dispose();
    const res2 = await inFlight;
    expect(res2.kind).toBe("aborted");
    expect(await waitForSocketCount(openSockets, 0, 500)).toBe(0);
  });
});
