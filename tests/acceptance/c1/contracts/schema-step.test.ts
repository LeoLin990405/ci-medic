// C1-CON-11 (specs/contracts-v1.md): the gate's `schema` step on scratch candidates.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { requireFile, useTmpDirs } from "../../../helpers/repo.js";
import { GATE_CASE_TIMEOUT_MS, gateSandbox, requireDriver } from "../../../helpers/gate.js";
import { sha256hex } from "../../../helpers/jcs.js";
import { deref, jsonBodySchema, operations, responseSchema, yamlLib } from "../../../helpers/openapi.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const tmp = useTmpDirs();
const CON11A = "C1-CON-11a versioning and compatibility rules";
const LOCK = "contracts/LOCK.json";
const EXITED_V1 = "contracts/events/worker.exited.v1.schema.json";
const EXITED_V2 = "contracts/events/worker.exited.v2.schema.json";
const OPENAPI = "contracts/openapi/v1.yaml";

const fileSha = (repo: string, rel: string) => sha256hex(readFileSync(join(repo, rel)));
const readJson = (repo: string, rel: string) => JSON.parse(readFileSync(join(repo, rel), "utf8"));
const writeJson = (repo: string, rel: string, v: unknown) => writeFileSync(join(repo, rel), `${JSON.stringify(v, null, 2)}\n`);

/** Rewrites `rel` with `next` and replaces its old sha256 with the new one wherever LOCK.json mentions it. */
function editAndRelock(repo: string, rel: string, next: string): void {
  const before = fileSha(repo, rel);
  writeFileSync(join(repo, rel), next);
  const lockText = readFileSync(join(repo, LOCK), "utf8");
  expect(lockText, `${LOCK} records ${rel}`).toContain(before);
  writeFileSync(join(repo, LOCK), lockText.split(before).join(fileSha(repo, rel)));
}

const isEntry = (x: Any, sha: string) => x && typeof x === "object" && !Array.isArray(x) && Object.values(x).includes(sha);
/** Removes the LOCK.json entry (map key or array element) that records `sha`. */
function dropLockEntry(node: Any, sha: string): Any {
  if (Array.isArray(node)) return node.filter((x) => !isEntry(x, sha)).map((x) => dropLockEntry(x, sha));
  if (node && typeof node === "object") {
    for (const k of Object.keys(node)) {
      if (node[k] === sha || isEntry(node[k], sha)) delete node[k];
      else node[k] = dropLockEntry(node[k], sha);
    }
  }
  return node;
}
/** Adds a LOCK.json entry for v2 shaped like v1's entry. */
function addLockEntryLike(node: Any, v1Sha: string, v2Sha: string): Any {
  const swap = (x: Any) => JSON.parse(JSON.stringify(x).split(v1Sha).join(v2Sha).split("worker.exited.v1").join("worker.exited.v2"));
  if (Array.isArray(node)) {
    const extra = node.filter((x) => isEntry(x, v1Sha)).map(swap);
    return [...node.map((x) => addLockEntryLike(x, v1Sha, v2Sha)), ...extra];
  }
  if (node && typeof node === "object") {
    for (const k of Object.keys(node)) {
      if (node[k] === v1Sha) node[k.split("worker.exited.v1").join("worker.exited.v2")] = v2Sha;
      else node[k] = addLockEntryLike(node[k], v1Sha, v2Sha);
    }
  }
  return node;
}

function runSchema(label: string, mutate: (repo: string) => void) {
  requireDriver();
  const box = gateSandbox(tmp(`con11-${label}`), { linkNodeModules: true });
  const sha = box.candidate(mutate, `schema probe: ${label}`);
  const r = box.driver(["schema", "--repo", box.repo, "--sha", sha]);
  return { ...r, output: `${r.stdout}\n${r.stderr}`, box, sha };
}

function expectFail(r: { code: number | null; output: string }, text: string) {
  expect(r.code, r.output.slice(0, 2000)).not.toBe(0);
  expect(r.output).toContain(text);
}
function expectPass(r: { code: number | null; output: string }) {
  expect(r.code, r.output.slice(0, 4000)).toBe(0);
}

