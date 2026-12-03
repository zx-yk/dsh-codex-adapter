# Bug audit log — 10 rounds (0.2.11)

Ten independent audit rounds were run against this repository. Every confirmed
defect below was reproduced first, fixed, pinned with a regression test, and
then verified by the full gate set (`npm test`, `npm run verify`,
`npm run verify:guardrails`, `npm run smoke:pack`).

**Mechanism note.** The plan was one fresh subagent per round. Two subagent
launches were attempted and both died mid-run with an upstream provider error
(`Trae raw upstream returned no text or tool call`), leaving no closing
message. The audits were therefore performed directly by the lead agent, with
each round starting from a different subsystem and re-reading the code rather
than carrying forward the previous round's conclusions. The "fresh eyes" intent
was preserved by rotating the entry point and assuming at least two real bugs
per round; it was not preserved by process isolation, and that is a real
deviation from the original plan.

## Confirmed defects (11)

| # | Round | Area | Defect | Proof |
|---|---|---|---|---|
| 1 | 1 | `cwd-lock.mjs` | `releaseCwdLockByJobId` parsed lock files inside the loop but kept try/catch outside it: one corrupt `.json` aborted the scan **before the in-memory release ran**, wedging the workspace for the process lifetime. | Injected a corrupt lock next to a real one; in-memory lock survived the release. |
| 2 | 1 | `history.mjs` | `pruneIfNeeded` only checked the 8 MB byte cap; `MAX_RECORDS = 2000` never applied, so the file grew unbounded until 8 MB. | 3000 records, <1 MB, none pruned. |
| 3 | 1 | `package.json` | `files` shipped only `docs/images`, so every `docs/COMPATIBILITY.md` / `WORKER_SESSIONS.md` / `RELEASING.md` link in the READMEs 404'd for npm users. | `npm pack` listing; added a docs-link gate to `smoke-pack`. |
| 4 | 2 | `hub/index.mjs` | `spawn()` checked the cwd guard, then awaited `loader.await()` and `presets.resolve()` before registering the job — two concurrent spawns both passed the guard and both wrote one workspace. | Two concurrent `spawn()` calls with a yielding loader; added a synchronous re-check immediately before registration. |
| 5 | 3 | `vision-route.mjs` | `stripImages` tested "any transcript in this message" instead of "a transcript for this image": a message with two pictures where one was transcribed dropped **both**, silently losing the untranscribed one. | Two-image content, one transcript: second image vanished with no notice. |
| 6 | 4 | `hub/index.mjs` | `GET /jobs/:id/log` returned 404 for another writer's job while `/jobs/:id` and `/jobs` served the snapshot, so `dsh_worker_log` was unusable across processes. | Cross-writer log read returned 404. |
| 7 | 5 | `install/install.mjs` | `writeAtomic` left `.tmp-<pid>` behind on a failed rename (read-only config), and the raw EPERM was unactionable. | Read-only target: leftover temp file observed. |
| 8 | 6 | `status-shard.mjs` | `publish` wrote the shard in place; concurrent readers observed truncated JSON, which the reader swallows — the job silently vanished from the board. | 200/200 concurrent reads saw torn JSON; 0/200 after write-then-rename. |
| 9 | 7 | `hub-token.mjs` | `ensureHubToken` did read-then-write: two processes starting together each generated a token, the second write replaced the first, and the loser kept a token the hub rejected (401 forever). | Two concurrent calls returned two different 64-char tokens. |
| 10 | 8 | `history.mjs` | `jobs.mjs` and `hub/index.mjs` each snapshot `readHistoryIds()` at load and keep independent `recorded` sets, so one settled job was appended twice. | Same job id written as 2 lines. |
| 11 | 9 | `hub/index.mjs` | A rejected `dispose()` left `disposing=true` forever with **no retry**, so `hubViewTerminal()` never released the cwd lock and every later dispatch into that workspace was refused. | `disposing` stuck true, no retry path existed. |

Defect 11's own first fix was wrong (the retry branch could never run because
`sweepStalled` skips non-running jobs); that was caught and corrected in the
same round, and the retry path is now pinned by three tests.

## Rejected hypotheses (checked, not bugs)

- `acquireCwdLock.release()` operator precedence — verified correct across four
  holder combinations.
- `probeProvider` timeout leak — the abort fires and no unhandled rejection
  survives.
- `getJob` import completeness in `server.mjs` — imported and exported.
- TOML `[[array-of-tables]]` removal — the child table is removed with its
  parent and a preceding `command = "node"` is not touched.
- `cancelJob` lock release — the harness `finally` releases unconditionally.
- `parseWaitSeconds` boundary — rejects non-numeric input with 400.

## Gates (final, 0.2.11)

| Gate | Result |
|---|---|
| `npm test` | 186 tests, 185 pass, 1 skip, 0 fail |
| `npm run verify` | WPC10 + WPC14 pass |
| `npm run verify:guardrails` | Phases A/C pass on Windows, 0 failures |
| `npm run smoke:pack` | pass — plain npm install, zero `@deepseek-ai/*`, 11 tools, 15 README badges, docs links resolve |

Released as **0.2.11**: git `fbe8066`, tag `v0.2.11`, npm `latest`,
GitHub Release, and the local desktop profile all agree.
