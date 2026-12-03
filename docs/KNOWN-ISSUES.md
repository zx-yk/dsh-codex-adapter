# Known issues / 待确认问题

This file records review findings that are **not confirmed bugs**. Each item
lists what would confirm or dismiss it; delete the item once it has been
checked on a machine with the required environment.

## Open

No open items. The two environment limitations recorded in 0.2.9 were
resolved in 0.2.10 — see below.

## Resolved

### Windows .cmd shims are refused with a precise diagnosis (0.2.10)

- Files: `src/cli-workers.mjs` (`cmdShimHint`, `spawnFailureMessage`)
- Confirmed: Node cannot start a batch file. `spawn('foo')` with `foo.cmd`
  on PATH fails ENOENT; `spawn('<abs>\\foo.cmd')` fails EINVAL.
- The obvious fallback — `cmd.exe /d /s /c` — was measured and rejected. A
  task is one large argument, and cmd.exe expands `%VAR%`, truncates at the
  first newline, and re-parses the shim's own `%*`; a task containing
  `100% done`, `%PATH%` or a newline arrives corrupted, not rejected. Every
  quoting strategy tried (backslash, doubled quotes, caret, cross-spawn
  escaping, with and without `windowsVerbatimArguments`) failed at least one
  of those payloads, so no shell fallback ships.
- What ships instead: the spawn failure now resolves the command through
  `PATHEXT`/`PATH` and, when the match is a `.cmd`/`.bat`, names that exact
  path and explains why it is refused. The user gets "install the CLI as a
  real .exe" instead of a bare ENOENT.
- Covered by `tests/cli-workers.test.mjs` (resolution is pure and injected,
  so the win32 branch runs on Linux CI too).

### `verify:guardrails` runs on Windows (0.2.10)

- Files: `scripts/verify-wpc9-guardrails.mjs`
- Confirmed: the Phase B double is a POSIX shell script, which Windows cannot
  spawn. That is a limitation of the *double*, not of the guardrails.
- Fix: Phase B is skipped on win32 with a printed notice; Phases A (origin
  guard + cwd lock, driving the real modules) and C (the real bundled server
  against an in-process mock hub) now run everywhere. `npm run
  verify:guardrails` exits 0 on Windows and covers the recursion guard, the
  same-cwd refusal with holder info, and lock release on settle.
- Still POSIX-only: the fake-CLI end-to-end dispatch (B3-B8). Those paths are
  covered on Windows by `tests/cli-workers.test.mjs`.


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
