// Developer tests for C2-PORT-02 safe store errors.
import { expect, it } from "vitest";
import { importAllOrFail } from "../../helpers/importOrFail.js";

const SECRET = "postgres://cimedic_app:synthetic-db-secret@db.internal:5432/cimedic";
const HOST_PATH = ["/", "Users", "/dev-user/secret-host-path/data"].join("");

it("C2-PORT-02 store errors serialize without secrets, urls, host paths, or stacks", async () => {
  const errors = await importAllOrFail("src/infra/store/index.ts", [
    "InvalidEvent",
    "IdempotencyConflict",
    "StoreUnavailable",
  ]);
  const invalid = new errors.InvalidEvent({
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    errors: [{ path: "/payload/exit_code", code: "required" }],
  });
  const conflict = new errors.IdempotencyConflict({ idem_key: "root:goal.received" });
  const driver = new Error(`connect failed ${SECRET} at ${HOST_PATH}`);
  driver.stack = `Error: ${SECRET}\n    at Object.<anonymous> (${HOST_PATH}:1:1)`;
  const unavailable = errors.StoreUnavailable.wrap(driver, { commit_unknown: true });

  const text = [invalid, conflict, unavailable]
    .map((error) => JSON.stringify(error, (_key, value: unknown) => {
      if (value instanceof Error) {
        const cause = (value as { cause?: unknown }).cause;
        const body = typeof (value as { toJSON?: () => unknown }).toJSON === "function"
          ? (value as { toJSON: () => unknown }).toJSON()
          : { name: value.name, message: value.message };
        return cause === undefined ? body : { ...(body as object), cause };
      }
      return value;
    }))
    .join("\n");

  expect(invalid.name).toBe("InvalidEvent");
  expect(JSON.parse(JSON.stringify(invalid)).errors[0].path).toBe("/payload/exit_code");
  expect(JSON.parse(JSON.stringify(conflict)).idem_key).toBe("root:goal.received");
  expect(JSON.parse(JSON.stringify(unavailable)).commit_unknown).toBe(true);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain("synthetic-db-secret");
  expect(text).not.toContain(HOST_PATH);
  expect(text).not.toContain("stack");
  expect(text).not.toContain(".ts:");
});
