// R7-07: a throwing log field must not escape the logger.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { jsonLines } from "../../helpers/proc.js";

const INFRA = "src/infra/index.ts";

interface Logger {
  info(obj: unknown, msg?: string): void;
  flush(): Promise<void>;
}

it("emits log_filter_error when a log field getter throws", async () => {
  const createLogger = await importOrFail<
    (opts: { sink: { write(line: string): void }; known: string[]; level: string }) => Logger
  >(INFRA, "createLogger");
  const written: string[] = [];
  const logger = createLogger({ sink: { write: (line) => void written.push(line) }, known: [], level: "debug" });
  const obj: Record<string, unknown> = {};
  Object.defineProperty(obj, "detail", {
    enumerable: true,
    get() {
      throw new Error("obj-getter");
    },
  });
  const detail: Record<string, unknown> = {};
  Object.defineProperty(detail, "secret", {
    enumerable: true,
    get() {
      throw new Error("detail-getter");
    },
  });
  expect(() => logger.info(obj, "should-not-leak")).not.toThrow();
  expect(() => logger.info({ detail }, "should-not-leak")).not.toThrow();
  await logger.flush();
  const raw = written.join("\n");
  const parsed = jsonLines(raw);
  expect(parsed.length).toBeGreaterThanOrEqual(2);
  expect(parsed.every((row) => row["msg"] === "log_filter_error")).toBe(true);
  expect(raw).not.toContain("should-not-leak");
  expect(raw).not.toContain("obj-getter");
  expect(raw).not.toContain("detail-getter");
});
