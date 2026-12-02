# Worker sessions (0.2)

A hub worker is a real DSH agent session, not a one-shot subprocess. The 0.2
surface lets an orchestrator follow, steer, continue and inspect that session.

## Tools

| Tool | Use |
| --- | --- |
| `dsh_spawn_worker` | Start a job and return its id immediately |
| `dsh_worker_result` | Wait for / read the final result |
| `dsh_worker_status` | Read the current view (`failure_kind`, tokens, route) |
| `dsh_worker_watch` | Follow live events with a cursor |
| `dsh_worker_log` | Read the bounded step/tool/text/turn event ring |
| `dsh_worker_message` | Steer a **running** job (`agent.steer`) |
| `dsh_worker_continue` | Continue a **settled** job in the same session |
| `dsh_worker_cancel` | Cancel and release the workspace lock |

## Warm and cold continuation

After a job settles, its live agent is kept for `idle_release_seconds`
(default 300). `dsh_worker_continue` reuses it while it is warm.

- Warm: no new session; the original agent's context is intact.
- Cold: after the idle release, the host's `agents.resume` is used when
  available; otherwise the call fails with a clear error.
- A new job is created with `continued_from = <previous job id>`.
- Continuing a running job is refused; use `dsh_worker_message` instead.

## Lease

`dsh_spawn_worker` accepts optional `lease_seconds` (60–3600). A job with a
lease is failed by the watchdog when the caller stops polling. Both
`dsh_worker_result` and `dsh_worker_watch` renew the lease.

## Failure kinds

`dsh_worker_status` / `dsh_worker_result` expose:

```text
failure_kind: timeout | stall | lease | cancelled | agent_error | turn_failed
```

`failure_kind` is additive; callers that only look at `status` keep working.

## Config

- `idle_release_seconds` (global config, 0–3600, default 300)
- `config_drift` in `dsh_worker_config` explains file-vs-session differences
