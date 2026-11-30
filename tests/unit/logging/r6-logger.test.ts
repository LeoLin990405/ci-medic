// R6-07: the line records the detail from the call, not a later mutation.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const INFRA = "src/infra/index.ts";

interface Logger {
  info(obj: unknown, msg?: string): void;
  flush(): Promise<void>;
}

it("snapshots detail before the caller mutates it", async () => {
  const createLogger = await importOrFail<
    (opts: { sink: { write(line: string): void }; known: string[]; level: string }) => Logger
  >(INFRA, "createLogger");
  const written: string[] = [];
  const logger = createLogger({
    sink: { write: (line) => void written.push(line) },
    known: [],
    level: "info",
  });
  const detail = { note: "first", nested: { n: 1 } };
  logger.info({ detail }, "snap");
  detail.note = "second";
  detail.nested.n = 2;
  await logger.flush();
  const row = JSON.parse(written[0] ?? "{}") as { detail?: { note?: string; nested?: { n?: number } } };
  expect(row.detail).toEqual({ note: "first", nested: { n: 1 } });
});
