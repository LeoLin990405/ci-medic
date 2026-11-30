// Test-only HTTP helper: uses real 127.0.0.1:0 loopback TCP listening by default, and ONLY when
// bind fails with EPERM/EACCES (restricted audit sandboxes blocking loopback sockets) falls back
// transparently to an in-process `server.inject(...)`-backed fetch adapter preserving status,
// headers (including x-cimedic-db-now-ms, x-cimedic-instance-id, location), redirect:manual, and body.
import { createServer as createNetServer, type AddressInfo } from "node:net";
import type { ControlHttpServer, HttpFetchLike, HttpFetchResponseLike } from "../../../src/control/index.js";

function errorCodeOf(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return undefined;
}

export function isLoopbackBindPermError(err: unknown): boolean {
  const code = errorCodeOf(err);
  if (code === "EPERM" || code === "EACCES") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /listen\s+(?:EPERM|EACCES)/i.test(msg);
}

export async function tryAllocateLoopbackPort(): Promise<number | null> {
  const srv = createNetServer();
  try {
    await new Promise<void>((res, rej) => {
      srv.once("error", rej);
      srv.listen(0, "127.0.0.1", () => res());
    });
    const port = (srv.address() as AddressInfo).port;
    await new Promise<void>((res) => srv.close(() => res()));
    return port;
  } catch (err) {
    try {
      srv.close();
    } catch {
      // ignore
    }
    if (isLoopbackBindPermError(err)) return null;
    throw err;
  }
}

function makeHeadersAdapter(rawHeaders: Record<string, string | string[] | undefined>) {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    map.set(k.toLowerCase(), Array.isArray(v) ? v.join(", ") : String(v));
  }
  return {
    get(name: string): string | null {
      return map.get(name.toLowerCase()) ?? null;
    },
  };
}

export function createInjectFetch(
  routes: ReadonlyMap<string, ControlHttpServer>,
  fallback?: HttpFetchLike,
): HttpFetchLike {
  return async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: string }): Promise<HttpFetchResponseLike> => {
    const u = new URL(url);
    const origin = u.origin;
    const target = routes.get(origin);
    if (!target) {
      if (fallback) return fallback(url, init);
      throw new TypeError(`fetch failed: no route for ${origin}`);
    }
    if (init?.signal?.aborted) {
      const err = new Error("This operation was aborted");
      err.name = "AbortError";
      throw err;
    }
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers)) {
        headers[k.toLowerCase()] = v;
      }
    }
    const res = await target.inject({
      method: (init?.method ?? "GET").toUpperCase(),
      url: `${u.pathname}${u.search}`,
      headers,
      ...(typeof init?.body === "string" && init.body.length > 0 ? { body: init.body } : {}),
    });
    const textBody = res.text;
    const hdrAdapter = makeHeadersAdapter(res.headers);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: hdrAdapter,
      text: async () => textBody,
      json: async () => JSON.parse(textBody) as unknown,
    };
  };
}

export interface BoundTestControlServer {
  readonly baseUrl: string;
  readonly mode: "tcp" | "inject";
  readonly fetchImpl: HttpFetchLike;
  readonly close: () => Promise<void>;
}

/**
 * Listens on real `127.0.0.1:0` when allowed; falls back transparently to `server.inject(...)`
 * ONLY when `listen` fails with `EPERM`/`EACCES` (restricted audit sandboxes).
 */
export async function bindTestControlServer(
  server: ControlHttpServer,
  syntheticPort = 18787,
): Promise<BoundTestControlServer> {
  try {
    await server.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = server.address()!;
    const realFetch: HttpFetchLike = async (url, init) => {
      const res = await fetch(url, init as RequestInit);
      return {
        ok: res.ok,
        status: res.status,
        headers: { get: (name: string) => res.headers.get(name) },
        text: () => res.text(),
        json: () => res.json(),
      };
    };
    return {
      baseUrl,
      mode: "tcp",
      fetchImpl: realFetch,
      close: () => server.close(),
    };
  } catch (err) {
    if (!isLoopbackBindPermError(err)) throw err;
    const baseUrl = `http://127.0.0.1:${syntheticPort}`;
    const map = new Map<string, ControlHttpServer>([[baseUrl, server]]);
    return {
      baseUrl,
      mode: "inject",
      fetchImpl: createInjectFetch(map),
      close: () => server.close(),
    };
  }
}
