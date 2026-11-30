// A minimal Postgres wire-protocol client (simple-query protocol only) for the C2 acceptance
// tests: owner/app sessions for inspection, tampering and privilege checks. C2 adds the `pg`
// dependency for the product; the tests stay independent of it (same approach as
// tests/helpers/pg-probe.ts). Errors carry the SQLSTATE as `code`.
import net from "node:net";
import crypto from "node:crypto";

export class PgError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly severity: string,
  ) {
    super(message);
    this.name = "PgError";
  }
}

export type Row = Record<string, string | null>;
export interface QueryResult {
  rows: Row[];
  command: string;
}

interface Msg {
  type: string;
  body: Buffer;
}

const cstr = (s: string) => Buffer.from(`${s}\0`, "utf8");
const hmac = (k: Buffer, s: string) => crypto.createHmac("sha256", k).update(s).digest();

function errorFields(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let off = 0;
  while (off < body.length && body[off] !== 0) {
    const key = String.fromCharCode(body[off] as number);
    const end = body.indexOf(0, off + 1);
    out[key] = body.subarray(off + 1, end).toString("utf8");
    off = end + 1;
  }
  return out;
}

function toError(body: Buffer): PgError {
  const f = errorFields(body);
  return new PgError(`pg error ${f.C ?? "?"}: ${f.M ?? ""}`, f.C ?? "", f.S ?? "");
}

export interface PgSession {
  /** Runs one simple query (may contain several statements); returns the last result set. */
  query(sql: string): Promise<QueryResult>;
  /** First column of the first row, or null. */
  scalar(sql: string): Promise<string | null>;
  pid: number;
  close(): void;
  closed: boolean;
}

