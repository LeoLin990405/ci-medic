import assert from "node:assert/strict";
import test from "node:test";
import { parseEntries } from "../src/parse.mjs";
import { formatSummary } from "../src/report.mjs";

test("parseEntries preserves negative entries and trims whitespace", () => {
  assert.deepEqual(parseEntries(" deposit: 100 \n fee: -15 \n"), [
    { label: "deposit", amount: 100 },
    { label: "fee", amount: -15 },
  ]);
});

test("formatSummary computes net balance", () => {
  assert.equal(formatSummary("deposit:100\nfee:-15\n"), "count=2 balance=85");
});
