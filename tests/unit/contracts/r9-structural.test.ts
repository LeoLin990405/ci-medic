// R9-03: secrets under dynamic keys must be rejected without echoing the key.
import { expect, it } from "vitest";
import { aScript } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const SECRET = ["r9", "script", "secret", "value"].join("-");

it("rejects secrets inside script tool arguments without echoing them", async () => {
  const writePipeline = await importOrFail<
    (name: string, raw: unknown, opts?: { known?: string[]; deps?: { redact?: (text: string, known: string[]) => { text: string } } }) => { ok: boolean; errors?: Array<{ path: string; code: string }>; value?: unknown }
  >("src/shared-kernel/index.ts", "writePipeline");
  const script = aScript() as {
    phases: {
      classify: Array<{ steps: Array<{ tool_calls?: Array<{ arguments: Record<string, unknown> }> }> }>;
    };
  };
  const call = script.phases.classify[0]?.steps[0]?.tool_calls?.[0];
  if (!call) throw new Error("script shape");
  call.arguments = {
    plain: "ok",
    [SECRET]: "marker",
    nested: { inner: SECRET, list: [SECRET, { deeper: SECRET }] },
  };
  const seen = writePipeline("testing/script.v1.schema.json", script, {
    known: [SECRET],
    deps: {
      redact: (text: string, known: string[]) => ({ text: known.includes(text) ? "[REDACTED:known_secret]" : text }),
    },
  });
  expect(seen.ok).toBe(false);
  expect(seen.errors?.some((error) => error.code === "secret_in_structural_field")).toBe(true);
  const dumped = JSON.stringify(seen);
  expect(dumped).not.toContain(SECRET);
  for (const error of seen.errors ?? []) expect(error.path).not.toContain(SECRET);
});
