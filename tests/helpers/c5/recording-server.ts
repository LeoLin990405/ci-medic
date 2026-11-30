// Local HTTP recording backend for the real-provider paths (design.md D-9: `CIMEDIC_TEST_LLM_BASE_URL`
// points `anthropic` / `openai` at a local recording service). Plain node:http, no dependency. It
// records every request (method, path, headers, body) and answers from a responder; helpers below
// encode recorded provider responses in the providers' public wire formats (Anthropic Messages and
// OpenAI; chat-completions and the Responses API, since the protocol pi uses is a D0b item).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  rawBody: string;
  body: Json;
  at: number;
  /** 1-based index of this request among all / count / completion requests. */
  nth: { all: number; count: number; completion: number };
}

export interface Planned {
  status?: number;
  headers?: Record<string, string>;
  /** Raw response body (SSE text included). */
  text?: string;
  /** JSON body (ignored when `text` is given). */
  json?: Json;
  delayMs?: number;
  /** Destroy the socket instead of answering. */
  destroy?: boolean;
}

export type Responder = (req: RecordedRequest) => Planned | Promise<Planned> | void;

export interface RecordingServer {
  url: string;
  requests: RecordedRequest[];
  /** Requests so far per interface: `count` (token counting) and `completion`. */
  counts: { count: number; completion: number };
  setResponder(r: Responder): void;
  openConnections(): number;
  /** Resolves with the n-th request (1-based, all interfaces) once it has been received. */
  waitForRequest(n: number, timeoutMs?: number): Promise<RecordedRequest>;
  /** Resolves once at least n requests have been received. */
  waitForRequests(n: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export const isCountPath = (pathname: string): boolean => /count_tokens|input_tokens|tokens?\/count|tokenize/i.test(pathname);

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
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise()));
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

// ---------- response encoders (public wire formats) ----------
const sseAnthropic = (events: Array<[string, Json]>): string => events.map(([t, d]) => `event: ${t}\ndata: ${JSON.stringify(d)}\n\n`).join("");
const sseOpenAi = (chunks: Json[]): string => `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;

export interface TurnUsage {
  input: number;
  output: number;
}
export interface ModelReply {
  tool?: { name: string; input: Json; id?: string };
  text?: string;
  usage: TurnUsage;
  /** Emit the final message with `stop_reason`/`finish_reason` of an end (no tool use). */
  stopReason?: string;
}

const wantsStream = (req: RecordedRequest): boolean => req.body?.stream !== false;

export function anthropicReply(o: ModelReply, stream: boolean): Planned {
  const inputTokens = o.usage.input;
  const message = {
    id: "msg_c5",
    type: "message",
    role: "assistant",
    model: "c5-model",
    content: o.tool
      ? [{ type: "tool_use", id: o.tool.id ?? "toolu_c5", name: o.tool.name, input: o.tool.input }]
      : [{ type: "text", text: o.text ?? "" }],
    stop_reason: o.tool ? "tool_use" : (o.stopReason ?? "end_turn"),
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: o.usage.output },
  };
  if (!stream) return { json: message };
  const events: Array<[string, Json]> = [["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: inputTokens, output_tokens: 1 } } }]];
  if (o.tool) {
    events.push(
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: o.tool.id ?? "toolu_c5", name: o.tool.name, input: {} } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(o.tool.input ?? {}) } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
    );
  } else {
    events.push(
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: o.text ?? "" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
    );
  }
  events.push(
    ["message_delta", { type: "message_delta", delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: o.usage.output } }],
    ["message_stop", { type: "message_stop" }],
  );
  return { text: sseAnthropic(events) };
}

export function openaiChatReply(o: ModelReply, stream: boolean): Planned {
  const base = { id: "chatcmpl-c5", object: "chat.completion.chunk", created: 1, model: "c5-model" };
  const usage = { prompt_tokens: o.usage.input, completion_tokens: o.usage.output, total_tokens: o.usage.input + o.usage.output };
  if (!stream) {
    return {
      json: {
        ...base,
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: o.tool ? null : (o.text ?? ""),
              ...(o.tool ? { tool_calls: [{ id: o.tool.id ?? "call_c5", type: "function", function: { name: o.tool.name, arguments: JSON.stringify(o.tool.input ?? {}) } }] } : {}),
            },
            finish_reason: o.tool ? "tool_calls" : "stop",
          },
        ],
        usage,
      },
    };
  }
  const tool = o.tool ? { index: 0, id: o.tool.id ?? "call_c5", type: "function", function: { name: o.tool.name, arguments: "" } } : undefined;
  const chunks: Json[] = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: o.tool ? null : (o.text ?? ""), ...(tool ? { tool_calls: [tool] } : {}) }, finish_reason: null }] },
  ];
  if (o.tool) chunks.push({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(o.tool.input ?? {}) } }] }, finish_reason: null }] });
  chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: o.tool ? "tool_calls" : "stop" }] });
  chunks.push({ ...base, choices: [], usage });
  return { text: sseOpenAi(chunks) };
}

export function openaiResponsesReply(o: ModelReply, stream: boolean): Planned {
  const callId = o.tool?.id ?? "call_c5";
  const item = o.tool
    ? { id: "fc_c5", type: "function_call", status: "completed", arguments: JSON.stringify(o.tool.input ?? {}), call_id: callId, name: o.tool.name }
    : { id: "msg_c5", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: o.text ?? "" }] };
  const response = {
    id: "resp_c5",
    object: "response",
    created_at: 1,
    status: "completed",
    model: "c5-model",
    output: [item],
    usage: { input_tokens: o.usage.input, output_tokens: o.usage.output, total_tokens: o.usage.input + o.usage.output },
  };
  if (!stream) return { json: response };
  const events: Array<[string, Json]> = [
    ["response.created", { type: "response.created", response: { ...response, status: "in_progress", output: [] } }],
    ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } }],
  ];
  if (o.tool) {
    events.push(
      ["response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", item_id: "fc_c5", output_index: 0, delta: JSON.stringify(o.tool.input ?? {}) }],
      ["response.function_call_arguments.done", { type: "response.function_call_arguments.done", item_id: "fc_c5", output_index: 0, arguments: JSON.stringify(o.tool.input ?? {}) }],
    );
  } else {
    events.push(["response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_c5", output_index: 0, delta: o.text ?? "" }]);
  }
  events.push(
    ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
    ["response.completed", { type: "response.completed", response }],
  );
  return { text: sseAnthropic(events) };
}

/** A recorded model reply in the wire format the request itself uses. */
export function providerReply(req: RecordedRequest, o: ModelReply): Planned {
  if (/\/messages(\b|$)/.test(req.path)) return anthropicReply(o, wantsStream(req));
  if (/\/responses(\b|$)/.test(req.path)) return openaiResponsesReply(o, wantsStream(req));
  return openaiChatReply(o, wantsStream(req));
}

/** A token-count answer for either provider (`/v1/messages/count_tokens`, `/responses/input_tokens`). */
export const countReply = (inputTokens: number): Planned => ({ json: { object: "response.input_tokens", input_tokens: inputTokens } });

/** An HTTP error in both providers' error body shape. */
export const httpError = (status: number, delayMs = 0): Planned => ({
  status,
  delayMs,
  json: { type: "error", error: { type: status === 429 ? "rate_limit_error" : "overloaded_error", code: status, message: `recorded ${status}` } },
});
