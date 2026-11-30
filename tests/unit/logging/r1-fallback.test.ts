// R1: a filter exception must not print a correlation id that is a known secret.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { jsonLines } from "../../helpers/proc.js";
import { synth } from "../../helpers/synth.js";

it("R1 redacts a secret correlation id on the filter fallback line", async () => {
  const createLogger = await importOrFail<
    (opts: {
      sink: { write(line: string): void };
      known: string[];
      level: string;
      faults?: { filterThrows?: boolean };
    }) => { child(bindings: unknown): { info(obj: unknown, msg?: string): void }; flush(): Promise<void> }
  >("src/infra/index.ts", "createLogger");
  const secret = synth.known("r1-log-fallback", 24);
  const written: string[] = [];
  const logger = createLogger({
    sink: { write: (line) => void written.push(line) },
    known: [secret],
    level: "debug",
    faults: { filterThrows: true },
  });
  logger.child({ goal_id: secret }).info({}, "original message");
  await logger.flush();
  const raw = written.join("\n");
  expect(raw).not.toContain(secret);
  expect(raw).not.toContain("original");
  const parsed = jsonLines(raw);
  expect(parsed[0]).toMatchObject({ msg: "log_filter_error", detail: null });
});
