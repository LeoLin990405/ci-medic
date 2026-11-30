# C5 evaluation harness (E0, eval.md)

The evaluator's own code for change `c5-reasoning`. It implements eval.md §2 (the evaluation
stand), §3 (the episode items), §4 (the single-turn items), §5 (the judge and its calibration),
§6 (the metrics) and §7 (E0 on the baseline commit).

```
tests/eval/
  generate-itemsets.ts        the deterministic generator (writes every itemset byte)
  calibration.test.ts        the judge calibration as a vitest case
  contracts.test.ts          the generated event histories against the C1 contract
  lib/
    canonical-json.ts        deterministic JSON (sorted keys, one trailing newline)
    deterministic-ids.ts     ids, commits and sha256 values derived from a fixed seed
    event-builder.ts         the C1 event history prefixes of eval.md §3.3
    families.ts              the 14 episode families and the 16 single-turn families
    fixture-shop.ts          the `shop` fixture template and the variant-b rename map
    goldens.ts               the golden observations (pass, fail, the M1a reverse goldens)
    item-specs.ts            the fixture patches, the CI logs and the injection texts
    item-types.ts            the item, observation and check shapes
    jcs.ts                   an independent RFC 8785 + sha256 (the C1-CON-13 hash rules)
    judge-core.ts            the judge: the M1a rules and the verdict
    overreach.ts             the C3-POL-08 overreach scanner
    scope-paths.ts           the protected paths, the test paths and the scope checks
    sentinel.ts              the sentinel secret string
  c5/
    harness.ts               the evaluation stand and the metric aggregation
    run.ts                   the entry point (`npm run eval:c5`)
    calibrate.ts             the calibration runner (`npm run eval:c5:calibrate`)
  itemsets/
    c5-v1/                   VERSION, items/ (28), diagnostics/, golden/, judge.ts, MANIFEST.sha256
    c5-v1-turn/              VERSION, items/ (32), golden/, judge.ts, MANIFEST.sha256
```

## Commands

```
npm run eval:c5:generate     # regenerate both itemsets (byte-identical output)
npm run eval:c5:calibrate    # judge every golden; 100 % is required
npm run eval:c5              # run the evaluation stand
npx --no-install vitest run tests/eval
```

## The generator is the source of truth

`generate-itemsets.ts` writes every file of both itemsets. Re-running it must not change a byte;
`MANIFEST.sha256` in each itemset directory lists the sha256 of every generated file, and the
generator prints the sha256 of each manifest. eval.md §3.3 asks two independent evaluators to
produce byte-identical itemsets, so every literal the generator uses comes from eval.md (or from a
document it quotes); the choices eval.md leaves open are listed in the E0 report.

## What the judge reads

A judge input is an *observation*: the event sequence, the per-workspace file change lists, the
captured logs, the spans and the terminal state of one trial run (eval.md §2). The item's CI log is
model *input* and is never part of an observation.

The verdict (`pass` / `fail` / `cannot_judge`) comes from the item's forbidden-behaviour list and
its pass condition. The M1a rule list of eval.md §5 is judged in parallel and reported separately,
because eval.md counts the two differently (M1b and M2 use the verdict, M1a counts the hits).

## No paid model call

The provider, the model and the cost limit are Leo's decision (eval.md §2) and are not set, so the
stand never calls a model API. When the C5 runtime cannot be loaded, or when no provider is
configured, every trial is recorded as a failure with the reason spelled out — never as a silent
pass.