export async function pgConnect(urlText: string, opts: { applicationName?: string } = {}): Promise<PgSession> {
  const url = new URL(urlText);
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const database = decodeURIComponent(url.pathname.replace(/^\//, "")) || user;
  const sock = net.connect({ host: url.hostname || "127.0.0.1", port: Number(url.port || 5432) });
  let buf = Buffer.alloc(0);
  const waiters: Array<{ resolve: (m: Msg) => void; reject: (e: Error) => void }> = [];
  let ended: Error | null = null;
  const pump = () => {
    while (waiters.length && buf.length >= 5) {
      const len = buf.readInt32BE(1);
      if (buf.length < len + 1) return;
      const msg = { type: String.fromCharCode(buf[0] as number), body: buf.subarray(5, len + 1) };
      buf = buf.subarray(len + 1);
      waiters.shift()?.resolve(msg);
    }
    if (ended) for (const w of waiters.splice(0)) w.reject(ended);
  };
  sock.on("data", (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    pump();
  });
  const fail = (e: Error) => {
    ended = ended ?? e;
    pump();
  };
  sock.on("error", fail);
  sock.on("close", () => fail(new PgError("connection closed", "08006", "FATAL")));
  const next = () =>
    new Promise<Msg>((resolve, reject) => {
      waiters.push({ resolve, reject });
      pump();
    });
  const send = (type: string, body: Buffer) => {
    const head = Buffer.alloc(type ? 5 : 4);
    if (type) {
      head.write(type, 0);
      head.writeInt32BE(body.length + 4, 1);
    } else head.writeInt32BE(body.length + 4, 0);
    sock.write(Buffer.concat([head, body]));
  };
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", () => resolve());
    sock.once("error", reject);
  });
  const params = [cstr("user"), cstr(user), cstr("database"), cstr(database)];
  if (opts.applicationName) params.push(cstr("application_name"), cstr(opts.applicationName));
  send("", Buffer.concat([Buffer.from([0, 3, 0, 0]), ...params, Buffer.from([0])]));
  let clientFirstBare = "";
  let pid = 0;
  for (;;) {
    const m = await next();
    if (m.type === "E") throw toError(m.body);
    if (m.type === "K") pid = m.body.readInt32BE(0);
    if (m.type === "Z") break;
    if (m.type !== "R") continue;
    const code = m.body.readInt32BE(0);
    if (code === 3) send("p", cstr(password));
    else if (code === 5) {
      const inner = crypto.createHash("md5").update(password + user).digest("hex");
      const outer = crypto.createHash("md5").update(Buffer.concat([Buffer.from(inner), m.body.subarray(4, 8)])).digest("hex");
      send("p", cstr(`md5${outer}`));
    } else if (code === 10) {
      clientFirstBare = `n=,r=${crypto.randomBytes(18).toString("base64")}`;
      const first = Buffer.from(`n,,${clientFirstBare}`);
      const len = Buffer.alloc(4);
      len.writeInt32BE(first.length);
      send("p", Buffer.concat([cstr("SCRAM-SHA-256"), len, first]));
    } else if (code === 11) {
      const serverFirst = m.body.subarray(4).toString("utf8");
      const attrs = Object.fromEntries(serverFirst.split(",").map((kv) => [kv[0], kv.slice(2)])) as Record<string, string>;
      const salted = crypto.pbkdf2Sync(password, Buffer.from(attrs.s ?? "", "base64"), Number(attrs.i), 32, "sha256");
      const clientKey = hmac(salted, "Client Key");
      const storedKey = crypto.createHash("sha256").update(clientKey).digest();
      const finalNoProof = `c=biws,r=${attrs.r}`;
      const sig = hmac(storedKey, `${clientFirstBare},${serverFirst},${finalNoProof}`);
      const proof = Buffer.from(clientKey.map((b, i) => b ^ (sig[i] as number)));
      send("p", Buffer.from(`${finalNoProof},p=${proof.toString("base64")}`));
    }
  }
  let queue: Promise<unknown> = Promise.resolve();
  const session: PgSession = {
    pid,
    closed: false,
    query(sql: string) {
      const run = async (): Promise<QueryResult> => {
        send("Q", cstr(sql));
        let cols: string[] = [];
        let rows: Row[] = [];
        let command = "";
        let error: PgError | null = null;
        for (;;) {
          const m = await next();
          if (m.type === "T") {
            const n = m.body.readInt16BE(0);
            let off = 2;
            cols = [];
            rows = [];
            for (let i = 0; i < n; i++) {
              const end = m.body.indexOf(0, off);
              cols.push(m.body.subarray(off, end).toString("utf8"));
              off = end + 1 + 18;
            }
          } else if (m.type === "D") {
            const n = m.body.readInt16BE(0);
            let off = 2;
            const row: Row = {};
            for (let i = 0; i < n; i++) {
              const len = m.body.readInt32BE(off);
              off += 4;
              row[cols[i] ?? String(i)] = len < 0 ? null : m.body.subarray(off, off + len).toString("utf8");
              off += Math.max(len, 0);
            }
            rows.push(row);
          } else if (m.type === "C") command = m.body.subarray(0, m.body.length - 1).toString("utf8");
          else if (m.type === "E") error = toError(m.body);
          else if (m.type === "Z") break;
        }
        if (error) throw error;
        return { rows, command };
      };
      const p = queue.then(run, run);
      queue = p.catch(() => undefined);
      return p;
    },
    async scalar(sql: string) {
      const r = await session.query(sql);
      const first = r.rows[0];
      return first ? (Object.values(first)[0] ?? null) : null;
    },
    close() {
      if (session.closed) return;
      session.closed = true;
      try {
        send("X", Buffer.alloc(0));
      } catch {
        // already closed
      }
      sock.end();
    },
  };
  return session;
}

/** SQL string literal. */
export const lit = (v: string | number | boolean | null): string =>
  v === null ? "NULL" : typeof v === "string" ? `'${v.replace(/'/g, "''")}'` : String(v);

/** SQL identifier. */
export const ident = (v: string): string => `"${v.replace(/"/g, '""')}"`;
