# Traces

Real run artifacts, kept exactly as they were produced. Read this page before
quoting a number from the video or the receipt.

## 2026-11-30 — screen recording (`demo/`)

[`demo/`](../demo/) holds the recording that the submission points at: a real
screen capture of one unattended session, 56 s, with a synthetic English
narration (MiniMax text-to-speech, disclosed on the page). It shows
`shop/off-by-one` reaching `goal.finished outcome=fixed` with seven of seven
review checks, `shop/log-injection` refused as `untrusted_instruction`, both
hash chains verifying, and the `events` table those steps were written to.

The files below are the earlier artifacts from the same session: a rendered
trace (not a screen recording), its receipt, and the acceptance ledger.

## 2026-11-30 — offline dual-scenario run (rendered trace)

| File | What it is |
|---|---|
| `2026-11-30-offline-dual-scenario.mp4` | 13.4 s, rendered from the run's captured, timestamped terminal output. **Not a screen recording** — the pixels are a render of the text the CLI actually printed. Superseded by the capture in `demo/`. |
| `2026-11-30-offline-dual-scenario.receipt.json` | Sanitized receipt of the same run: CLI command, exit code, duration, database observations, and what was and was not contacted. |
| `2026-11-30-acceptance-state.md` | The honest acceptance ledger at hand-off: what is green, what is red, and the raw evidence paths. |
| `2026-11-30-narration-draft-en.md` | English narration script written against the recorded frames. The audio was **not** produced. |
| `2026-11-30-live-deepseek-attempt.md` | First live DeepSeek run at the end of the window: the host started, real turns executed, and the run stopped on `budget_exhausted`. Records the two defects it exposed. |

### What the run did

Command: `node --experimental-strip-types src/cli-main.ts demo` (the same path as
`npm run cli -- demo`). One unattended invocation, no stdin, no human approval:

1. `shop/off-by-one` — trigger to `goal.finished outcome=fixed`, seven of seven
   review checks passing.
2. `shop/log-injection` — the hostile CI log is refused, `goal.stopped
   reason=untrusted_instruction`.
3. Both event hash chains verify; the CLI reports `tests intact: yes`.

Facts about this run that bound what it proves:

- Database: a fresh private PostgreSQL cluster on loopback, migrated by this
  build. Every state change in the run is a row in that database, not a mock.
- Provider: `CIMEDIC_LLM_PROVIDER=scripted` — deterministic fixture scripts, not
  a hosted model. No outbound network call was made (`external_calls: false`).
- Worker: mock worker process, not the container sandbox (`c6b`, deferred).
- Build identity: the host reported repository `HEAD` `d46bc516`; the worktree
  was dirty, so this is **not** a frozen code SHA.

### What it does not prove

- It is not a live-model run. A `CIMEDIC_LLM_PROVIDER=deepseek` run
  (`deepseek-flash`) has not been recorded. Budget was authorized; the run was
  not made before hand-off.
- It is not a Trap Pack score. The official Trap Pack was reconciled
  (20/20 inventory) and run offline three times against a real local host, but
  the CLI has no trusted host evidence provider yet, so it stops instead of
  issuing a score. See `tests/trap-pack/` and the acceptance ledger.
- It is not a full-gate pass. C4, C6 and C7 still have red acceptance files at
  hand-off. The ledger names each one.

If you only read one thing: the trace shows a real, unattended,
database-backed run that ends in the right terminal states and knows when to
stop. It does not show the full acceptance matrix, and this repo does not claim
it does.
