// R5-05: OpenAPI cycle tracking must remember the (old, new) pair, not the old node alone.
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";

it("reports a break when a second field tightens a shared old $ref", async () => {
  const openapiVerdict = await importOrFail<
    (baseDoc: unknown, nextDoc: unknown) => string
  >("gate/driver/schema.mjs", "openapiVerdict");
  const shared = { $ref: "#/components/schemas/Shared" };
  const base = {
    paths: {
      "/x": {
        post: {
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { first: shared, second: shared },
                },
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    },
    components: { schemas: { Shared: { type: "string" } } },
  };
  const next = structuredClone(base) as typeof base;
  next.paths["/x"].post.requestBody.content["application/json"].schema.properties.second = {
    type: "string",
    minLength: 2,
  };
  expect(openapiVerdict(base, next)).toBe("breaking");
});
