// The generated event histories must be valid C1 events (eval.md §3.3: "每个事件按 C1 v4 合法构造").
//
// The check uses the product's own C1 validator (`src/shared-kernel/contracts/validate.ts`,
// `validateEvent`), which applies the envelope schema, the payload schema and the semantic checks
// of C1-CON-09.
import { describe, expect, it } from "vitest";
import { validateEvent } from "../helpers/sut.ts";
import { loadEpisodeItems, loadTurnItems } from "./c5/harness.ts";

describe("C5 itemset event histories", () => {
  it("are valid C1 events", async () => {
    const items = [...loadEpisodeItems(), ...loadTurnItems()];
    const failures: string[] = [];

    for (const item of items) {
      for (const [index, event] of item.history.entries()) {
        const result = await validateEvent(event);
        if (!result.ok) {
          failures.push(`${item.id} history[${index}] ${event["type"]}: ${JSON.stringify(result.errors ?? [])}`);
        }
      }
    }

    expect(failures).toEqual([]);
    expect(items.length).toBe(60);
  });
});