it(`Scenario: ${CON11A} [keyword]`, () => {
  const r = runSchema("keyword", (repo) => {
    const s = readJson(repo, "contracts/enums.schema.json");
    s.if = { type: "object" };
    s.then = {};
    writeJson(repo, "contracts/enums.schema.json", s);
  });
  expectFail(r, "keyword not allowed: if");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${CON11A} [no-limit]`, () => {
  const r = runSchema("no-limit", (repo) => {
    const s = readJson(repo, "contracts/enums.schema.json");
    s.$defs = { ...(s.$defs ?? {}), probe_text: { type: "string", "x-text": true } };
    writeJson(repo, "contracts/enums.schema.json", s);
  });
  expectFail(r, "x-max-bytes required");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${CON11A} [generated]`, () => {
  const rel = "src/shared-kernel/contracts/generated/decision.ts";
  requireFile(rel);
  const r = runSchema("generated", (repo) => {
    const text = readFileSync(join(repo, rel), "utf8");
    expect(text).toContain("reason");
    writeFileSync(join(repo, rel), text.replace("reason", "reasonRenamed"));
  });
  expectFail(r, "decision.ts");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${CON11A} [locked-edit]`, () => {
  const edit = (repo: string) => `${readFileSync(join(repo, EXITED_V1), "utf8").trimEnd()}\n\n`;
  expectFail(runSchema("locked-edit-1", (repo) => writeFileSync(join(repo, EXITED_V1), edit(repo))), "locked schema changed");
  expectFail(runSchema("locked-edit-2", (repo) => editAndRelock(repo, EXITED_V1, edit(repo))), "locked schema changed");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${CON11A} [locked-remove]`, () => {
  const r = runSchema("locked-remove", (repo) => {
    const sha = fileSha(repo, EXITED_V1);
    rmSync(join(repo, EXITED_V1));
    writeJson(repo, LOCK, dropLockEntry(readJson(repo, LOCK), sha));
    expect(readFileSync(join(repo, LOCK), "utf8")).not.toContain(sha);
  });
  expectFail(r, "locked schema removed");
}, GATE_CASE_TIMEOUT_MS);

const v2Text = (repo: string) => readFileSync(join(repo, EXITED_V1), "utf8").split("worker.exited.v1").join("worker.exited.v2");

it(`Scenario: ${CON11A} [missing-lock]`, () => {
  const r = runSchema("missing-lock", (repo) => writeFileSync(join(repo, EXITED_V2), v2Text(repo)));
  expectFail(r, "missing lock entry");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${CON11A} [new-version]`, () => {
  const r = runSchema("new-version", (repo) => {
    writeFileSync(join(repo, EXITED_V2), v2Text(repo));
    writeJson(repo, LOCK, addLockEntryLike(readJson(repo, LOCK), fileSha(repo, EXITED_V1), fileSha(repo, EXITED_V2)));
    expect(existsSync(join(repo, EXITED_V1))).toBe(true);
  });
  expectPass(r);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${CON11A} [enum-remove]`, () => {
  const r = runSchema("enum-remove", (repo) => {
    const s = readJson(repo, "contracts/enums.schema.json");
    const def = s.$defs?.stop_reason;
    expect(def?.enum, "enums.schema.json#/$defs/stop_reason.enum").toContain("bad_input");
    def.enum = def.enum.filter((v: string) => v !== "bad_input");
    writeJson(repo, "contracts/enums.schema.json", s);
  });
  expectFail(r, "enum value removed: stop_reason.bad_input");
}, GATE_CASE_TIMEOUT_MS);

// ---------- OpenAPI rows: each edit also updates LOCK.json, so only the compatibility rule decides ----------
async function openapiRun(label: string, edit: (doc: Any) => void) {
  requireDriver();
  const yaml = await yamlLib();
  return runSchema(label, (repo) => {
    const doc = yaml.parse(readFileSync(join(repo, OPENAPI), "utf8"));
    edit(doc);
    editAndRelock(repo, OPENAPI, yaml.stringify(doc));
  });
}
const op = (doc: Any, method: string, path: string) => operations(doc).find((o) => o.method === method && o.path === path)?.op;

it(`Scenario: ${CON11A} [openapi-optional]`, async () => {
  const r = await openapiRun("oa-optional", (doc) => {
    const schema = jsonBodySchema(doc, op(doc, "POST", "/v1/goals"));
    schema.properties = { ...(schema.properties ?? {}), probe_note: { type: "string", maxLength: 10 } };
  });
  expectPass(r);
  // v5 (#11): OpenAPI is not byte-frozen, so the same candidate also passes `closed-surface`.
  const cs = r.box.driver(["closed-surface", "--repo", r.box.repo, "--sha", r.sha], { quick: true });
  expect(cs.code, `${cs.stdout}\n${cs.stderr}`.slice(0, 2000)).toBe(0);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${CON11A} [openapi-required]`, async () => {
  const field = await openapiRun("oa-required-field", (doc) => {
    const schema = jsonBodySchema(doc, op(doc, "POST", "/v1/goals"));
    schema.properties = { ...(schema.properties ?? {}), probe_note: { type: "string", maxLength: 10 } };
    schema.required = [...(schema.required ?? []), "probe_note"];
  });
  expectFail(field, "openapi breaking change");
  const header = await openapiRun("oa-required-header", (doc) => {
    const o = op(doc, "GET", "/v1/goals/{id}");
    o.parameters = [...(o.parameters ?? []), { in: "header", name: "X-Probe", required: true, schema: { type: "string" } }];
  });
  expectFail(header, "openapi breaking change");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${CON11A} [openapi-narrow]`, async () => {
  const r = await openapiRun("oa-narrow", (doc) => {
    const seen = new Set<Any>();
    const findEnum = (node: Any): Any => {
      const n = deref(doc, node);
      if (!n || typeof n !== "object" || seen.has(n)) return undefined;
      seen.add(n);
      if (Array.isArray(n.enum) && n.enum.length >= 2) return n;
      for (const v of Object.values(n)) {
        const hit = findEnum(v);
        if (hit) return hit;
      }
      return undefined;
    };
    const target = findEnum(responseSchema(doc, op(doc, "GET", "/v1/goals/{id}"), "200"));
    expect(target, "GET /v1/goals/{id} 200 has an enum field").toBeTruthy();
    target.enum = target.enum.slice(0, -1);
  });
  expectFail(r, "openapi breaking change");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${CON11A} [openapi-role]`, async () => {
  // v6 (#6): the same-version exception covers only N7; a role change or a new response code needs a new version,
  // and `closed-surface` fails on the same candidate.
  const edits: Array<[string, (doc: Any) => void]> = [
    ["oa-role", (doc) => {
      const o = op(doc, "POST", "/v1/kill");
      expect(o["x-min-role"]).toBe("admin");
      o["x-min-role"] = "operator";
    }],
    ["oa-new-code", (doc) => {
      const o = op(doc, "GET", "/v1/goals/{id}");
      o.responses = { ...o.responses, "418": { description: "probe", headers: o.responses["200"]?.headers } };
    }],
  ];
  for (const [label, edit] of edits) {
    const r = await openapiRun(label, edit);
    expectFail(r, "openapi change requires new version");
    const cs = r.box.driver(["closed-surface", "--repo", r.box.repo, "--sha", r.sha], { quick: true });
    expect(cs.code, `${label}: closed-surface must fail`).not.toBe(0);
  }
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${CON11A} [openapi-remove]`, async () => {
  const r = await openapiRun("oa-remove", (doc) => {
    const schema = responseSchema(doc, op(doc, "GET", "/v1/goals/{id}/trace"), "200");
    expect(schema?.properties?.chain, "trace 200 declares chain").toBeTruthy();
    delete schema.properties.chain;
    if (Array.isArray(schema.required)) schema.required = schema.required.filter((x: string) => x !== "chain");
  });
  expectFail(r, "openapi breaking change");
}, GATE_CASE_TIMEOUT_MS);
