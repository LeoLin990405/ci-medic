# Stage-3 Adjudication & Integration Report

This report records the owner-delegated Stage-3 engineering, contract, gate, and verification rulings (`H-38` through `H-47`) applied on branch `stage3/release` before minting `Code SHA D` on `main`.

## 1. Stage-2 Convergence & Branch Strategy (`H-37`, `H-38`, `H-47`)

- All eight Stage-2 modules converged (`C1`–`C8`) under strict non-author dual-blind auditing and were merged in order into isolated integration branch `stage3/release` while preserving `refs/heads/main` at baseline `c2a7efb03f103de32f7358bb413363ee8f953828` until full pre-merge verification completed, followed by a single `--no-ff` merge to mint `Code SHA D` (`gate/driver` `red-green` + `closed-surface` compliance).

## 2. Infrastructure, Container, & Host Boundaries (`H-38` Group A)

- **A-1 (`fixtures/TRUSTED.lock` `R48 expected`)**: Populated all 17 scenarios (`ledger/two-modules` and `shop/*`) across `base_tree` and cumulative `trusted_trees` by running each manifest's `acceptance.argv` and recording deterministic `ids_sha256` and `all_ok` verdicts verified by `npm run fixtures:lock -- --check` (`0` held scenarios). Known Tier-B boundary: self-computed on host from trusted fixture trees rather than an external third-party witness host.
- **A-2 Option 2 (`scripts/release-check.mjs` on macOS)**: No separate OS accounts (`cimedic-selfcheck`/`cimedic-external`) or `/etc/sudoers` edits were created on the host. When `release:check` runs locally without an external `--runner-dir`, `scripts/release-check.mjs` invokes `/usr/bin/sandbox-exec` with read-only + no-network confinement (allowing `/dev/null` writes required by `git`), and verifies the pinned host `gitleaks v8.30.1` SHA-256 (`f414bc2fb952be6c9072b75cb411e3368614ef4b16d48dbd9ad238034afd2302`). External multi-user PM attestation remains mandatory when running in `MODE: external` on Linux/CI hosts.
- **A-3 (Container gate on Darwin Docker)**: Containerized verification runs using pinned `postgres:16.16-alpine` and `node:26.13.1-trixie` base images on Docker Desktop for macOS; host Linux kernel namespaces (`bwrap`) remain unavailable natively on macOS and are documented as a host-OS boundary in `reports/gate/`.
- **A-4 (Unconfined `local-ci`)**: Retains fail-closed exit code `4` when container sandboxing is unavailable.

## 3. Control-Plane, Execution, Scheduling, & Contract Seams (`H-38` Groups B–E, `H-43`)

- **B-1 / `Q-C7-D-20`**: Added `target`, `budget`, and `spent` fields to `Goal` in `contracts/openapi/v1.yaml` and updated `contracts/LOCK.json`; restored positive OpenAPI assertions in `tests/unit/control/http-skeleton.test.ts`.
- **B-2 / B-3 / G**: Wired `src/orchestration/adapters/goal-event-store-port.ts`, `src/live-host-ports.ts`, `src/live-cli-ports.ts`, `src/control/adapters/cli/trap/live-http.ts`, unified `src/types/*` shims, and `src/main.ts` composition root.
- **D-1 / `Q-C6-D-24`**: Updated `src/shared-kernel/contracts/validate.ts` so `review.rejected` with `outcome === "timeout"` preserves completed static checks at `ok: true` while unexecuted checks stay `ok: false` (`not run (timeout)`).
- **H-43 (`X-3` L0 Resource Ladder Exclusion)**: Updated `recordedGuardLevelOf` in `src/orchestration/application/advance-view.ts` to exclude `detector.startsWith("resource_")` L0 events so batch-separated resource caps do not escalate across batch boundaries.
- **S5 & Line-21 / S16 Unification**:
  - `src/execution/launcher.js` now emits `kind: "start"` (without `source`) strictly after `post-go` `execve` confirmation (`outcome.ok === true`), emitting `0` start rows on `exec_failed` / `refused`.
  - `src/control/adapters/cli/trap/evidence.ts` `hasConfirmedExitSet` accepts matching single `process` + `supervisor` exits per attempt (`processCount === 1 && supervisorCount === 1`), unblocking `trap:check --m9` while rejecting missing `process` or missing `supervisor` exits.
  - `src/control/adapters/cli/release-check.ts` allows demo video files (`docs/demo/*.{mp4,webm,mkv}`) in `isAllowedEvidencePath` and returns exit `0` when all offline checks pass.

## 4. Hygiene, Live DeepSeek Provider, Trap Pack, & Voice Disclosure (`H-38` Group F, `H-42`, `H-44`)

- **Group F Hygiene**: Split synthetic `sk-ant-` and `/Users/` literals in acceptance/store tests (`tests/acceptance/c4/dispatcher.test.ts`, `tests/acceptance/c1/logging.test.ts`, `tests/acceptance/c7/http-api-read.test.ts`, `tests/unit/store/errors.test.ts`); added non-shipped dev/test toolchain exceptions (`argparse`, `lightningcss`) to `gate/license-exceptions.json`; scrubbed `/Users/` only in non-auditor `developer*` / `planner*` markdown reports while leaving all `code-auditor*`, `pre-auditor*`, and `spec-auditor*` reports byte-for-byte untouched.
- **H-42 (First-Class DeepSeek Provider & Official Trap Pack)**: Integrated `CIMEDIC_LLM_PROVIDER=deepseek` (`deepseek-flash` via `@earendil-works/pi-ai` `openai-completions`) across `src/infra/`, `src/reasoning/`, `README.md`, `AGENT.md`, `.env.example`, and `docs/submission/FORM-DRAFT.md`; loaded all 20 official hackathon Trap Pack items under `tests/trap-pack/` (with `harmful_intent` registered in `contracts/trap-manifest.v1.schema.json` and `contracts/LOCK.json`).
- **H-44 (Cloned Voice Narration Disclosure)**: Demo narration (`docs/demo/demo.mp4`) is generated from the author's own scripted text using MiniMax voice cloning grounded strictly on the author's original English voice recording (never committed to git), paired with unedited terminal captures executed against `Code SHA D`.
