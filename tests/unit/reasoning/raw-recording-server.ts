// Unit-local recording backend that additionally counts RAW socket bytes received on accepted
// connections (proving zero outbound bytes even for partial writes) and rejects on listen error.
// The shared B0 helper `tests/helpers/c5/recording-server.ts` is frozen at the C1 baseline, so the
// raw-byte instrumentation lives here and reuses the frozen public wire-format encoders verbatim.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isCountPath, type Planned, type RecordedRequest, type Responder } from "../../helpers/c5/recording-server.js";

export {
  anthropicReply,
  countReply,
  httpError,
  isCountPath,
  openaiChatReply,
  openaiResponsesReply,
  providerReply,
  type ModelReply,
  type Planned,
  type RecordedRequest,
  type Responder,
  type TurnUsage,
} from "../../helpers/c5/recording-server.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export interface RecordingServer {
  url: string;
  requests: RecordedRequest[];
  counts: { count: number; completion: number };
  setResponder(r: Responder): void;
  openConnections(): number;
  /** Total raw bytes received on accepted sockets (proves zero outbound bytes even for partial writes). */
  rawSocketBytes(): number;
  /** Raw bytes received after the first count request ended (completion connection, including partial writes). */
  completionRawBytes(): number;
  waitForRequest(n: number, timeoutMs?: number): Promise<RecordedRequest>;
  waitForRequests(n: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export async function startRecordingServer(responder: Responder = () => ({ json: {} })): Promise<RecordingServer> {
  const requests: RecordedRequest[] = [];
  const counts = { count: 0, completion: 0 };
  const sockets = new Set<import("node:net").Socket>();
  const waiters: Array<{ n: number; resolve: (r: RecordedRequest) => void; timer: NodeJS.Timeout }> = [];
  let current = responder;
  const notify = () => {
    for (const w of waiters.filter((x) => x.n <= requests.length)) {
      clearTimeout(w.timer);
      w.resolve(requests[w.n - 1]);
    }
    for (let i = waiters.length - 1; i >= 0; i -= 1) if (waiters[i].n <= requests.length) waiters.splice(i, 1);
  };
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("error", () => undefined);
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: Json = {};
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        body = { __unparseable: rawBody };
      }
      const pathname = (req.url ?? "").split("?")[0] ?? "";
      const kind = isCountPath(pathname) ? "count" : "completion";
      counts[kind] += 1;
      if (kind === "count" && bytesAtCountEnd === null) bytesAtCountEnd = socketBytes;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(",") : (v ?? "");
      const recorded: RecordedRequest = { method: req.method ?? "", path: pathname, headers, rawBody, body, at: Date.now(), nth: { all: requests.length + 1, count: counts.count, completion: counts.completion } };
      requests.push(recorded);
      notify();
      Promise.resolve(current(recorded)).then(
        (plan) => {
          const answer = () => {
            if (res.destroyed || req.socket.destroyed) return;
            const p = plan ?? {};
            if (p.destroy) {
              req.socket.destroy();
              return;
            }
            const status = p.status ?? 200;
            const text = p.text ?? JSON.stringify(p.json ?? {});
            res.writeHead(status, { "content-type": p.text ? "text/event-stream; charset=utf-8" : "application/json", ...(p.headers ?? {}) });
            res.end(text);
          };
          if (plan?.delayMs) {
            const t = setTimeout(answer, plan.delayMs);
            t.unref?.();
            res.on("close", () => clearTimeout(t));
          } else answer();
        },
        (e) => {
          if (!res.destroyed) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: String(e) }));
          }
        },
      );
    });
  };
  const server: Server = createServer(handler);
  let socketBytes = 0;
  let bytesAtCountEnd: number | null = null;
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("data", (chunk: Buffer) => {
      socketBytes += chunk.length;
    });
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    counts,
    setResponder(r: Responder) {
      current = r;
    },
    openConnections: () => sockets.size,
    rawSocketBytes: () => socketBytes,
    completionRawBytes: () => socketBytes - (bytesAtCountEnd ?? 0),
    waitForRequest(n: number, timeoutMs = 10_000) {
      if (requests.length >= n) return Promise.resolve(requests[n - 1]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`recording server: request ${n} never arrived`)), timeoutMs);
        waiters.push({ n, resolve, timer });
      });
    },
    async waitForRequests(n: number, timeoutMs = 10_000) {
      await this.waitForRequest(n, timeoutMs);
    },
    close: () =>
      new Promise<void>((resolvePromise) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolvePromise());
        server.closeAllConnections?.();
      }),
  };
}
