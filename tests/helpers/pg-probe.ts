// Source of a candidate contract test (written into scratch candidates only, as `.test.mjs`) that talks
// to the per-run Postgres over GATE_DATABASE_URL with a minimal wire-protocol client: C1 ships no
// Postgres client dependency. It creates the same-named database `c1_probe`, inserts its own random
// marker, waits, and prints how many own and foreign markers it can see (C1-GATE-07a [concurrent]).

export const PG_PROBE_TEST = String.raw`import { it, expect } from "vitest";
import net from "node:net";
import crypto from "node:crypto";

function connect(url) {
  const sock = net.connect({ host: url.hostname, port: Number(url.port || 5432) });
  let buf = Buffer.alloc(0);
  const waiters = [];
  sock.on("data", (d) => { buf = Buffer.concat([buf, d]); pump(); });
  const pump = () => {
    while (waiters.length && buf.length >= 5) {
      const len = buf.readInt32BE(1);
      if (buf.length < len + 1) return;
      const msg = { type: String.fromCharCode(buf[0]), body: buf.subarray(5, len + 1) };
      buf = buf.subarray(len + 1);
      waiters.shift()(msg);
    }
  };
  const next = () => new Promise((resolve) => { waiters.push(resolve); pump(); });
  const send = (type, body) => {
    const head = Buffer.alloc(type ? 5 : 4);
    if (type) { head.write(type, 0); head.writeInt32BE(body.length + 4, 1); } else head.writeInt32BE(body.length + 4, 0);
    sock.write(Buffer.concat([head, body]));
  };
  return new Promise((resolve, reject) => { sock.once("connect", () => resolve({ sock, next, send })); sock.once("error", reject); });
}

const cstr = (s) => Buffer.from(s + "\0", "utf8");
const hmac = (k, s) => crypto.createHmac("sha256", k).update(s).digest();

async function session(urlText) {
  const url = new URL(urlText);
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const db = url.pathname.replace(/^\//, "") || user;
  const c = await connect(url);
  const startup = Buffer.concat([Buffer.from([0, 3, 0, 0]), cstr("user"), cstr(user), cstr("database"), cstr(db), Buffer.from([0])]);
  c.send("", startup);
  let clientFirstBare = "";
  let nonce = "";
  for (;;) {
    const m = await c.next();
    if (m.type === "E") throw new Error("pg error: " + m.body.toString("utf8").replace(/\0/g, " "));
    if (m.type === "Z") break;
    if (m.type !== "R") continue;
    const code = m.body.readInt32BE(0);
    if (code === 3) c.send("p", cstr(password));
    else if (code === 5) {
      const inner = crypto.createHash("md5").update(password + user).digest("hex");
      c.send("p", cstr("md5" + crypto.createHash("md5").update(Buffer.concat([Buffer.from(inner), m.body.subarray(4, 8)])).digest("hex")));
    } else if (code === 10) {
      nonce = crypto.randomBytes(18).toString("base64");
      clientFirstBare = "n=,r=" + nonce;
      const first = Buffer.from("n,," + clientFirstBare);
      const len = Buffer.alloc(4); len.writeInt32BE(first.length);
      c.send("p", Buffer.concat([cstr("SCRAM-SHA-256"), len, first]));
    } else if (code === 11) {
      const serverFirst = m.body.subarray(4).toString("utf8");
      const attrs = Object.fromEntries(serverFirst.split(",").map((kv) => [kv[0], kv.slice(2)]));
      const salted = crypto.pbkdf2Sync(password, Buffer.from(attrs.s, "base64"), Number(attrs.i), 32, "sha256");
      const clientKey = hmac(salted, "Client Key");
      const storedKey = crypto.createHash("sha256").update(clientKey).digest();
      const finalNoProof = "c=biws,r=" + attrs.r;
      const sig = hmac(storedKey, clientFirstBare + "," + serverFirst + "," + finalNoProof);
      const proof = Buffer.from(clientKey.map((b, i) => b ^ sig[i]));
      c.send("p", Buffer.from(finalNoProof + ",p=" + proof.toString("base64")));
    }
  }
  return {
    async query(sql) {
      c.send("Q", cstr(sql));
      const rows = [];
      let error = null;
      for (;;) {
        const m = await c.next();
        if (m.type === "D") {
          const n = m.body.readInt16BE(0);
          let off = 2;
          const row = [];
          for (let i = 0; i < n; i++) {
            const len = m.body.readInt32BE(off); off += 4;
            row.push(len < 0 ? null : m.body.subarray(off, off + len).toString("utf8")); off += Math.max(len, 0);
          }
          rows.push(row);
        } else if (m.type === "E") error = new Error("pg error: " + m.body.toString("utf8").replace(/\0/g, " "));
        else if (m.type === "Z") break;
      }
      if (error) throw error;
      return rows;
    },
    close() { c.send("X", Buffer.alloc(0)); c.sock.end(); },
  };
}

it("per-run databases are invisible to each other", async () => {
  const base = process.env.GATE_DATABASE_URL ?? "";
  expect(base).toMatch(/^postgres/);
  const admin = await session(base);
  await admin.query("CREATE DATABASE c1_probe");
  admin.close();
  const url = new URL(base);
  url.pathname = "/c1_probe";
  const s = await session(url.toString());
  const marker = "m-" + crypto.randomBytes(8).toString("hex");
  await s.query("CREATE TABLE marker (v text)");
  await s.query("INSERT INTO marker VALUES ('" + marker + "')");
  await new Promise((r) => setTimeout(r, 15000));
  const rows = (await s.query("SELECT v FROM marker")).map((r) => r[0]);
  s.close();
  const own = rows.filter((v) => v === marker).length;
  console.log("DBPROBE own=" + own + " foreign=" + (rows.length - own) + " marker=" + marker);
  expect(own).toBe(1);
  expect(rows.length - own).toBe(0);
}, 60000);
`;
