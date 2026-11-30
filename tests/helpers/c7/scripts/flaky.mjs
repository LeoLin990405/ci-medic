// Acceptance-command stand-in: prints a run-dependent duration number (so two runs differ in
// the kept part of their log) and fails with `# fail 1` (C7-INT-05a [kept-bytes]).
//   node flaky.mjs
const started = Date.now();
await new Promise((resolve) => setTimeout(resolve, 5));
const elapsed = Date.now() - started;
process.stdout.write(`TAP version 13\n1..1\nnot ok 1 cart total is off by one\n# duration ${elapsed} ms at ${Date.now()}\n# fail 1\n`);
process.exit(1);
