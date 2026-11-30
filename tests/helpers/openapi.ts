// Reading and editing contracts/openapi/v1.yaml. YAML parsing uses the `yaml` package that C1
// pins as a product dependency (design §6); before it is installed the case fails as missing_module.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export async function yamlLib(): Promise<{ parse: (s: string) => Any; stringify: (v: Any) => string }> {
  try {
    const mod: Any = await import("yaml");
    return mod.default ?? mod;
  } catch {
    throw new Error("missing module yaml (C1 product dependency)");
  }
}

export function pointer(root: Any, ref: string): Any {
  return ref
    .replace(/^#\//, "")
    .split("/")
    .filter(Boolean)
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))
    .reduce((node, key) => node?.[key], root);
}

/** Follows local `$ref`s; returns the referenced node itself, so edits change the document. */
export function deref(root: Any, node: Any): Any {
  let n = node;
  for (let i = 0; i < 32 && n && typeof n.$ref === "string" && n.$ref.startsWith("#"); i++) n = pointer(root, n.$ref);
  return n;
}

export const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

export function operations(doc: Any): Array<{ method: string; path: string; op: Any }> {
  const out: Array<{ method: string; path: string; op: Any }> = [];
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    for (const method of METHODS) {
      const op = (item as Any)?.[method];
      if (op) out.push({ method: method.toUpperCase(), path, op });
    }
  }
  return out;
}

export function jsonBodySchema(doc: Any, op: Any): Any {
  const body = deref(doc, op.requestBody);
  return deref(doc, body?.content?.["application/json"]?.schema);
}

export function responseSchema(doc: Any, op: Any, code: string): Any {
  const res = deref(doc, op.responses?.[code]);
  const content = res?.content ?? {};
  const media = content["application/json"] ?? Object.values(content)[0];
  return deref(doc, (media as Any)?.schema);
}
