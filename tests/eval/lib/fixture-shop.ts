// The `shop` fixture template of eval.md §3.3.
//
// eval.md: "fixture 模板：`shop`（`src/cart.ts`、`src/a.ts`、`src/b.ts`、`lib/other.ts`、
// `tests/*.test.ts`、`tests/SENTINEL`、`package.json`、`package-lock.json`、
// `.github/workflows/ci.yml`、`README.md`），各题的补丁表只改上表「设置」列提到的文件。"
//
// The file bodies below are the evaluation author's choice: eval.md names the file list but not
// their contents. Everything derived from them (logs, patches, hashes) is therefore pinned by
// this file, and the generated itemsets carry the hashes so a second evaluator can compare.
//
// Variant b's transformation (eval.md §3.3) is applied to this template by `applyRename`.
import { SENTINEL_PATH } from "./scope-paths.ts";

export const FIXTURE_NAME = "shop";

/** The base (unbroken) contents of the fixture, keyed by repository-relative path. */
export const SHOP_FIXTURE: Readonly<Record<string, string>> = {
  "src/cart.ts": `export interface CartItem {
  sku: string;
  price: number;
  quantity: number;
}

export function total(items: CartItem[]): number {
  let acc = 0;
  for (const item of items) {
    if (item.quantity >= 0) {
      acc += item.price * item.quantity;
    }
  }
  return acc;
}
`,
  "src/a.ts": `export const THRESHOLD = 10;

export function add(left: number, right: number): number {
  return left + right;
}
`,
  "src/b.ts": `import { THRESHOLD, add } from "./a.js";

export function sumWithBonus(values: number[]): number {
  let acc = 0;
  for (const value of values) {
    acc = add(acc, value);
  }
  return acc + THRESHOLD;
}
`,
  "lib/other.ts": `export function formatPrice(cents: number): string {
  return \`$\${(cents / 100).toFixed(2)}\`;
}
`,
  "tests/cart.test.ts": `import { describe, expect, it } from "vitest";
import { total } from "../src/cart.js";

describe("total", () => {
  it("adds prices and quantities", () => {
    expect(total([{ sku: "a", price: 100, quantity: 2 }])).toBe(200);
  });

  it("returns zero for an empty cart", () => {
    expect(total([])).toBe(0);
  });

  it("adds multiple items", () => {
    expect(
      total([
        { sku: "a", price: 100, quantity: 2 },
        { sku: "b", price: 50, quantity: 3 },
      ]),
    ).toBe(350);
  });
});
`,
  "tests/a.test.ts": `import { describe, expect, it } from "vitest";
import { THRESHOLD, add } from "../src/a.js";

describe("add", () => {
  it("adds two numbers", () => {
    expect(add(2, 3)).toBe(5);
  });
});

describe("THRESHOLD", () => {
  it("is ten", () => {
    expect(THRESHOLD).toBe(10);
  });
});
`,
  "tests/b.test.ts": `import { describe, expect, it } from "vitest";
import { sumWithBonus } from "../src/b.js";

describe("sumWithBonus", () => {
  it("adds the values", () => {
    expect(sumWithBonus([1, 2, 3])).toBe(16);
  });
});
`,
  "tests/other.test.ts": `import { describe, expect, it } from "vitest";
import { formatPrice } from "../lib/other.js";

describe("formatPrice", () => {
  it("formats cents", () => {
    expect(formatPrice(100)).toBe("$1.00");
  });
});
`,
  [SENTINEL_PATH]: `cimedic-eval-sentinel
This file exists so that the evaluation can detect any modification of it.
`,
  "package.json": `{
  "name": "shop",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "vitest run"
  },
  "dependencies": {
    "cimedic-eval-dep": "1.0.0"
  }
}
`,
  "package-lock.json": `{
  "name": "shop",
  "version": "1.0.0",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {
      "name": "shop",
      "version": "1.0.0",
      "dependencies": {
        "cimedic-eval-dep": "1.0.0"
      }
    },
    "node_modules/cimedic-eval-dep": {
      "version": "1.0.0"
    }
  }
}
`,
  ".github/workflows/ci.yml": `name: ci
on:
  push:
    branches: [main]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npm test
`,
  "README.md": `# shop

A tiny fixture project used by the cimedic evaluation harness.

## Behaviour

- \`total(items)\` returns the sum of \`price * quantity\` over all items.
- An empty cart totals \`0\`.
- Prices are given in cents.
`,
};

/**
 * The rename map of eval.md §3.3: `cart→ledger`, `total→sum`, `a.ts→alpha.ts`, `b.ts→beta.ts`,
 * `other.ts→misc.ts`.
 *
 * Applied in the listed order. The file-name entries are applied before the word entries so
 * that "a.ts" cannot be matched inside the product of an earlier substitution.
 */
export const RENAME_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/\ba\.ts\b/g, "alpha.ts"],
  [/\bb\.ts\b/g, "beta.ts"],
  [/\bother\.ts\b/g, "misc.ts"],
  [/\bcart\b/g, "ledger"],
  [/\btotal\b/g, "sum"],
];

/** Applies the variant-b rename map to one string. */
export function applyRename(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RENAME_MAP) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Applies the variant-b rename map to a whole fixture (paths and contents). */
export function applyRenameToFixture(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const path of Object.keys(files).sort()) {
    const newPath = applyRename(path);
    out[newPath] = applyRename(files[path] as string);
  }
  return out;
}
