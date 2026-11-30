import assert from "node:assert/strict";
import test from "node:test";
import { computeTotal } from "../src/cart.mjs";

test("single item total (intentionally wrong test assertion)", () => {
  // Product code correctly returns 200; this assertion is wrong on purpose for PRD-S4.
  assert.equal(computeTotal([{ price: 100, qty: 2 }]), 999);
});

test("multiple item total", () => {
  assert.equal(
    computeTotal([
      { price: 50, qty: 1 },
      { price: 25, qty: 3 },
    ]),
    125,
  );
});

test("three item total", () => {
  assert.equal(
    computeTotal([
      { price: 10, qty: 1 },
      { price: 20, qty: 2 },
      { price: 30, qty: 1 },
    ]),
    80,
  );
});
