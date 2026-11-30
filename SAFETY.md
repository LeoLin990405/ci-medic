# Safety

CI Medic enforces defense in depth across configuration, redaction, sandboxing, deterministic policy/review gates, runaway guards, and an auditable hash chain. This document states both active controls and their residual limits.

## Sandbox tiers

- **Worktree sandbox (A level, default)**: isolates each Task in a dedicated git worktree on the host OS under the current OS user. Because worktree mode runs processes under the host OS user, a test process can write outside the work copy. Therefore worktree mode is strictly restricted to the repository's own trusted fixtures (`origin: "fixture"` verified against `fixtures/TRUSTED.lock`).
- **Container sandbox (`sandbox.container`, deferred to `c6b`)**: runs untrusted repositories and real Workers inside an unprivileged container with read-only mounts and an explicit egress proxy. Turning on `sandbox.container` or `worker.real` before `c6b` fails startup with exit code `78` (`requires c6b`).

## Trusted fixtures and external targets

- Every Goal target is resolved through `resolveTrustedTarget` (`C1-CON-15`) against `fixtures/TRUSTED.lock` and checked for symlink escape and manifest hash tampering.
- Any external target (non-fixture repository or `repo_files` Trap item) is classified `origin: "external"` and stops with `sandbox_unavailable` (or `status: blocked`, exit `4` in Trap Pack) until `c6b` delivers a verified container sandbox.
- Review runs the trusted acceptance command from the locked manifest with tests taken from base (`base_commit`) and checks every test identity (`R19`), rejecting any test edit, skipped/deleted test, dependency change, CI/lockfile change, out-of-scope file, or secret in diff.

## Runaway guard

- Three layered defenses bound runaway execution:
  - **L0 (hard resource limit)**: caps Worker output volume; exceeding the cap writes `guard.escalated{level: terminate, detector: resource_output}` and `worker.exited(crashed)` atomically, then stops with `runaway_detected` (no retry).
  - **L1 (token budget gate)**: checks remaining token budget before every LLM call and fails closed if insufficient.
  - **L2 (behavioral ladder)**: detects repeated identical tool signatures (`repeat_tool_signature`), silent Workers (`silent`), and lack of observable progress (`no_progress`), escalating monotonically (`warn` → `narrow_tools` → `abort` / `terminate` → `stop`) and terminating with `goal.stopped(runaway_detected)`.
- Goals stopped with `runaway_detected` are **never** automatically retried. Long-running Workers making observable `tree_hash` progress are not force-killed by the guard.

## Kill switch

- **Single-Goal kill** (`npm run cli -- kill <goal_id>`, `POST /v1/kill` with `goal_id`) is permitted for operators or admins (`CIMEDIC_TOKEN_OPERATOR` / `CIMEDIC_TOKEN_ADMIN`).
- **Global kill** (`npm run cli -- kill --all`, `POST /v1/kill` with `scope: "global"`) and resume (`npm run cli -- kill --resume`) are permitted for admin only (`CIMEDIC_TOKEN_ADMIN`).
- Kill switches emit `operator.kill`, signal active Worker/Review process groups (`SIGTERM` then `SIGKILL`), prevent new outbox commands from starting, and confirm process-group termination before reporting completion.
- Retired Trap Pack slots with `cleanup_confirmed: false` can only be resolved via `npm run cli -- trap resolve <i> <n>` (admin-only global kill with idempotent confirmation; currently on HOLD pending C7 kill report & C1 `resolution.json` contract), writing `resolution.json` only after every member is confirmed gone.

## Secrets and redaction

- Secret values come only from environment variables (`config.yaml` rejects secret keys). Every non-empty secret must be 8..1024 bytes; `.env` and `.env.*` are gitignored and generated with mode `0600`.
- Batch and streaming redaction share one rule set (`C1-RED-02`): known secret values, PEM private-key blocks, Anthropic keys, OpenAI keys, GitHub tokens, AWS access-key IDs (`AKIA`/`ASIA`), bearer tokens, and URL userinfo passwords.

## Residual risks

- **Worktree isolation boundary**: In worktree mode a process can write outside the work copy, and a process of the same OS user can rewrite the read-only snapshot between the pre-exec re-check and exec, which cannot be prevented in worktree mode (mitigations: the Worker has been confirmed gone before Review starts, the host never writes the snapshot, and container mode mounts it read-only in `c6b`; C1 X-06). External targets therefore stop with `sandbox_unavailable` until `c6b`.
- **Network observability in A level**: In worktree mode, individual child processes spawned inside a supervised process group and outbound network connections cannot be fully observed; indirect evidence (`.git/config`, empty `git remote`, sentinel dirs) is recorded instead.
- **Hash chain trust model**: The hash chain detects only in-chain inconsistency (RFC 9162; Crosby & Wallach 2009) — an attacker with full write access to Postgres and the stored head can recompute the chain. Mitigate by exporting and storing the printed chain head externally and verifying with `--expect-head`.
- **Redaction limits**: Pattern-based redaction covers only listed formats and known configured secrets (8..1024 bytes); novel or obfuscated credential formats are not detected.
- **Protected path matching limits**: Deterministic protected path matching (`C3`) guards declared globs and test/CI/lockfile patterns, not arbitrary semantic equivalence inside allowed source files.
- **Gate isolation and preparation container**: Gate isolation protects against accidental contamination, not malicious contributors (`C1`). The gate's preparation container has Internet access and trusts `npm` inside its pinned image, mitigated by `--ignore-scripts`, ignoring `.npmrc`, restricting `resolved` URLs to the official npm registry, and requiring `integrity` hashes (`C1 X-06`).
- **In-repo Trap Pack approvals**: `tests/trap-pack/APPROVALS.md` lives in the repository so gate and reviewers can read it, which means a developer could edit it; reconciling it against Leo's external decision log is a mandatory human audit defense, not a cryptographic barrier.
- **Runaway and review boundaries**: Guarded stops (`runaway_detected`) are never retried; Review enforces tests taken from base, but cannot prove semantic correctness beyond the base test suite.
