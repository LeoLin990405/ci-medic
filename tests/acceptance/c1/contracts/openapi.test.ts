// C1-CON-12 (specs/contracts-v1.md)
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT, requireFile } from "../../../helpers/repo.js";
import { run } from "../../../helpers/proc.js";
import { sk } from "../../../helpers/sut.js";
import { deref, operations, yamlLib } from "../../../helpers/openapi.js";
import { aBudget, COMMIT_A } from "../../../helpers/builders.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// ---------- C1-CON-12a ----------
const CON12A = "C1-CON-12a OpenAPI declares roles, codes and headers";
const COMMON = ["400", "401", "403", "500", "503"];
const EXPECTED: Record<string, { role: string; codes: string[] }> = {
  "POST /v1/goals": { role: "operator", codes: ["201", "200", "409", "429", ...COMMON] },
  "GET /v1/goals/{id}": { role: "viewer", codes: ["200", "404", ...COMMON] },
  "GET /v1/goals/{id}/diagnostics": { role: "operator", codes: ["200", "404", ...COMMON] },
  "GET /v1/goals/{id}/events": { role: "viewer", codes: ["200", "404", ...COMMON] },
  "GET /v1/goals/{id}/stream": { role: "viewer", codes: ["200", "404", ...COMMON] },
  // v5 (#12): both kill endpoints add 409; /readyz adds 403 (Host header not loopback).
  "POST /v1/goals/{id}/kill": { role: "operator", codes: ["202", "404", "409", ...COMMON] },
  "POST /v1/kill": { role: "admin", codes: ["202", "409", ...COMMON] },
  "GET /v1/goals/{id}/trace": { role: "viewer", codes: ["200", "404", ...COMMON] },
  "GET /healthz": { role: "none", codes: ["200", "403"] },
  "GET /readyz": { role: "none", codes: ["200", "403", "503"] },
};

it(`Scenario: ${CON12A}`, async () => {
  const file = requireFile("contracts/openapi/v1.yaml");
  const text = readFileSync(file, "utf8");
  expect(text).not.toContain("/metrics");

  const redocly = join(REPO_ROOT, "node_modules/.bin/redocly");
  if (!existsSync(redocly)) throw new Error("missing module node_modules/.bin/redocly (pinned OpenAPI lint)");
  const lint = run(redocly, ["lint", "contracts/openapi/v1.yaml"], { cwd: REPO_ROOT, timeoutMs: 300_000 });
  expect(lint.code, `${lint.stdout}\n${lint.stderr}`.slice(0, 4000)).toBe(0);

  const doc = (await yamlLib()).parse(text);
  expect(String(doc.openapi)).toMatch(/^3\.1\./);
  const ops = operations(doc);
  expect(ops.map((o) => `${o.method} ${o.path}`).sort()).toEqual(Object.keys(EXPECTED).sort());
  for (const { method, path, op } of ops) {
    const key = `${method} ${path}`;
    const want = EXPECTED[key] as { role: string; codes: string[] };
    expect(op["x-min-role"], `${key} x-min-role`).toBe(want.role);
    expect(Object.keys(op.responses ?? {}).sort(), `${key} status codes`).toEqual([...want.codes].sort());
    for (const [code, res] of Object.entries(op.responses ?? {})) {
      const headers = Object.keys(deref(doc, res)?.headers ?? {}).map((h) => h.toLowerCase());
      expect(headers, `${key} ${code} declares X-Request-Id`).toContain("x-request-id");
    }
  }
  const post = ops.find((o) => o.method === "POST" && o.path === "/v1/goals")?.op as Any;
  const h429 = Object.keys(deref(doc, post.responses["429"])?.headers ?? {}).map((h) => h.toLowerCase());
  expect(h429, "429 carries Retry-After").toContain("retry-after");
});

// ---------- C1-CON-12b ----------
const CON12B = "C1-CON-12b API helper functions";
const baseBody = () => ({
  objective: "Make the failing CI pass again",
  target: { kind: "local-fixture", fixture: "shop", scenario: "off-by-one", base_commit: COMMIT_A, allowed_scope: ["src/**"] },
  acceptance: { command_id: "test" },
  trigger: "manual",
});

it(`Scenario: ${CON12B} [hash-defaults]`, async () => {
  const requestHash = await sk("requestHash");
  const without = baseBody();
  const withDefaults = { ...baseBody(), budget: aBudget() };
  expect(requestHash(without)).toMatch(/^[0-9a-f]{64}$/);
  expect(requestHash(without)).toBe(requestHash(baseBody()));
  expect(requestHash(without)).not.toBe(requestHash(withDefaults));
});

it(`Scenario: ${CON12B} [kill-id]`, async () => {
  const killId = await sk("killId");
  const a = killId("default", "abc12345");
  expect(killId("default", "abc12345")).toBe(a);
  expect(a).toMatch(/^kill-[0-9a-f]{32}$/);
  expect(killId("default", "abc12346")).not.toBe(a);
});

it(`Scenario: ${CON12B} [error-message]`, async () => {
  const safeErrorMessage = await sk("safeErrorMessage");
  const out = safeErrorMessage("bad_input", "/target/allowed_scope/0");
  const err = typeof out === "string" ? { code: "bad_input", message: out } : (out?.error ?? out);
  expect(err.code).toBe("bad_input");
  expect(typeof err.message).toBe("string");
  expect(err.message).toContain("/target/allowed_scope/0");
  expect(JSON.stringify(out)).not.toContain("../x");
  for (const k of Object.keys(err)) expect(["code", "message", "request_id", "kill_id"]).toContain(k);
});
