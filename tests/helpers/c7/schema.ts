// A small, independent JSON Schema (2020-12 subset) validator for the OpenAPI 3.1 response
// schemas of `contracts/openapi/v1.yaml` (C7-API-13a). It supports the keywords C1's schema
// whitelist allows plus the combinators OpenAPI documents use; local `$ref`s are resolved against
// the document root. It imports no product code.
import { deref } from "../openapi.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface SchemaIssue {
  path: string;
  message: string;
}

const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x,
  );

export const typeOf = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
};

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function typeList(s: Any): string[] {
  if (typeof s.type === "string") return [s.type];
  if (Array.isArray(s.type)) return s.type.map(String);
  return [];
}

/** Validates `value` against `schema` (inside document `root`); returns every issue found. */
export function validateSchema(root: Any, schema: Any, value: unknown, path = "$"): SchemaIssue[] {
  const s = deref(root, schema);
  if (!isObject(s)) return [];
  const issues: SchemaIssue[] = [];
  const actual = typeOf(value);
  const types = typeList(s);
  if (types.length > 0 && !types.includes(actual) && !(types.includes("number") && actual === "integer")) {
    return [{ path, message: `expected type ${types.join("|")}, got ${actual}` }];
  }
  if (value !== null) {
    if (Array.isArray(s.enum) && !s.enum.some((e: unknown) => stable(e) === stable(value))) {
      issues.push({ path, message: `expected one of ${JSON.stringify(s.enum)}, got ${JSON.stringify(value)}` });
    }
    if ("const" in s && stable(s.const) !== stable(value)) issues.push({ path, message: `expected const ${JSON.stringify(s.const)}` });
    if (typeof value === "string") {
      const chars = [...value].length;
      if (typeof s.minLength === "number" && chars < s.minLength) issues.push({ path, message: `shorter than minLength ${s.minLength}` });
      if (typeof s.maxLength === "number" && chars > s.maxLength) issues.push({ path, message: `longer than maxLength ${s.maxLength}` });
      if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value)) issues.push({ path, message: `does not match pattern ${s.pattern}` });
      if (typeof s["x-max-bytes"] === "number" && Buffer.byteLength(value, "utf8") > s["x-max-bytes"]) {
        issues.push({ path, message: `more than x-max-bytes ${s["x-max-bytes"]}` });
      }
      if (s.format === "date-time" && (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))) {
        issues.push({ path, message: "not an RFC 3339 date-time" });
      }
    }
    if (typeof value === "number") {
      if (typeof s.minimum === "number" && value < s.minimum) issues.push({ path, message: `less than minimum ${s.minimum}` });
      if (typeof s.maximum === "number" && value > s.maximum) issues.push({ path, message: `greater than maximum ${s.maximum}` });
      if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) issues.push({ path, message: `not above exclusiveMinimum ${s.exclusiveMinimum}` });
      if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) issues.push({ path, message: `not below exclusiveMaximum ${s.exclusiveMaximum}` });
    }
    if (Array.isArray(value)) {
      if (typeof s.minItems === "number" && value.length < s.minItems) issues.push({ path, message: `fewer than minItems ${s.minItems}` });
      if (typeof s.maxItems === "number" && value.length > s.maxItems) issues.push({ path, message: `more than maxItems ${s.maxItems}` });
      if (s.items !== undefined) value.forEach((item, i) => issues.push(...validateSchema(root, s.items, item, `${path}[${i}]`)));
    }
    if (isObject(value)) {
      const props: Any = isObject(s.properties) ? s.properties : {};
      for (const key of Array.isArray(s.required) ? s.required.map(String) : []) {
        if (!(key in value)) issues.push({ path, message: `missing required property ${key}` });
      }
      const patterns: Array<[RegExp, Any]> = Object.entries(s.patternProperties ?? {}).map(([p, sub]) => [new RegExp(p, "u"), sub]);
      for (const [key, item] of Object.entries(value)) {
        if (key in props) issues.push(...validateSchema(root, props[key], item, `${path}.${key}`));
        else {
          const matched = patterns.find(([re]) => re.test(key));
          if (matched) issues.push(...validateSchema(root, matched[1], item, `${path}.${key}`));
          else if (s.additionalProperties === false) issues.push({ path: `${path}.${key}`, message: "additional property is not allowed" });
          else if (isObject(s.additionalProperties)) issues.push(...validateSchema(root, s.additionalProperties, item, `${path}.${key}`));
        }
      }
    }
  }
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) issues.push(...validateSchema(root, sub, value, path));
  if (Array.isArray(s.anyOf)) {
    const results = s.anyOf.map((sub: Any) => validateSchema(root, sub, value, path));
    if (!results.some((r: SchemaIssue[]) => r.length === 0)) {
      issues.push({ path, message: `matches none of anyOf (${results.map((r: SchemaIssue[]) => r[0]?.message ?? "?").join(" | ")})` });
    }
  }
  if (Array.isArray(s.oneOf)) {
    const results = s.oneOf.map((sub: Any) => validateSchema(root, sub, value, path));
    const matches = results.filter((r: SchemaIssue[]) => r.length === 0).length;
    if (matches !== 1) {
      issues.push({ path, message: `matches ${matches} oneOf branches, expected exactly 1 (${results.map((r: SchemaIssue[]) => r[0]?.message ?? "ok").join(" | ")})` });
    }
  }
  if (s.not !== undefined && validateSchema(root, s.not, value, path).length === 0) issues.push({ path, message: "must not match" });
  return issues;
}
