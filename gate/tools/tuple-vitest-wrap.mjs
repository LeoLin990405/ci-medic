// Runner-owned Vitest surface. An excluded suite is not collected, so its
// factory, hooks, and cases never run. A nested case keeps its own identity.
import * as vitest from "vitest";
import { isScenarioCase } from "../driver/scenario.mjs";

function rows() {
  try {
    const parsed = JSON.parse(process.env.GATE_EXCLUDE_TUPLES ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function suiteExcluded(title) {
  return rows().some((row) => {
    if (!row || typeof row !== "object") return false;
    if (typeof row.scenario === "string") return isScenarioCase(row.scenario, title, []) || title === row.scenario;
    return false;
  });
}

function caseExcluded(title) {
  return rows().some((row) => {
    if (!row || typeof row !== "object") return false;
    if (typeof row.scenario === "string") return isScenarioCase(row.scenario, title, []);
    if (typeof row.title !== "string") return false;
    const want = Array.isArray(row.ancestors) ? row.ancestors.map(String) : [];
    return want.length === 0 && row.title === title;
  });
}

function inert() {
  const fn = () => inert();
  fn.skip = fn;
  fn.only = fn;
  fn.todo = fn;
  fn.concurrent = fn;
  fn.each = () => fn;
  fn.for = () => fn;
  return fn;
}

function guard(original, excluded) {
  const wrapped = function (name, ...rest) {
    if (typeof name === "string" && excluded(name)) return inert();
    return original.call(this, name, ...rest);
  };
  for (const key of Object.keys(original)) {
    const value = original[key];
    if (typeof value === "function") wrapped[key] = value.bind(original);
  }
  return wrapped;
}

export const describe = guard(vitest.describe, suiteExcluded);
export const suite = guard(vitest.suite, suiteExcluded);
export const it = guard(vitest.it, caseExcluded);
export const test = guard(vitest.test, caseExcluded);
export const expect = vitest.expect;
export const beforeAll = vitest.beforeAll;
export const beforeEach = vitest.beforeEach;
export const afterAll = vitest.afterAll;
export const afterEach = vitest.afterEach;
export const vi = vitest.vi;
export const assert = vitest.assert;
export const onTestFinished = vitest.onTestFinished;
export const onTestFailed = vitest.onTestFailed;
export default { ...vitest, describe, suite, it, test };
