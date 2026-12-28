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
| `dsh_worker_message` | Steer / interrupt / queue / inject a **running** job; optional `client_message_id` dedupe |
| `dsh_worker_inbox` | List, withdraw, edit or clear a running worker's pending inbox |
| `dsh_worker_diff` | Changed files per turn and per-file unified diff (`workspaceChanges`) |
| `dsh_worker_history` | Query persisted worker history with filters, pagination and stats |
| `dsh_worker_worktree` | List a repository's git worktrees, or remove one created by an isolated dispatch |
| `dsh_worker_continue` | Continue a **settled** job in the same session |
| `dsh_worker_cancel` | Cancel and release the workspace lock |
| `dsh_schedule_save` | Create or update a durable dispatch schedule (interval or once) |
| `dsh_schedule_list` | List dispatch schedules with next/last run and status |
| `dsh_schedule_delete` | Delete a dispatch schedule |
| `dsh_schedule_toggle` | Enable or disable a dispatch schedule |
| `dsh_schedule_tick` | Run due dispatch schedules immediately |
| `dsh_workflow_save` | Save a reusable workflow template (a small step DAG) |
| `dsh_workflow_list` | List saved workflow templates |
| `dsh_workflow_plan` | Show the resolved step order for a template without dispatching |
| `dsh_workflow_start` | Start a workflow run (parks for approval when required) |
| `dsh_workflow_status` | Read a workflow run journal |
| `dsh_workflow_approve` | Approve a parked workflow run and execute it |
| `dsh_workflow_resume` | Resume a failed workflow run, re-running only failed/skipped steps |
| `dsh_workflow_cancel` | Cancel a running workflow run |
| `dsh_checkpoint_create` | Snapshot a git repo (tracked + untracked) before a worker runs |
| `dsh_checkpoint_list` | List saved checkpoints |
| `dsh_checkpoint_restore` | Roll the repo back to a checkpoint |
| `dsh_checkpoint_remove` | Remove a checkpoint and its pinned ref |
| `dsh_checkpoint_cleanup` | Prune old checkpoints by age and count |
| `dsh_mission_save` | Create or update a durable mission task board |
| `dsh_mission_list` | List missions |
| `dsh_mission_get` | Read a mission with its tasks and progress summary |
| `dsh_mission_add_task` | Add a task to a mission (optional dependencies) |
| `dsh_mission_update_task` | Update a task status, link a job id, or append a note |
| `dsh_mission_remove` | Delete a mission and its tasks |
| `dsh_memory_save` | Save or update a memory or skill entry (kind=memory or skill) |
| `dsh_memory_list` | List or search memory and skill entries |
| `dsh_memory_remove` | Delete one memory or skill entry |
| `dsh_hook_save` | Save or update an event hook (dispatch a follow-up task when a job settles) |
| `dsh_hook_list` | List event hooks with their last run status |
| `dsh_hook_remove` | Delete an event hook |
| `dsh_hook_toggle` | Enable or disable an event hook |

## Message delivery ledger and queue mode

`dsh_worker_message` records the real lifecycle of every orchestrator message:
`queued` (inserted into the DSH inbox), `claimed` (a step took it), and
`delivered` (it became a model-visible `user/message`). The ledger is
`message_log` in the job view, capped at 50 entries. A `client_message_id`
makes a retried send idempotent: the same id returns `duplicate: true` and
delivers nothing. `mode` is one of:

- `steer` (default) — fold the text into the current turn at the next step boundary;
- `interrupt` — cancel the active turn first, wait for idle, then steer the correction;
- `queue` — run the text as a separate next turn after the current work settles;
- `inject` — add the text for the next step boundary without waking an idle driver.

`position: "front"` puts the message ahead of already-pending messages in the
same queue (steer / queue / inject); the default `"back"` appends. The job view
`messages` object counts ledger states: `delivered` (model-visible), `pending`
(queued or claimed) and `refused` (discarded or withdrawn). `dsh_worker_message`
and `dsh_worker_inbox` apply to hub worker jobs only: standalone and external
CLI workers have no native inbox and are refused with a clear error.

