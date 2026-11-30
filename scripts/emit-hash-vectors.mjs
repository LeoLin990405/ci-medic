// Writes contracts/testing/hash-vectors.v1.json and registers it, plus hash-chain.md, in LOCK.json.
// The emitter keeps a literal -0. JSON.stringify would turn that into 0.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

function sha256hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function jcs(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("jcs: non-finite number");
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error("jcs: unsafe integer");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => jcs(item)).join(",")}]`;
  if (typeof value === "object") {
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) throw new Error("jcs: undefined value");
      parts.push(`${JSON.stringify(key)}:${jcs(value[key])}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`jcs: unsupported ${typeof value}`);
}

function payloadSha256(payload) {
  return sha256hex(jcs(payload));
}

function genesisHash(goalId) {
  return sha256hex(`genesis:${goalId}`);
}

function eventHash(envelope) {
  const header = {};
  for (const key of Object.keys(envelope)) {
    if (key === "hash" || key === "payload") continue;
    header[key] = envelope[key];
  }
  const prev = typeof envelope.prev_hash === "string" ? envelope.prev_hash : "";
  return sha256hex(prev + jcs(header));
}

function emit(value) {
  if (Object.is(value, -0)) return "-0";
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => emit(item)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).map((key) => `${JSON.stringify(key)}:${emit(value[key])}`).join(",")}}`;
  }
  throw new Error("emit: unsupported");
}

function chain(goalId, payloads) {
  const genesis = genesisHash(goalId);
  let prev = genesis;
  const events = payloads.map((payload, index) => {
    const payloadHash = payloadSha256(payload);
    const envelope = {
      goal_id: goalId,
      goal_seq: index + 1,
      type: "goal.received",
      v: 1,
      payload,
      payload_sha256: payloadHash,
      prev_hash: prev,
    };
    const hash = eventHash(envelope);
    prev = hash;
    return { ...envelope, hash };
  });
  return { goal_id: goalId, genesis_hash: genesis, events };
}

const doc = {
  goals: [
    chain("g_01JD00000000000000000000G1", [
      { 価格: "円", neg: -0, tenth: 0.1, max: 9007199254740991, min: -9007199254740991 },
      { b: 1, a: "x" },
      { items: [0, 1, "two"] },
    ]),
    chain("g_01JD00000000000000000000G2", [
      { note: "second goal" },
      { n: 2, ok: true },
      { list: ["a", "b"] },
    ]),
    chain("g_01JD00000000000000000000G3", [
      { note: "third goal" },
      { n: 3, ok: false },
      { nested: { k: "v" } },
    ]),
  ],
};

const vectorsPath = join(REPO, "contracts/testing/hash-vectors.v1.json");
const chainPath = join(REPO, "contracts/hash-chain.md");
writeFileSync(vectorsPath, `${emit(doc)}\n`);

const lockPath = join(REPO, "contracts/LOCK.json");
const lock = JSON.parse(readFileSync(lockPath, "utf8"));
for (const rel of ["contracts/hash-chain.md", "contracts/testing/hash-vectors.v1.json"]) {
  lock[rel] = sha256hex(readFileSync(join(REPO, rel)));
}
const sorted = Object.fromEntries(Object.keys(lock).sort().map((key) => [key, lock[key]]));
writeFileSync(lockPath, `${JSON.stringify(sorted, null, 2)}\n`);
process.stdout.write(`hash vectors ${lock["contracts/testing/hash-vectors.v1.json"]}\n`);
process.stdout.write(`hash-chain.md ${lock["contracts/hash-chain.md"]}\n`);
