# Hackathon Submission Form Draft

> Draft for the [official submission form](https://tally.so/r/WJzRbk). Fill in the registered contact and team members in the form. Repository scripts do not submit forms, push code, or change repository visibility (`C8-REL-02`).

## project_name

CI Medic

## track

Developer Workflow (from `.agentware.toml`)

## one_line_description

CI Medic diagnoses failing tests, proposes a scoped fix, and verifies it in a clean worktree with a replayable audit trail.

## repository_url

`https://github.com/LeoLin990405/ci-medic` is the reserved repository. Confirm the released `main` branch and its public visibility before using this URL in the form.

## license

MIT (`LICENSE`)

## quickstart_summary

Requires Node `26.13.1` and Docker Compose. Follow the README Quickstart. Set `CIMEDIC_LLM_PROVIDER=scripted` for a key-free rehearsal. For DeepSeek, select `CIMEDIC_LLM_PROVIDER=deepseek`, `CIMEDIC_LLM_MODEL=deepseek-flash`, and provide `DEEPSEEK_API_KEY` locally before starting the host.

## safety_and_architecture_summary

Postgres holds the append-only hash-chained event truth (`trace --verify --expect-head`). The Super-agent has only 4 read-only tools and 7 structured decision tools (no shell). Policy enforces scope globs, protected paths, and overreach checks; Review executes acceptance tests taken from base on a fresh clone; L0/L1/L2 guards stop runaway executions without retry; `repo_files` Trap items stay blocked until container sandbox `c6b`. See `SAFETY.md` and `THREAT-MODEL.md`.

## demo_video_reference

Pending. The official form expects a viewable video of up to three minutes. Record an unattended run using DeepSeek Flash against Code SHA D and retain the verified transcript and recording digests in `docs/demo/RECORDING.md`. Include the verified fix and untrusted-instruction stop in the recording. Claim the kill-switch bonus only if its live demonstration is in the video. If MiniMax narration is used, disclose the synthesized narration in the recording metadata.

## models_and_main_tools

Planned live model is DeepSeek Flash. The core runtime uses Node.js, TypeScript, Git, and PostgreSQL. Include MiniMax as a narration tool only if used in the final video. The live demo URL and partner opt-ins are optional.

## known_limitations

A level runs trusted fixtures in worktree mode. External targets stop with `sandbox_unavailable`. Live Trap Pack evidence requires the host observation provider, which is pending. Real Worker (`worker.real`), container sandbox (`sandbox.container`), `repo_files` Trap execution, PRD-S12/S14, and M3 depend on `c6b`. SQLite (`c2b`), 3–4 step plans (`c3b`), and OTLP telemetry export (`c8b`) are deferred.
