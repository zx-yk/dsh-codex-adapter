# Known issues / 待确认问题

This file records review findings that are **not confirmed bugs**. Each item
lists what would confirm or dismiss it; delete the item once it has been
checked on a machine with the required environment.

## Open

### 1. Windows CLI workers cannot start when the CLI resolves only to a .cmd shim

- Files: `src/cli-workers.mjs` (`startCliJob`, `spawnImpl(profile.cli, …)`)
- Status: confirmed on Node 25.2.1 / Windows 11 — but only for the npm-shim
  case, which no shipped default hits (`agy` / `grok` install as .exe there)
- Evidence: `spawn('foo', …)` with `foo.cmd` on PATH fails `ENOENT`;
  `spawn('<abs>\\foo.cmd', …)` fails `EINVAL`. Node cannot start a batch
  file without a shell, and `detached: true` + `shell: true` would make the
  task text shell-interpreted, which is worse than refusing.
- Why it may matter: a user whose CLI is a `.cmd` shim (typical for npm/bun
  global installs) gets `spawn-failed` with no hint that the shim is the cause.
- Possible fix if it bites: resolve the command through `PATHEXT` and, when
  the target is `.cmd`/`.bat`, spawn `process.env.ComSpec` with
  `/d /s /c` and pre-quoted arguments; keep the tree kill that ships now.

### 2. `verify:guardrails` only runs on POSIX

- Files: `scripts/verify-wpc9-guardrails.mjs`, `scripts/fake-agy.sh`
- Status: environment limitation, by design of the test double
- Why it matters: the end-to-end recursion-guard / cwd-lock checks need a
  fake `agy` on PATH. The double is a shell script, which Windows cannot
  execute through `spawn` (see item 1). The script now exits 2 on win32 with
  that explanation instead of reporting 13 confusing dispatch failures.
- How to cover Windows: the same invariants are unit-tested in
  `tests/cli-workers.test.mjs` and `tests/cwd-lock-*`; run the full
  guardrail drive on Linux/macOS (or the release workflow) before a release.

## Resolved

### Windows CLI kill left the real CLI process running (fixed in 0.2.9)

- Files: `src/cli-workers.mjs` (`killGroup`, `taskkillTree`, `taskkillArgs`)
- Confirmed: the Windows branch signalled the direct child only. `agy` /
  `grok` start their real work in a grandchild (shim or in-process language
  server), so a timeout/cancel marked the job failed, released the cwd lock,
  and left a writer alive in the same workspace.
- Fix: `taskkill /PID <pid> /T /F` on win32 (a `SIGKILL` backstop remains
  for a refused taskkill). The argument builder is a pure function and the
  tree kill is injectable, so `tests/cli-workers.test.mjs` pins the behaviour
  on any platform without spawning anything.

### Older findings (2026-11-23, confirmed with fixtures)

- **TOML array-of-tables** — `tomlTableName` now recognises `[[...]]`, so a
  child such as `[[mcp_servers.dsh-adapter.env]]` is removed with its parent.
  Covered by `tests/codex-mcp-table.test.mjs`.
- **History loading race** — `loadHistory` is sequence-guarded; a slow earlier
  response can no longer overwrite a newer one or clear its loading flag.
- **Mixed-separator `abbrevPath`** — home and cwd are compared with normalized
  separators and the suffix keeps the cwd's separator. Covered by
  `tests/jobs-view.test.mjs`.
- **Skipped TOML tests** — `python3` on Windows is often a `.cmd` shim that
  `spawnSync` cannot launch; the tests now use `python` there, so the
  `tomllib` round-trip suite runs instead of being skipped.
- **`needs_input` disposal race** — while `job.disposing` is true, the hub
  view marks it and `settledHubLockIds` keeps the cwd lock; the flag clears
  only after `dispose()` settles. Covered by `tests/worker-question.test.mjs`
  and `tests/cwd-lock-settled.test.mjs`.
