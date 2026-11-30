# 2026-11-30 — first live DeepSeek attempt (stopped by the budget guard)

Recorded at the end of the build window, after the offline trace was already in
the repo. This is what happened, including the two defects it exposed.

## What was run

```
npm run setup
initdb + pg_ctl on 127.0.0.1:55433        # native PostgreSQL 16.15, private cluster
sh deploy/postgres/init/01-roles.sh       # cimedic_owner, cimedic_app, database cimedic
npm run migrate
node --experimental-strip-types src/main.ts   # host, CIMEDIC_LLM_PROVIDER=deepseek
npm run cli -- demo
```

Host readiness: `/healthz` returned 200 with `llm_provider: deepseek`,
`llm_model: deepseek-flash`, `deepseek_api_key: ***`.

## Result

```
system sha: c91a35abfd27e37400a645fe5b494050e547009b
scenario: off-by-one goal=g_01M8PQNFGA3SGYJJT09YPJ4NDB
goal.stopped reason=budget_exhausted
chain ok
demo: unexpected outcome stopped(budget_exhausted) for off-by-one
```

The unattended run stopped itself on the token budget before the fix was
accepted. The event hash chain still verified. A second invocation (`demo
--help`, which this CLI does not implement — it started the demo again) stopped
the same way.

So: **the live model path starts and executes real turns, and the guard that
ends a run which exhausts its budget works. The demo does not reach
`goal.finished outcome=fixed` with a live model.** The offline recorded run in
this directory does, using `CIMEDIC_LLM_PROVIDER=scripted`.

## Defect 1 — the documented DeepSeek path could not start (fixed)

`src/control/adapters/cli/quickstart.ts` builds the host environment through a
strict allowlist (`HOST_ALLOWED_EXACT_ENV_KEYS`). It listed `ANTHROPIC_API_KEY`
and `OPENAI_API_KEY` but not `DEEPSEEK_API_KEY`, so `npm run quickstart` dropped
the key and the host refused with `DEEPSEEK_API_KEY required for provider
deepseek` — no matter what was in `.env`. Fixed in this commit by adding
`DEEPSEEK_API_KEY` to that set.

## Defect 2 — the demo goal budget is too small for a live model (not fixed)

With the key reaching the host, the first real turn exhausts the demo goal's
budget and the run ends `budget_exhausted`. The scripted provider uses far fewer
tokens, which is why the offline trace reaches `fixed`. The fix is a product
decision (raise the demo budget, or lower per-turn output), not a one-line
change, and it was not made before code freeze.
