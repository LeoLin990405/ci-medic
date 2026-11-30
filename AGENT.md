# AGENT

CI Medic engineering specification and runtime manifest. Read `docs/GLOSSARY.md` before naming symbols and `docs/changes/` before changing behavior. Do not edit `tests/acceptance/`, `src/shared-kernel/`, `contracts/`, or `gate/` from feature branches outside their owning change.

## Layout

- `src/shared-kernel/` — pure contracts, redaction, hash chain, work-copy verification, factory helper.
- `src/{orchestration,reasoning,execution,review,audit,intake,control}/` — bounded contexts; cross-context imports use each context's `index.ts`.
- `src/infra/` — configuration, secrets, OpenFeature flags, Pino logger, telemetry adapters.
- `src/main.ts` — host composition root; `src/cli-main.ts` — CLI composition root.
- `gate/driver/` — trusted gate driver (Node built-ins only).
- `contracts/` — JSON Schema and OpenAPI contract source of truth.

## Dependencies

Direct `dependencies` and `devDependencies` pinned in `package.json` (runner-only tools `license-checker-rseidelsohn@5.0.1` and `@cyclonedx/cyclonedx-npm@7.0.1` live in `gate/tools/`, not in candidate `package.json`):

| Package | Version | License | Purpose |
|---|---|---|---|
| typescript | 6.0.3 | Apache-2.0 | Strict static type checking |
| eslint | 10.15.0 | MIT | Static code linting |
| typescript-eslint | 8.74.0 | MIT | TypeScript ESLint parser and rules |
| dependency-cruiser | 18.9.0 | MIT | Hexagonal architecture dependency rules |
| vitest | 5.1.2 | MIT | Unit, contract, acceptance, and scenario test runner |
| ajv | 8.20.0 | MIT | JSON Schema 2020-12 contract validation |
| ajv-formats | 3.0.1 | MIT | JSON Schema format validation |
| json-schema-to-typescript | 16.0.0 | MIT | Generate TypeScript contract types from schemas |
| zod | 4.6.7 | MIT | Runtime schema validation |
| fastify | 5.12.8 | MIT | Control-plane HTTP server |
| pino | 10.4.0 | MIT | Structured JSON logging adapter |
| yaml | 2.9.1 | ISC | `config.yaml` and Compose YAML parsing |
| ulid | 3.0.2 | MIT | Monotonic sortable identifiers |
| pg | 8.23.1 | MIT | PostgreSQL client |
| @openfeature/server-sdk | 1.23.0 | Apache-2.0 | Server-side OpenFeature flag client |
| @openfeature/core | 1.12.0 | Apache-2.0 | OpenFeature core types and evaluation API |
| @earendil-works/pi-agent-core | 1.6.1 | MIT | Agent turn loop runtime (C5 reasoning ACL) |
| @earendil-works/pi-ai | 1.6.1 | MIT | LLM provider adapters and faux runtime (C5 reasoning ACL) |
| @redocly/cli | 2.83.0 | MIT | OpenAPI contract linting |

## Runtime tools

| Tool / Image | Version / Digest | License | Source |
|---|---|---|---|
| Node.js base image | `node:26.13.1-trixie@sha256:f8e5d4bb28fa55c74f1345166a082a10b7c68f22304350c1ce0d18358ae94996` | MIT | Docker Hub official `node` |
| PostgreSQL image | `postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d` | PostgreSQL | Docker Hub official `postgres` |
| gitleaks | `v8.30.1` (host/gate binary; sha256 pinned per C1 design §6) | MIT | https://github.com/gitleaks/gitleaks |
| bubblewrap (`/usr/bin/bwrap`) | Linux host OS package (`--ro-bind / / --unshare-net` confinement for `release:check` & precheck) | LGPL-2.0-or-later | https://github.com/containers/bubblewrap |

## Model

- Default provider (`CIMEDIC_LLM_PROVIDER`): `anthropic`
- Default model (`CIMEDIC_LLM_MODEL`): `claude-sonnet-4-6`
- Provider API key environment variables: `ANTHROPIC_API_KEY` (default for `anthropic`), `OPENAI_API_KEY` (when `CIMEDIC_LLM_PROVIDER=openai`), `DEEPSEEK_API_KEY` (when `CIMEDIC_LLM_PROVIDER=deepseek`)
- DeepSeek live demo: `CIMEDIC_LLM_PROVIDER=deepseek`, `CIMEDIC_LLM_MODEL=deepseek-flash`, `DEEPSEEK_API_KEY=<key>`. Account: [platform.deepseek.com](https://platform.deepseek.com), Pay-as-you-go balance at least `$1` / `¥1`. A dual-scenario demo uses about 10k–25k tokens and costs less than `$0.02`.
- Quickstart overrides (same demo command): `CIMEDIC_LLM_PROVIDER=anthropic` with `ANTHROPIC_API_KEY`; `CIMEDIC_LLM_PROVIDER=openai` with `OPENAI_API_KEY`; `CIMEDIC_LLM_PROVIDER=deepseek` `CIMEDIC_LLM_MODEL=deepseek-flash` with `DEEPSEEK_API_KEY`; `CIMEDIC_LLM_PROVIDER=scripted` with no key.
- Temperature: `0` (deterministic decision sampling)

## Super-agent tools

The Super-agent is restricted to exactly 7 structured decision tools (C1-CON-06) and 4 read-only inspection tools (C5):

- **Decision tools (7)**: `classify`, `submit_plan`, `dispatch`, `retry`, `replan`, `finish`, `stop`
- **Read-only tools (4)**: `get_goal`, `list_tasks`, `get_task_result`, `read_evidence`

## Commands

- `npm test` — run Vitest suites
- `npm run setup` — initialize `.env` with local dev secrets (mode `0600`)
- `npm run quickstart -- --detach` / `--stop` — validate config and start/stop local host
- `npm run cli -- <command>` — CLI entry (`factories`, `trap`, `demo`, and upstream Goal commands)
- `npm run scenario:coverage -- --report <file>` — verify every C8 deterministic scenario passed exactly once
- `npm run trap:check -- --m9` — reconcile Trap Pack inventory, manifest, chains, evidence, and `RESULTS.md`
- `npm run docs:check` — verify README, `.env.example`, `AGENT.md`, `SAFETY.md`, `THREAT-MODEL.md`, and publishing safety
- `npm run onboarding:check -- --offline` — run clean-clone onboarding check
- `npm run release:check -- --code-sha <sha>` — read-only pre-release verification