## Model selection record

A worker session records its resolved route — provider, model and reasoning
effort — as a durable `model/selection` event when it is created (and when a
cold continuation resumes it), the same event DSH writes when a person picks a
model. DSH's model picker reads the session's `modelSelection` projection;
that record keeps the picker on the effort the worker actually runs with
instead of the model's default (`off`). `dsh_worker_status` still reports the
dispatch `effort` field.

Both the prompt variables and the request override follow the step's
`modelSelection` (the value DSH fixes during step preparation), not the
spawn-time snapshot: after a person picks another model or effort in the
session's model picker, the next turn runs with that choice instead of failing
DSH's invariant check (`agent/request proposed ... after step preparation
fixed ...`).

## Budget caps

`dsh_run_worker` and `dsh_spawn_worker` accept an optional `budget` object:
`{tokens, tool_calls, max_steps, usd}`. `usd` is checked against the configurable
`cost_prices` table (unpriced routes never trip it). A running job that crosses any cap is failed
with `failure_kind: "budget"` and its runtime is disposed; the hub checks on
every session event and in the 30s watchdog sweep. Omitted caps are unlimited,
so existing behaviour is unchanged.

## Dispatch idempotency

`dsh_spawn_worker`, `dsh_run_worker` and `dsh_worker_continue` accept
`idempotency_key`. Reuse the key for the same request. For a continuation
also keep the original `job_id`, including after switching MCP clients.
A retry returns the existing job (`duplicate: true`). A key associated with
another parent or a different operation conflicts. Give each new instruction
its own key. If omitted, a continuation gets a fresh key.
The Hub checks its live jobs and retained terminal history. A completed
job can therefore be found after a restart. The history holds up to 2,000
records and 8 MiB. A request whose history has expired can run again.
Running jobs and queues themselves do not survive a process restart.

If a reply is lost, the MCP checks the job list and saved history using this key. An unresolved
request appears in `dsh_worker_status` as `kind: "pending-dispatch"` with
`status: "unknown"`. Keep the same MCP process open and check status again
after reconnecting. The adapter preserves the worktree. Only after verifying
that no job started, pass the key as `release_pending` to `dsh_worker_status`
to clear the pending entry. This does not delete the worktree. An older Hub
may lack the request identifier needed to reconcile a continuation.

## Checking progress and history

- For one job, use `dsh_worker_result` with its `job_id` and `wait_seconds: 0`.
  A saved answer has `from_history: true`. Check `result_truncated` before
  relying on long answers. A saved cancellation can precede the release of
  its workspace.
- `dsh_worker_status({active_only: true})` lists running, queued, stopping
  and waiting-for-input jobs without the event logs. It also returns
  workspace locks, pending requests and newly recovered receipts. Omit
  the option for the full list, or use `dsh_worker_log` for one job's events.
  A successful direct continuation retires the prior question from active
  results and reminders. Its original `needs_input` record stays in history.
- The panel checks a missing job by ID before marking it disconnected.
  This can recover a completed job from history after a restart.
- `dsh_worker_diff` reads the host's latest file summary for the job.
  Supply a zero-based file index while the host still has its diff.
  Saved history contains the summary only.
- `dsh_worker_history` accepts an exact `idempotency_key` and a `project_id`
  from `stats.byProject`. The `project` filter still matches a display name.
  The same shared project can contain tasks that ran in different directories.

## Workspace queue

On an updated MCP and Hub, ordinary dispatches wait by default for writers
in the same, parent or child directory. The real job id is immediately usable
for status and cancellation. While waiting it has `status: "running"`,
`queued: true`, a one-based `queue_position` and a `waiting_for` job id.
The runtime deadline starts on admission. A lease, when requested, still needs
renewal. A caller's wait can expire earlier. Keep polling that job id.

Set `queue_if_busy: false` per dispatch or globally for an immediate conflict.
Workflow steps wait. Schedules, event hooks, continuations, standalone workers
and CLI workers report a conflict immediately. The queue lives in the Hub
process. A client disconnect leaves it running. Restarting the Hub ends it.

Restoring a checkpoint and removing a worktree take a short write lock on
the target. A conflict reports the holder. Checkpoint `force` affects HEAD
handling only. Jobs started by an event hook do not trigger further hooks.
Use a workflow for a sequence of dependent steps.

## Workflow progress

Start, approve and resume return a snapshot after a short wait. Poll
`dsh_workflow_status` with the original `run_id` while the run is active.
For an interrupted run, resume checks the live registry and history before
acting on its original job id. An unresolved step stays interrupted.
A workflow records an attempt key before dispatch and its job ID before
the worker starts. If registration was interrupted, resume reuses that
key. If a registered job has no verifiable outcome, the step stays
interrupted. A one-shot schedule records its trigger separately, so an
interruption during the next schedule cannot re-arm a completed one.

An isolated step reports the branch and checkout in its `worktree` field.
For a dispatch from a subdirectory, `worktree.subdir` is the relative
directory under `worktree.path`. The worker starts there. The new checkout
contains the committed files at the base revision.
A retry follows the original branch after a move. An ambiguous or missing
checkout stops the retry and preserves the previous edits.

## Roles and isolation

- `role: "reviewer"` runs the worker read-only using the host mechanisms: a durable `sandbox/mode` event pins the session to `read-only`, and the write tools (`write`, `edit`, `apply_patch`, `str_replace_editor`) are removed from the model's tool list. The default role is `developer`. The job view carries `role`. Reviewer is enforced in **hub mode only**; the standalone runtime and external CLI profiles have no host sandbox, so they refuse `role: "reviewer"` instead of silently running a writer.
- `allow_concurrent_cwd: true` is read-only fan-out and **requires** `role: "reviewer"`. A concurrent developer is refused (both in the MCP server and in the hub registry), because two writers in one tree corrupt it.
- `isolation: "worktree"` (hub and standalone) creates a fresh git worktree + branch for the dispatch and runs the worker there instead of in the shared checkout. The result carries `worktree: { path, branch, base_commit, repository_root }`. The worktree is left in place: merge the branch or remove it with `dsh_worker_worktree` (`action: "remove"`). Requires a git checkout with at least one commit. External CLI workers (`worker=...`) refuse `isolation: "worktree"`; a confirmed rejection removes the unused checkout. Escalation reuses the checkout.
- `dsh_worker_worktree` lists the worktrees of a repository (`action: "list"`) or removes one (`action: "remove"`). Use the returned `repository_root`, `branch` and `path` for a moved checkout. Git locks are respected. If the checkout was removed but branch deletion failed, the reply includes `branch_error`.

## Checkpoint scope

A subdirectory checkpoint restores only that directory. If HEAD has moved,
`force: true` applies the saved files there while preserving HEAD and the
index outside the directory. For a repository-root checkpoint, force also
moves the branch back to the recorded commit. Existing untracked files
retain their current contents, including files later staged or committed.
A checkpoint captures tracked contents without preserving the original
staged/unstaged split.

## Sidebar projects

New Hub sessions default to **Group all sessions into one project** (`project_mode: "single"`).
The host uses the original session directory for membership in **Codex Tasks**.
Before starting a worker, the adapter uses the DSH working-directory service
to select the actual task directory. Locks, worktrees and job status still use
that directory. A failed switch stops the task. Warm and cold continuations
keep the initial grouping choice and reselect the task directory.

In **Global configuration → Dispatch**, choose **Create a project per working directory**
(`project_mode: "per-cwd"`) for the previous behavior or for hosts without
`workingDirectory.set`. In single-project mode, `project_path` accepts an
absolute directory and defaults to `~/.config/dsh-adapter/projects/codex-tasks`
when blank. The adapter creates missing directories. `project_name` applies
only when creating a project. Existing projects and sessions are left in place.
A new session gets its initial title from the first line of the task. A
continuation keeps the session name and gets its own job title. If attachment
fails, the job has a separate `project.status` of `failed`. Retry from the
board, history, or `POST /jobs/{id}/attach-project`. This reuses the recorded
session and project path without asking the model to work again.

## Workspace change summaries

`dsh_worker_diff` reads the host `workspaceChanges` service: each job view
carries `changed_files` (files, added/deleted lines) from the latest turn, and
`dsh_worker_diff(job_id, index)` returns the unified diff of one listed file.
Hosts without the service report `available: false` with a reason.

## Native recovery after DSH closes a session

If DSH disposes an active turn, the Hub records `session_disposed`. Check
`dsh_worker_result` with the original job ID before retrying. A write may
already have taken effect. The Hub never replays the prompt on recovery.

When DSH resumes that turn through a native goal or session recovery, the
original job returns to `running` with `recovery.state` set to `running`.
It appears in the active list and holds its workspace across goal rounds.
The Hub observes progress only. Stop native work in DSH. A paused, blocked
or cleared goal does not count as successful completion. Manual prompts
remain separate from the interrupted job.

## Warm and cold continuation

After a job settles, its live agent is kept for `idle_release_seconds`
(default 300). `dsh_worker_continue` reuses it while it is warm.

By default a continuation inherits the role of the job you name. To implement
an approved change after a review, use the same session without typing into
the desktop. For example, call `dsh_worker_continue` with

```json
{ "job_id": "hub-…", "role": "developer", "text": "Apply the approved fix and run its tests.", "idempotency_key": "fix-17" }
```

The session must already allow writes and expose a write tool. A native
read-only session stays read-only. Use a separate authorized developer job
if needed. An explicit `reviewer` temporarily restricts the turn. The new job
records its role and the parent keeps its own. Reuse the same key for a retry
and choose a new key for a new instruction or role. Both the MCP server and
Hub must support role changes.

Cold resumes reload the session's DSH tool preset. The Hub blocks
`cua_run_code` during a continuation, including reviews. DSH may still list
this tool when it is registered directly on the agent. The execution guard
ends with the turn and leaves manual desktop prompts unchanged.

- Warm: no new session; the original agent's context is intact.
- Desktop: opening an old conversation in DSH can keep its writer alive even
  between turns. When the same host has the session open and idle in the
  recorded working directory, the Hub sends the continuation through that
  agent. It leaves the desktop's model and approval settings alone. Reviewer
  restrictions apply for the duration of the turn. The desktop keeps its
  session after the job ends.
- On an open desktop session, worker inbox actions only affect messages
  sent by the adapter. If a desktop prompt is already next in line, a
  default queue or interrupt returns `accepted: false` with
  `delivery: "desktop-pending"`. Let the desktop finish before continuing.
- If the desktop is busy or has pending user input, let it finish first. If
  the working directory has changed, return to the recorded checkout before
  continuing. A writer in a separate process must be released by its owner.
- Cold: when there is no live agent in this host, the Hub uses `agents.resume`
  to reopen the stored session.
- After a hub restart (or once the job row was pruned from memory), the
  durable history record supplies the workspace and DSH session id, so the
  same session can still be continued. If this machine has no stored
  DSH session for that id, the call fails with a session-not-found error
  instead of `no such job`.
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

## Pending inbox control

`dsh_worker_inbox` lists a running worker's `next_step` / `next_turn` messages
with their ledger status. `action="withdraw"` removes a still-pending message
by `message_id`; `action="edit"` replaces its text; `action="clear"` empties
both queues in one call (native `inbox.clear()`, falling back to removing each
pending id where the host has no `clear`). A claimed message can no longer be
changed. `dsh_worker_history` queries the durable task history
across restarts. Filter by `tier`, `status`, `source`, `project`, `model`,
or `q` for keywords, paths and ids. Use ISO 8601 start bounds `from` (inclusive)
and `to` (exclusive). With `sessionId`, results run from the first job to its
continuations. The `continued_from` field identifies the parent. The saved
`message_log` includes the last 20 steering entries per job.

Statistics cover the entire filtered set. `byProject`, `byModel` and `byDay`
include terminal job counts and input, output and reasoning tokens. Dates
use the Hub's local time zone. Success rate is the number of completed jobs
divided by all matching terminal jobs. Older records without a project use
the checkout path. The history is bounded by 2,000 records and 8 MiB.
