// v6: worker.progress identity is outbox_id plus sample_seq (C1-CON-07).
import { expect, it } from "vitest";
import { classifyProgressRetry, nextSampleSeq, workerProgressKey } from "../../../src/shared-kernel/contracts/progress.ts";

const TREE_A = "a".repeat(40);
const TREE_B = "b".repeat(40);

it("sample_seq starts at 1 and the idempotency key includes it", () => {
  expect(nextSampleSeq(0)).toBe(1);
  expect(nextSampleSeq(4)).toBe(5);
  expect(workerProgressKey("o_01ARZ3NDEKTSV4RRFFQ69G5FAV", 1)).toBe(
    "worker.progress:o_01ARZ3NDEKTSV4RRFFQ69G5FAV:1",
  );
  expect(workerProgressKey("o_01ARZ3NDEKTSV4RRFFQ69G5FAV", 2)).not.toBe(
    workerProgressKey("o_01ARZ3NDEKTSV4RRFFQ69G5FAV", 1),
  );
});

it("the same sample_seq is a duplicate only when the tree hash matches", () => {
  expect(classifyProgressRetry(TREE_A, TREE_A)).toBe("duplicate");
  expect(classifyProgressRetry(TREE_A, TREE_B)).toBe("conflict");
});

it("returning to an earlier tree is a new sample, not a retry of the first one", () => {
  const first = workerProgressKey("o_01ARZ3NDEKTSV4RRFFQ69G5FAV", nextSampleSeq(0));
  const back = workerProgressKey("o_01ARZ3NDEKTSV4RRFFQ69G5FAV", nextSampleSeq(2));
  expect(first).toBe("worker.progress:o_01ARZ3NDEKTSV4RRFFQ69G5FAV:1");
  expect(back).toBe("worker.progress:o_01ARZ3NDEKTSV4RRFFQ69G5FAV:3");
  expect(classifyProgressRetry(TREE_A, TREE_A)).toBe("duplicate");
});
