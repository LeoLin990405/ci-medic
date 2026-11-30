# Testing and Test-Only Environment Variables

Test-only environment keys (`CIMEDIC_TEST_*`) are accepted **only** when `NODE_ENV=test`. Setting any of them in non-test environments causes host startup to fail with exit code `78` (`test-only key <NAME>`). They are intentionally omitted from `.env.example`.

## Test-Only Keys

| Key | Type / Range | Default | Purpose |
|---|---|---|---|
| `CIMEDIC_TEST_FAULT` | string | unset | Inject deterministic crash/fault hooks (e.g. `sched.before_tx_commit`) |
| `CIMEDIC_TEST_PAUSE_DIR` | path | unset | Directory for deterministic pause/synchronization markers in crash tests |
| `CIMEDIC_TEST_TRIGGER_TIMEOUT_S` | int `0..86400` | unset | Override local-ci trigger wait timeout in tests |
| `CIMEDIC_TEST_LLM_BASE_URL` | `http(s)://` URL | unset | Redirect LLM provider requests to a local in-process mock server for network fault injection |
| `CIMEDIC_TEST_ONBOARDING_LIMIT_S` | int `1..86400` | `900` | Override `onboarding:check` wall-clock limit in tests |
| `CIMEDIC_TEST_TRAP_RUN_LIMIT_S` | int `1..86400` | `900` | Override single Trap Pack run deadline in tests |
| `CIMEDIC_TEST_TIME_SCALE` | float `(0, 1]` | `1` | Scale internal wait intervals in deterministic tests |
| `CIMEDIC_TEST_INPROCESS_TURN_TIMEOUT_FACTOR` | int `1..1000` | `1` | Scale in-process turn timeout factor in tests |
| `CIMEDIC_TEST_PROGRESS_INTERVAL_S` | int `1..30` | `30` | Override Worker progress sampling interval (used by `C8-FIX-15c`) |

## Running Suites

- Unit tests: `npx --no-install vitest run tests/unit`
- Contract tests: `npx --no-install vitest run tests/contract`
- Acceptance tests: `npx --no-install vitest run tests/acceptance`
- Scenario coverage check: `npm run scenario:coverage -- --report <vitest-json>`
- Document consistency check: `npm run docs:check`
- Trap Pack reconciliation check: `npm run trap:check -- --m9`
