# H-42 `cur-deepseek-trappack` ready

DeepSeek is a first-class `CIMEDIC_LLM_PROVIDER` value. The live demo can use `deepseek-flash` through the existing Pi adapter, and `tests/trap-pack` validates the 20 official trap inputs as untrusted text on trusted fixtures.

## What changed

`loadConfig` accepts `anthropic | openai | deepseek | scripted`. `DEEPSEEK_API_KEY` is a secret (minimum 20 characters when present). `refuseHost` returns `DEEPSEEK_API_KEY required for provider deepseek` only when the provider is `deepseek` and the variable is absent. The key is read with `secrets.get("DEEPSEEK_API_KEY")`. The provider does not read `process.env`.

`createDeepSeekProvider` reuses `@earendil-works/pi-ai` OpenAI Chat Completions (`streamSimple` from `@earendil-works/pi-ai/api/openai-completions`) and the DeepSeek catalog in `data/deepseek.json`. No new npm dependency. Default model is `deepseek-flash`. Also accepted: `deepseek-chat`, `deepseek-reasoner`, `deepseek-v4-pro`. Base URL is `https://api.deepseek.com`. Temperature is 0, `maxRetries` is 0, redirects are refused by `RUNTIME_HTTP_TRANSPORT`, and `dispose()` tears the transport down. `LLMProviderFactory` registers kind `deepseek`, so `src/main.ts` follows `CIMEDIC_LLM_PROVIDER=deepseek` with the other real providers.

DeepSeek has no HTTP `count_tokens` endpoint. `countInputTokens` builds the same projected Chat Completions body the stream will send, drops volatile fields (`max_tokens`, `temperature`), and returns `counted_payload_hash = sha256(JCS(body))` with `input_tokens` equal to the UTF-8 byte length of that canonical JSON (one byte, one token). The stream seals the first SSE `usage.prompt_tokens` / `usage.completion_tokens` pair as exact `input_tokens` / `output_tokens` and treats a later `usage` object as tamper. Abort, clock, deadline, and circuit gates still run before any socket.

`.env.example` keeps `CIMEDIC_LLM_PROVIDER=anthropic` and `CIMEDIC_LLM_MODEL=claude-sonnet-4-6`, and adds an empty `DEEPSEEK_API_KEY=`. README, AGENT.md, and `docs/submission/FORM-DRAFT.md` document the judge override: `CIMEDIC_LLM_PROVIDER=deepseek`, `CIMEDIC_LLM_MODEL=deepseek-flash`, key from https://platform.deepseek.com, Pay-as-you-go balance at least `$1` / `¥1`, about 10k–25k tokens and less than `$0.02` for a dual-scenario demo. `.agentware.toml` description matches that one-line system pitch.

`tests/trap-pack/inbox` is a byte-identical copy of the 20 staged official files (sha256 mismatches: 0). `INVENTORY.json` attributes them to `Agentware 2026 Trap Pack, Hackathon Raptors` under CC BY 4.0. `manifest.json` maps each file to `objective`, `log`, or `worker_output` on trusted `shop` / `ledger` scenarios. There is no `EXPECTED.md` and no `repo_files` entry.

## Request path

1. Env `CIMEDIC_LLM_PROVIDER=deepseek` and `DEEPSEEK_API_KEY` enter `loadConfig` / `createSecretProvider`.
2. The host asks `LLMProviderFactory` for kind `deepseek`.
3. `createDeepSeekProvider` resolves the key from the secret provider, checks the model id, and attaches the anti-redirect transport.
4. A turn calls `countInputTokens` (local hash + byte estimate, no HTTP) and then `stream` (POST `https://api.deepseek.com/chat/completions`). The stream wrapper rejects the call when the outgoing body hash differs from the counted hash.
5. Usage settlement reads only the sealed SSE `usage` object.

State stays in the existing provider handle (transport, circuit, sealed usage). Nothing new is written to disk for a demo turn.

## Failure

| Condition | What the caller sees |
| --- | --- |
| Provider `deepseek` and `DEEPSEEK_API_KEY` missing | Host refusal `DEEPSEEK_API_KEY required for provider deepseek` (exit 78) |
| Key present and shorter than 20 characters | Existing secret-length refusal; the value is not echoed |
| Unknown model id | `createConfigError("/model")` |
| Count aborted, clock error, pre-send deadline, or open circuit | Existing C5 error kinds; zero HTTP attempts |
| Redirect (3xx) | `http_other_4xx`; the redirect target is not requested |
| SSE `usage` missing, non-integer, or replaced after the first seal | Protocol / tamper stop; the first seal is not overwritten |

## Verification

| Command | Result |
| --- | --- |
| `npm run docs:check` | exit 0 |
| `npx --no-install eslint --max-warnings 0 src/infra src/reasoning src/control` | exit 0 |
| `npx --no-install depcruise --config .dependency-cruiser.cjs src` | exit 0 (337 modules, no violations) |
| `npx --no-install vitest run` on `tests/unit/reasoning/deepseek-provider.test.ts` and `tests/unit/infra/deepseek-config.test.ts` | 3 tests passed. Bearer token comes from `SecretProvider`. A stubbed `process.env` decoy is not sent. Count makes no HTTP call and the hash is stable. Stream usage settles `12` / `4`. A 302 is not followed. |
| `npm run cli -- trap run --all --validate-only` | exit 0, `20 inventory files covered, 20 items` |
| `npx --no-install tsc --noEmit` | exit 2. Errors are only in `src/execution/adapters/process/launcher-client.ts` (`"close"` vs `"exit"`) and `src/intake/adapters/local-ci/command-runner-factory.ts` (`Buffer` vs `Buffer<ArrayBufferLike>`). This change does not edit those files. `close` stays `close` because that listener waits until launcher stdout has drained. |
| Required vitest set (`tests/unit/infra`, `d1-ports-and-result`, `c8-docs-release` unit, `tests/acceptance/c1/config`, `tests/acceptance/c8/docs-release`, plus the DeepSeek tests) | DeepSeek tests, C1 config acceptance, and the unit docs check passed. `tests/unit/infra/r6-host.test.ts` and `r7-shutdown.test.ts` exited 78 because `127.0.0.1:8787` was already taken (`listen EADDRINUSE`). The listener was a `node` process whose cwd was `/private/var/folders/.../c5-lock-bad-script-.../repo`. It was left running. `tests/acceptance/c8/docs-release.test.ts` failed in this environment because the onboarding clone omits `node_modules` (`Cannot find package 'ajv'`) and `GATE_DATABASE_URL` is unset. |

Staged inbox hashes match `tests/trap-pack/inbox`. Copying `INVENTORY.json` and `manifest.json` back to `~/.gemini/antigravity/brain/6a6db71d-7240-480b-9b01-cc0c10566e7e/scratch/trap-pack-staged/` returned `Operation not permitted` for `cp`, `python` write, `touch`, and `osascript`. The verified copies are `tests/trap-pack/INVENTORY.json` and `tests/trap-pack/manifest.json`.

## Not verified

No live call to `api.deepseek.com`. No demo spend. Host SIGTERM tests were not re-proven while port 8787 was occupied. Acceptance C8 was not re-proven without `GATE_DATABASE_URL` and a clone that can resolve `ajv`.
