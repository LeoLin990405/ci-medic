// Instance-owned HTTP/HTTPS pooled fetch transport for real LLMProvider adapters & Pi runtimes
// (R4-08 / A2-C4, R6-06 / A1-#4 / A2-C5).
// Owns dedicated lazy http.Agent and https.Agent keep-alive pools per owner so dispose()
// deterministically aborts active requests and closes all active + idle HTTP/TLS sockets to 0.

import { addAbortListener } from "node:events";
import { Agent as HttpAgent, request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { Socket } from "node:net";

/**
 * Internal symbol carried on LLMCallOptions from a Pi runtime to real HTTP providers so each
 * AgentRuntime owns its own pooled HTTP/TLS transport and `runtime.dispose()` closes all of its
 * active and idle sockets without disrupting sibling runtimes sharing the same LLMProvider.
 */
export const RUNTIME_HTTP_TRANSPORT: unique symbol = Symbol.for(
  "agentware.c5.runtimeHttpTransport",
);

const PRE_SEND_ERRNO_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

export class PreSendConnectError extends Error {
  readonly code: string;
  readonly syscall: string;
  constructor(code: string, syscall: string, cause?: unknown) {
    super(`pre_send_connect:${code}`);
    this.name = "PreSendConnectError";
    this.code = code;
    this.syscall = syscall;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

export class PreSendDeadlineError extends Error {
  constructor() {
    super("pre_send_deadline");
    this.name = "PreSendDeadlineError";
  }
}

export class ResponseTooLargeError extends Error {
  readonly maxBytes: number;
  readonly receivedBytes: number;
  constructor(maxBytes: number, receivedBytes: number) {
    super(`response_too_large:${receivedBytes}>${maxBytes}`);
    this.name = "ResponseTooLargeError";
    this.maxBytes = maxBytes;
    this.receivedBytes = receivedBytes;
  }
}

/**
 * R23-04 (A2 Imp #1): Shared RFC 9110 §8.6 `Content-Length` parser (`1*DIGIT`) used identically
 * by owned `http-transport` and injected `baseFetch` (`enforceBoundedResponseBody`).
 * Rejects non-decimal tokens (e.g. `"1e8"`, hex, floats) and takes the maximum valid decimal value
 * across repeated/comma-separated header tokens so duplicate over-limit headers fail closed.
 */
export function parseDeclaredContentLength(
  raw: string | readonly string[] | null | undefined,
): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  const items = Array.isArray(raw) ? raw : [raw];
  let maxValid: number | undefined;
  for (const item of items) {
    if (typeof item !== "string") continue;
    for (const part of item.split(",")) {
      const trimmed = part.trim();
      if (!/^\d+$/.test(trimmed)) continue;
      const parsed = Number(trimmed);
      const clamped = Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
      if (maxValid === undefined || clamped > maxValid) {
        maxValid = clamped;
      }
    }
  }
  return maxValid;
}

export interface PreWritePayloadContext {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string | undefined;
}

export interface PreWriteGateHooks {
  /** Non-committing pre-connect check (clock/deadline/breaker-open) before acquiring any socket. */
  preCheck?: () => void;
  /**
   * Async/sync verification gate (R16-03 / Auditor 1 #3) invoked AFTER TCP/TLS handshake completes
   * and BEFORE `authorizeBeforeWrite()` / `req.end(...)`. Throwing or rejecting destroys the socket
   * with 0 HTTP request bytes written.
   */
  beforeWrite?: (ctx: PreWritePayloadContext) => void | Promise<void>;
  /**
   * Atomic committing gate invoked synchronously inside flushOrAbortOnReady() right before
   * req.end(...) writes bytes to the ready socket. Throwing prevents any HTTP byte write.
   */
  authorizeBeforeWrite?: () => void;
  /**
   * R18-02 (Auditor 1 #2): Final synchronous abort & monotonic deadline check executed AFTER
   * `authorizeBeforeWrite()` and immediately before `req.end(...)` commits bytes to the socket.
   */
  finalCommitCheck?: () => void;
  /**
   * R19-03 (Auditor 1 Imp #2): Rollback callback invoked if transport fails/aborts BEFORE
   * `flushed = true` / `req.end(...)` writes any HTTP byte to the socket.
   */
  onAbortBeforeFlush?: () => void;
  /**
   * R49-03: host-domain latest legal write (`performance.now()`), checked after the
   * final secret verification and immediately before `req.end()`.
   */
  latestSendHostDeadlineMs?: number;
  /** R50-01: live reader for the host-domain send cutoff (preferred over a copied number). */
  getLatestSendHostDeadlineMs?: () => number | undefined;
  /**
   * R21-01 (Auditor 1 #2 / Auditor 2 #1): Reports transport write-phase transitions so callers
   * can distinguish provably unsent local pre-write timeouts (`flushed: false, inLocalPreWriteGate: true`),
   * network TCP/TLS connect timeouts (`flushed: false, inLocalPreWriteGate: false`), and post-flush
   * in-flight timeouts (`flushed: true, inLocalPreWriteGate: false`) at every timeout exit.
   */
  onTransportPhase?: (state: { flushed: boolean; inLocalPreWriteGate: boolean }) => void;
  /**
   * R19-04 (Auditor 2 #2): Hard byte ceiling for the HTTP response body. Exceeding this limit
   * destroys `res` and `req` immediately and rejects/errors with `ResponseTooLargeError`.
   */
  maxResponseBytes?: number;
  /** Invoked when `maxResponseBytes` is exceeded on headers or streamed chunks. */
  onResponseTooLarge?: () => void;
}

export interface OwnedHttpTransport {
  readonly fetch: typeof globalThis.fetch;
  fetchWithDeadline(
    input: Parameters<typeof globalThis.fetch>[0],
    init: Parameters<typeof globalThis.fetch>[1],
    isDeadlineExpired?: () => boolean,
  ): Promise<Response>;
  fetchWithPreWriteGate(
    input: Parameters<typeof globalThis.fetch>[0],
    init: Parameters<typeof globalThis.fetch>[1],
    gateHooks?: PreWriteGateHooks,
  ): Promise<Response>;
  isDisposed(): boolean;
  onDispose(listener: () => void): void;
  dispose(): Promise<void>;
}

function makeAbortError(): Error {
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

function toBuffer(body: RequestInit["body"]): Buffer | undefined {
  if (body === null || body === undefined) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return undefined;
}

function collectAgentSockets(agent: HttpAgent | HttpsAgent, out: Set<Socket>): void {
  const buckets = [agent.sockets, agent.freeSockets];
  for (const bucket of buckets) {
    for (const list of Object.values(bucket)) {
      if (!list) continue;
      for (const sock of list) {
        out.add(sock as Socket);
      }
    }
  }
}

export function createOwnedHttpTransport(): OwnedHttpTransport {
  let httpAgent: HttpAgent | null = null;
  let httpsAgent: HttpsAgent | null = null;
  const getHttpAgent = (): HttpAgent => {
    if (httpAgent === null) httpAgent = new HttpAgent({ keepAlive: true });
    return httpAgent;
  };
  const getHttpsAgent = (): HttpsAgent => {
    if (httpsAgent === null) httpsAgent = new HttpsAgent({ keepAlive: true });
    return httpsAgent;
  };
  const activeRequests = new Set<ClientRequest>();
  const trackedSockets = new Set<Socket>();
  const readySockets = new WeakSet<Socket>();
  const disposeListeners = new Set<() => void>();
  let disposed = false;
  let disposePromise: Promise<void> | null = null;

  const executeFetch = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
    gateHooks?: PreWriteGateHooks,
  ): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (disposed || signal?.aborted) {
      throw makeAbortError();
    }
    gateHooks?.preCheck?.();

    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsedUrl = new URL(rawUrl);
    const isHttps = parsedUrl.protocol === "https:";
    if (!isHttps && parsedUrl.protocol !== "http:") {
      throw new TypeError(`Unsupported protocol: ${parsedUrl.protocol}`);
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const hdrs = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => {
        hdrs.set(k, v);
      });
    }
    const bodyBuf = toBuffer(init?.body);
    if (bodyBuf !== undefined && !hdrs.has("content-length")) {
      hdrs.set("content-length", String(bodyBuf.byteLength));
    }

    const nodeHeaders: Record<string, string> = {};
    hdrs.forEach((v, k) => {
      nodeHeaders[k] = v;
    });

    return await new Promise<Response>((resolve, reject) => {
      let settled = false;
      let connected = false;
      let socketAssigned = false;
      let flushed = false;
      let inLocalPreWriteGate = true;
      const notifyTransportPhase = (): void => {
        try {
          gateHooks?.onTransportPhase?.({ flushed, inLocalPreWriteGate });
        } catch {
          // Best-effort transport phase reporting.
        }
      };
      notifyTransportPhase();

      if (disposed || signal?.aborted) {
        reject(makeAbortError());
        return;
      }
      if (gateHooks?.preCheck) {
        try {
          gateHooks.preCheck();
        } catch (err) {
          reject(err);
          return;
        }
      }

      let reqRef: ClientRequest | null = null;
      let resRef: IncomingMessage | null = null;
      let boundSocket: Socket | null = null;
      let boundReadyEvent: "connect" | "secureConnect" | null = null;

      let onSocketReady: (() => void) | null = null;
      const detachSocketReady = (): void => {
        if (boundSocket && boundReadyEvent && onSocketReady) {
          boundSocket.off(boundReadyEvent, onSocketReady);
        }
        boundSocket = null;
        boundReadyEvent = null;
        onSocketReady = null;
      };

      // R20-01 (Auditor 1 Imp #1 / Auditor 2 #2): Idempotent pre-flush rollback helper shared by
      // BOTH `onAbort` (sync kill during authorizeBeforeWrite/finalCommitCheck) and `failBeforeWrite`.
      let rolledBackBeforeFlush = false;
      const rollbackBeforeFlushOnce = (): void => {
        if (flushed || rolledBackBeforeFlush) return;
        rolledBackBeforeFlush = true;
        try {
          gateHooks?.onAbortBeforeFlush?.();
        } catch {
          // Best-effort pre-flush rollback.
        }
      };

      const onAbort = (): void => {
        detachSocketReady();
        rollbackBeforeFlushOnce();
        notifyTransportPhase();
        const abortErr = makeAbortError();
        if (resRef && !resRef.destroyed) resRef.destroy(abortErr);
        if (reqRef && !reqRef.destroyed) reqRef.destroy(abortErr);
        if (!settled) {
          settled = true;
          reject(abortErr);
        }
      };

      // R54-01: propagation-resistant kill forwarding so an earlier stopImmediatePropagation
      // listener on the caller signal can never keep a request socket alive past abort.
      let abortSubscription: ReturnType<typeof addAbortListener> | undefined;
      const detachAbort = (): void => {
        abortSubscription?.[Symbol.dispose]();
        abortSubscription = undefined;
      };

      if (signal) {
        abortSubscription = addAbortListener(signal, onAbort);
      }

      // Entering network TCP/TLS connect phase until a ready socket enters flushOrAbortOnReady().
      inLocalPreWriteGate = false;
      notifyTransportPhase();

      const requestFn = isHttps ? httpsRequest : httpRequest;
      const req = requestFn(
        {
          protocol: parsedUrl.protocol,
          hostname: parsedUrl.hostname,
          port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method,
          headers: nodeHeaders,
          agent: isHttps ? getHttpsAgent() : getHttpAgent(),
        },
        (res) => {
          connected = true;
          resRef = res;
          if (settled) {
            res.resume();
            return;
          }
          settled = true;

          // R5-06 (A2-C4): Contain any synchronous Headers/Response construction throw inside the
          // async Node HTTP callback so malformed status/headers reject cleanly instead of crashing host.
          try {
            const status = res.statusCode ?? 500;
            const respHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (v === undefined) continue;
              if (Array.isArray(v)) {
                for (const item of v) respHeaders.append(k, item);
              } else {
                respHeaders.set(k, v);
              }
            }

            // R20-02 (Auditor 1 #2 / Auditor 2 #4): Never mask authoritative >= 300 HTTP status codes
            // (redirect, 401/403 auth, 429 rate-limit, 5xx) with ResponseTooLargeError when an error
            // response advertises a huge Content-Length or chunked body. Provider callers discard >= 300
            // bodies anyway (R9-02), so destroy res/req immediately with zero buffering and return the
            // authoritative status & headers (including Retry-After).
            if (status >= 300) {
              detachAbort();
              res.on("error", () => {});
              if (!res.destroyed) res.destroy();
              if (!req.destroyed) req.destroy();
              resolve(new Response(null, { status, headers: respHeaders }));
              return;
            }

            const maxResponseBytes = gateHooks?.maxResponseBytes;
            if (maxResponseBytes !== undefined) {
              const declaredLen = parseDeclaredContentLength(res.headers["content-length"]);
              if (declaredLen !== undefined && declaredLen > maxResponseBytes) {
                const oversizeErr = new ResponseTooLargeError(maxResponseBytes, declaredLen);
                gateHooks?.onResponseTooLarge?.();
                detachAbort();
                res.on("error", () => {});
                if (!res.destroyed) res.destroy();
                if (!req.destroyed) req.destroy();
                reject(oversizeErr);
                return;
              }
            }

            if (status === 204 || status === 205 || status === 304 || method === "HEAD") {
              res.once("end", detachAbort);
              res.once("close", detachAbort);
              res.resume();
              resolve(new Response(null, { status, headers: respHeaders }));
              return;
            }

            let streamClosed = false;
            let receivedBytes = 0;
            let pendingOversizeErr: ResponseTooLargeError | null = null;
            // R54-01: propagation-resistant stream kill forwarding.
            let streamAbortSubscription: ReturnType<typeof addAbortListener> | undefined;
            const cleanupStream = (): void => {
              streamAbortSubscription?.[Symbol.dispose]();
              streamAbortSubscription = undefined;
              detachAbort();
            };

            const readable = new ReadableStream<Uint8Array>({
              start(controller) {
                const finishAbort = (): void => {
                  if (streamClosed) return;
                  streamClosed = true;
                  cleanupStream();
                  if (!res.destroyed) res.destroy();
                  if (!req.destroyed) req.destroy();
                  try {
                    controller.error(makeAbortError());
                  } catch {
                    // Controller already closed/errored.
                  }
                };
                if (disposed || signal?.aborted) {
                  finishAbort();
                  return;
                }
                if (signal) {
                  streamAbortSubscription = addAbortListener(signal, () => finishAbort());
                }

                res.on("data", (chunk: Buffer | string) => {
                  if (streamClosed) return;
                  const bytes =
                    typeof chunk === "string"
                      ? new TextEncoder().encode(chunk)
                      : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                  const prevReceived = receivedBytes;
                  receivedBytes += bytes.byteLength;
                  if (maxResponseBytes !== undefined && receivedBytes > maxResponseBytes) {
                    const remaining = maxResponseBytes - prevReceived;
                    const oversizeErr = new ResponseTooLargeError(maxResponseBytes, receivedBytes);
                    streamClosed = true;
                    gateHooks?.onResponseTooLarge?.();
                    cleanupStream();
                    if (!res.destroyed) res.destroy();
                    if (!req.destroyed) req.destroy();
                    // R22-01 (A1 #1 & A2 #2): Never drop in-bounds bytes (or already-queued chunks)
                    // when a chunk crosses `maxResponseBytes`; deliver the exact in-bounds prefix
                    // to downstream SSE validation first, then surface `ResponseTooLargeError` once
                    // the queue drains so settlement is invariant to TCP/HTTP chunk boundaries.
                    if (remaining > 0) {
                      pendingOversizeErr = oversizeErr;
                      try {
                        controller.enqueue(bytes.subarray(0, remaining));
                      } catch {
                        pendingOversizeErr = null;
                      }
                      return;
                    }
                    if ((controller.desiredSize ?? 1) <= 0) {
                      pendingOversizeErr = oversizeErr;
                      return;
                    }
                    try {
                      controller.error(oversizeErr);
                    } catch {
                      // Controller already closed/errored.
                    }
                    return;
                  }
                  try {
                    controller.enqueue(bytes);
                  } catch {
                    // Consumer cancelled stream.
                    return;
                  }
                  // R19-04 (Auditor 2 #2): Apply backpressure to the Node IncomingMessage whenever
                  // the ReadableStream queue reaches its highWaterMark so slow consumers never
                  // buffer unbounded response chunks in host memory.
                  if ((controller.desiredSize ?? 1) <= 0 && !res.isPaused()) {
                    res.pause();
                  }
                });
                res.once("end", () => {
                  if (streamClosed) return;
                  streamClosed = true;
                  cleanupStream();
                  try {
                    controller.close();
                  } catch {
                    // Already closed.
                  }
                });
                res.on("error", (err) => {
                  if (streamClosed) return;
                  streamClosed = true;
                  cleanupStream();
                  try {
                    controller.error(err);
                  } catch {
                    // Already closed.
                  }
                });
                res.once("close", () => {
                  if (streamClosed) return;
                  streamClosed = true;
                  cleanupStream();
                  if (!res.complete) {
                    try {
                      controller.error(disposed || signal?.aborted ? makeAbortError() : new Error("premature_close"));
                    } catch {
                      // Already closed.
                    }
                  } else {
                    try {
                      controller.close();
                    } catch {
                      // Already closed.
                    }
                  }
                });
              },
              pull(controller) {
                if (pendingOversizeErr !== null && (controller.desiredSize ?? 1) > 0) {
                  const err = pendingOversizeErr;
                  pendingOversizeErr = null;
                  try {
                    controller.error(err);
                  } catch {
                    // Controller already closed/errored.
                  }
                  return;
                }
                if (!streamClosed && !res.destroyed && res.isPaused()) {
                  res.resume();
                }
              },
              cancel() {
                pendingOversizeErr = null;
                streamClosed = true;
                cleanupStream();
                if (!res.destroyed) res.destroy();
                if (!req.destroyed) req.destroy();
              },
            });

            resolve(new Response(readable, { status, headers: respHeaders }));
          } catch (err) {
            detachAbort();
            if (!res.destroyed) res.destroy();
            if (!req.destroyed) req.destroy();
            reject(err);
          }
        },
      );

      reqRef = req;
      activeRequests.add(req);
      req.once("close", () => {
        detachSocketReady();
        activeRequests.delete(req);
      });

      req.on("error", (err: NodeJS.ErrnoException) => {
        detachSocketReady();
        detachAbort();
        if (settled) return;
        settled = true;
        if (disposed || signal?.aborted) {
          reject(makeAbortError());
          return;
        }
        const code = typeof err.code === "string" ? err.code.toUpperCase() : "";
        if (!connected && PRE_SEND_ERRNO_CODES.has(code)) {
          const syscall = typeof err.syscall === "string" ? err.syscall.toLowerCase() : "connect";
          reject(new PreSendConnectError(code, syscall, err));
          return;
        }
        reject(err);
      });

      // R7-02 / R8-02 / R16-03 / R17-01: Defer writing HTTP headers/body until socket is
      // assigned & ready (connected / TLS handshake completed), run the async/sync credential &
      // payload secret re-verification gate (`beforeWrite`), then execute the synchronous atomic
      // `authorizeBeforeWrite` gate (abort, fail-closed clock/deadline, sync credential/version
      // confirmation, circuit-breaker slot claim & usage commit) immediately before writing the
      // first HTTP byte with zero yields in between.
      let verifyingBeforeWrite = false;
      let beforeWriteCompleted = false;
      const failBeforeWrite = (gateErr: unknown): void => {
        rollbackBeforeFlushOnce();
        notifyTransportPhase();
        if (settled || flushed) return;
        settled = true;
        detachSocketReady();
        detachAbort();
        const errObj = gateErr instanceof Error ? gateErr : new Error(String(gateErr));
        if (!req.destroyed) req.destroy(errObj);
        reject(gateErr);
      };

      const finalizeWriteAfterVerification = (): void => {
        if (settled || flushed) return;
        if (disposed || signal?.aborted) {
          failBeforeWrite(makeAbortError());
          return;
        }
        if (gateHooks?.beforeWrite && !beforeWriteCompleted) {
          failBeforeWrite(new Error("pre_write_verification_incomplete"));
          return;
        }
        if (gateHooks?.authorizeBeforeWrite) {
          try {
            gateHooks.authorizeBeforeWrite();
          } catch (gateErr) {
            failBeforeWrite(gateErr);
            return;
          }
        }
        // R18-02 (Auditor 1 #2): Re-check abort & monotonic deadline as the very last synchronous
        // step after credential verification and immediately before req.end() writes HTTP bytes.
        if (settled || disposed || signal?.aborted) {
          failBeforeWrite(makeAbortError());
          return;
        }
        if (gateHooks?.finalCommitCheck) {
          try {
            gateHooks.finalCommitCheck();
          } catch (gateErr) {
            failBeforeWrite(gateErr);
            return;
          }
        }
        if (settled || disposed || signal?.aborted) {
          failBeforeWrite(makeAbortError());
          return;
        }
        // R49-03 / R50-01: the final secret read can burn the 1s/5s host reserve while the
        // injected clock still returns a stale timestamp. Prefer the live getter so a
        // deadline tightened during authorizeWrite is visible here. Reject before req.end()
        // so the pre-charge and half-open probe slot roll back with zero bytes.
        const latestHostCutoff =
          typeof gateHooks?.getLatestSendHostDeadlineMs === "function"
            ? gateHooks.getLatestSendHostDeadlineMs()
            : gateHooks?.latestSendHostDeadlineMs;
        if (
          typeof latestHostCutoff === "number" &&
          Number.isFinite(latestHostCutoff) &&
          !(performance.now() < latestHostCutoff)
        ) {
          failBeforeWrite(new PreSendDeadlineError());
          return;
        }
        flushed = true;
        connected = true;
        inLocalPreWriteGate = false;
        notifyTransportPhase();
        if (bodyBuf !== undefined) {
          req.end(bodyBuf);
        } else {
          req.end();
        }
      };

      const flushOrAbortOnReady = (): void => {
        if (settled || flushed || verifyingBeforeWrite) return;
        inLocalPreWriteGate = true;
        notifyTransportPhase();
        if (disposed || signal?.aborted) {
          failBeforeWrite(makeAbortError());
          return;
        }
        if (gateHooks?.preCheck) {
          try {
            gateHooks.preCheck();
          } catch (gateErr) {
            failBeforeWrite(gateErr);
            return;
          }
        }
        if (gateHooks?.beforeWrite) {
          verifyingBeforeWrite = true;
          let maybePromise: void | Promise<void>;
          try {
            maybePromise = gateHooks.beforeWrite({
              method,
              url: parsedUrl.toString(),
              headers: nodeHeaders,
              bodyText: bodyBuf !== undefined ? bodyBuf.toString("utf8") : undefined,
            });
          } catch (gateErr) {
            failBeforeWrite(gateErr);
            return;
          }
          if (maybePromise && typeof (maybePromise as Promise<void>).then === "function") {
            void (maybePromise as Promise<void>).then(
              () => {
                beforeWriteCompleted = true;
                finalizeWriteAfterVerification();
              },
              (gateErr) => failBeforeWrite(gateErr),
            );
            return;
          }
          beforeWriteCompleted = true;
        }
        finalizeWriteAfterVerification();
      };

      const onSocket = (socket: Socket): void => {
        if (socketAssigned) return;
        socketAssigned = true;
        if (disposed) {
          if (!socket.destroyed) socket.destroy();
          if (!settled) {
            settled = true;
            detachAbort();
            reject(makeAbortError());
          }
          return;
        }
        // R5-08d (A2-Imp3): Bind close cleanup at most once per keep-alive socket to avoid listener leaks.
        if (!trackedSockets.has(socket)) {
          trackedSockets.add(socket);
          socket.once("close", () => {
            trackedSockets.delete(socket);
          });
        }
        if (readySockets.has(socket)) {
          flushOrAbortOnReady();
          return;
        }
        const tlsSock = socket as Socket & {
          encrypted?: boolean;
          _secureEstablished?: boolean;
        };
        if (isHttps && tlsSock.encrypted === true && tlsSock._secureEstablished !== true) {
          boundSocket = socket;
          boundReadyEvent = "secureConnect";
          onSocketReady = () => {
            detachSocketReady();
            readySockets.add(socket);
            flushOrAbortOnReady();
          };
          socket.once("secureConnect", onSocketReady);
        } else if (socket.connecting) {
          boundSocket = socket;
          boundReadyEvent = "connect";
          onSocketReady = () => {
            detachSocketReady();
            readySockets.add(socket);
            flushOrAbortOnReady();
          };
          socket.once("connect", onSocketReady);
        } else {
          readySockets.add(socket);
          flushOrAbortOnReady();
        }
      };

      req.on("socket", onSocket);
      if (req.socket) {
        onSocket(req.socket);
      }
    });
  };

  const ownedFetch: typeof globalThis.fetch = (input, init) => executeFetch(input, init);

  return {
    fetch: ownedFetch,
    fetchWithDeadline: (input, init, isDeadlineExpired) => {
      if (!isDeadlineExpired) {
        return executeFetch(input, init);
      }
      const checkDeadline = (): void => {
        if (isDeadlineExpired()) throw new PreSendDeadlineError();
      };
      return executeFetch(input, init, {
        preCheck: checkDeadline,
        authorizeBeforeWrite: checkDeadline,
      });
    },
    fetchWithPreWriteGate: (input, init, gateHooks) => executeFetch(input, init, gateHooks),
    isDisposed: () => disposed,
    onDispose: (listener) => {
      if (disposed) {
        try {
          listener();
        } catch {
          // Listener cleanup must not throw.
        }
        return;
      }
      disposeListeners.add(listener);
    },
    dispose(): Promise<void> {
      if (disposePromise !== null) return disposePromise;
      disposed = true;
      disposePromise = (async () => {
        const listeners = [...disposeListeners];
        disposeListeners.clear();
        for (const listener of listeners) {
          try {
            listener();
          } catch {
            // Listener cleanup must not abort transport teardown.
          }
        }
        const abortErr = makeAbortError();
        const socketsToClose = new Set<Socket>(trackedSockets);
        if (httpAgent !== null) collectAgentSockets(httpAgent, socketsToClose);
        if (httpsAgent !== null) collectAgentSockets(httpsAgent, socketsToClose);

        for (const req of [...activeRequests]) {
          if (!req.destroyed) req.destroy(abortErr);
        }
        activeRequests.clear();

        if (httpAgent !== null) {
          httpAgent.destroy();
          httpAgent = null;
        }
        if (httpsAgent !== null) {
          httpsAgent.destroy();
          httpsAgent = null;
        }

        const waitPromises: Promise<void>[] = [];
        for (const sock of socketsToClose) {
          if (sock.closed) continue;
          waitPromises.push(
            new Promise<void>((resolve) => {
              if (sock.closed) {
                resolve();
                return;
              }
              const timer = setTimeout(() => {
                sock.off("close", onClose);
                resolve();
              }, 300);
              const onClose = (): void => {
                clearTimeout(timer);
                resolve();
              };
              sock.once("close", onClose);
            }),
          );
          if (!sock.destroyed) sock.destroy();
        }

        if (waitPromises.length > 0) {
          await Promise.all(waitPromises);
        }
        trackedSockets.clear();
      })();
      return disposePromise;
    },
  };
}
