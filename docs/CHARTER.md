# Charter

CI Medic watches a failing continuous-integration run and tries to make that run pass again, inside a scope the operator already allowed.

C1 is the closed contract surface and the shared kernel. It does not run a model, a worker, or a database migration. Later changes (C2 through C8, and the deferred c2b, c3b, c6b, c8b slices) implement behavior on top of the types, ports, and gate defined here.

What C1 will not do:

- It will not infer a model provider from which API key happens to be set.
- It will not turn on `worker.real` or `sandbox.container` before c6b. Those flags fail startup.
- It will not connect `decision.v1` to a live model. That stays blocked until C5's E0 delivery (see `docs/PROCESS.md` once D12 lands).
- It will not treat a self-check gate receipt as a merge credential.
