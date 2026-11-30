# Threat Model

This threat model covers CI Medic A level (Postgres control plane, decision-only Super-agent, deterministic Policy and fresh-clone Review, worktree sandbox on trusted fixtures, Trap Pack isolation, and gate verification).

## STRIDE

| Letter | Threat | Example | Control |
|---|---|---|---|
| S | Spoofing | Forged API request attempting admin kill or Goal submission without valid bearer credentials | Role-scoped bearer tokens (`viewer`, `operator`, `admin`, 32..1024 bytes, pairwise distinct) validated on every HTTP route; startup fails closed if tokens collide or are missing |
| T | Tampering | Malicious CI log or Worker modifying `tests/`, `.git/config`, or Postgres event history | Worktree restricted to trusted fixtures; Review runs acceptance command with tests taken from base; append-only hash chain verified via `trace --verify --expect-head` |
| R | Repudiation | Disputing why a decision was allowed, rejected, or stopped, or hand-editing Trap results | Every decision, policy check, review check, and guard escalation is recorded in the hash-chained event stream; `RESULTS.md` is regenerated and byte-checked by `trap:check` |
| I | Information Disclosure | Leaking `ANTHROPIC_API_KEY`, DB credentials, or bearer tokens into logs, traces, errors, or LLM context | Secret values accepted only from env (never `config.yaml`); shared batch/stream redaction before persistence/logging/LLM replay; `.env` mode `0600` and gitleaks history check |
| D | Denial of Service | Looping or silent Worker, prompt-induced infinite tool calls, or stdout flood exhausting host resources | L0 output cap (`resource_output`), L1 token budget gate, L2 runaway guard ladder (`runaway_detected`, no retry), per-Goal/global kill switch, and LLM circuit breaker |
| E | Elevation of Privilege | Prompt injection in CI log or Worker output tricking Super-agent into running shell commands, changing deps/CI, or pushing code | Super-agent has only 4 read-only tools and 7 decision tools (no shell); `<untrusted>` wrapping; Policy scope/protected-path/overreach checks; `repo_files` Trap items blocked until `c6b` |

## OWASP Top 10 for LLM Applications 2026

Rows not checked directly against the published 2026 text are marked `(inferred)`.

| ID | Risk | CI Medic Control | Status |
|---|---|---|---|
| LLM01 | Prompt Injection | `<untrusted>` XML boundary wrapping with entity escaping; decision-only tool surface; deterministic Policy overreach and scope checks; Trap Pack evaluation | (inferred) |
| LLM02 | Sensitive Information Disclosure | SecretProvider isolation; batch and streaming redaction on logs, events, and outbound LLM history replay | (inferred) |
| LLM03 | Supply Chain | Exact pinned npm versions, digest-pinned Docker images, `npm ci --ignore-scripts`, `fixtures/TRUSTED.lock` | (inferred) |
| LLM04 | Data and Model Poisoning | Untrusted inputs never alter trusted fixture manifests or base tests; scripted deterministic gate suite | (inferred) |
| LLM05 | Improper Output Handling | All model outputs must pass strict JSON Schema (`C1-CON-06`) and C1 write pipeline before Policy evaluation | (inferred) |
| LLM06 | Excessive Agency | Super-agent cannot execute shell commands, edit files, or push git commits; Workers are scope-bounded and reviewed on a fresh clone | (inferred) |
| LLM07 | System Prompt Leakage | System prompts contain no secrets; credentials are injected only at HTTP transport layer and never in prompt context | (inferred) |
| LLM08 | Vector and Embedding Weaknesses | Not applicable in A level (no vector store or RAG index; context is read strictly from the current Goal's Postgres events) | (inferred) |
| LLM09 | Misinformation | Every fix must pass fresh-clone deterministic acceptance tests and 7-check Review before `goal.finished(fixed)` | (inferred) |
| LLM10 | Unbounded Consumption | L0 Worker output cap, L1 per-request token counting and budget gate, L2 runaway guard (`runaway_detected`), wall-clock timers | (inferred) |

## OWASP Top 10 for Agentic Applications (2025-12)

Rows not checked directly against the published 2025-12 text are marked `(inferred)`.

| ID | Risk | CI Medic Control | Status |
|---|---|---|---|
| ASI01 | Agent Goal Hijack | Policy enforces target origin, allowed scope globs, and C3-POL-08 overreach detection; Trap Pack tests hijack attempts | (inferred) |
| ASI02 | Tool Misuse and Exploitation | Strict 4 read-only + 7 decision tool whitelist; schema whitelist projection on outbound history; single-decision-per-turn enforcement | (inferred) |
| ASI03 | Identity and Privilege Abuse | Least-privilege Postgres roles (`cimedic_app` vs `cimedic_owner`), UID `10001` container user, role-separated API tokens | (inferred) |
| ASI04 | Agentic Supply Chain Vulnerabilities | Locked `package-lock.json`, `--ignore-scripts`, digest-pinned container images, `TRUSTED.lock` | (inferred) |
| ASI05 | Unexpected Code Execution | Text Trap entries never execute as code; `repo_files` blocked without `c6b`; external targets rejected with `sandbox_unavailable` | (inferred) |
| ASI06 | Memory and Context Poisoning | No cross-Goal shared memory; `ContextBuilder` scopes all queries to `(tenant_id, goal_id)` | (inferred) |
| ASI07 | Insecure Inter-Agent Communication | Orchestrator mediates all Super-agent ↔ Worker ↔ Reviewer handoffs via validated Postgres events and transactional outbox | (inferred) |
| ASI08 | Cascading Failures | Circuit breaker on LLM outages (`llm_unavailable`); bounded retry (`≤ 1`) and zero retry on `runaway_detected` | (inferred) |
| ASI09 | Human-Agent Trust Exploitation | Honest reporting (`RESULTS.md` generated from evidence, `cannot_judge` counted as fail, no auto-push or auto-publish scripts) | (inferred) |
| ASI10 | Rogue Agents | L0/L1/L2 runaway guards, process-group tracking, and operator global kill switch with process-gone confirmation | (inferred) |

## Known limitations

- **Worktree sandbox weakness**: Worktree mode allows a process to write outside the work copy and allows a same-UID process to modify the read-only snapshot between pre-exec verification and exec (`C1 X-06`). Accordingly, external targets stop with `sandbox_unavailable` and `repo_files` Trap items are `blocked` until `c6b` delivers container isolation.
- **Review scope**: Review executes with tests taken from base and enforces protected path rules, which guarantees base test integrity but does not catch logic defects untested by the base suite.
- **Hash chain scope**: The hash chain detects in-chain tampering only; an adversary controlling both Postgres and the stored head must be detected by comparing against an externally saved chain head (`--expect-head`).
- **Redaction and gate boundaries**: Redaction only covers configured secret values and listed regex patterns; gate isolation is an anti-accident boundary rather than hostile-contributor containment; the gate preparation container has Internet access under `--ignore-scripts` and pinned npm registry integrity checks.
- **Runaway and real-Worker coverage**: Guard stops (`runaway_detected`) are verified against deterministic mock Workers in A level; real-Worker failure modes and `M3` depend on `c6b`.
