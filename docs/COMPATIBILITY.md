# DSH compatibility

| DSH host | Status | Continue / message |
| --- | --- | --- |
| `0.4.0-rc.1` | tested with adapter 0.2.41 | supported |
| `0.3.0-rc.5` | tested with adapter 0.2.40 | supported |
| `0.2.2-rc.1` … `0.3.x` (`< 0.4.0`) | supported | supported |
| `0.4.0-rc.1` through `0.4.x` | supported | supported |
| `0.4.0` prereleases before `rc.1` | outside the declared host range | untested |
| `>= 0.5.0-0` | outside the declared host range | untested |
| < `0.2.2-rc.1` | legacy | unavailable; ordinary dispatch still works |
| unknown | unknown | fail closed only when the host API is missing |

DSH checks `engines.dsh` before loading a plugin. If 0.4.0-rc.1 reports that the installed adapter is incompatible, upgrade the adapter to 0.2.41 or later and restart DSH. Reuse the existing desktop profile. The shared project and working directories need no migration.

`dsh_worker_continue` needs `agents.resume` for a cold continuation and a live
agent for a warm one. `dsh_worker_message` needs `agent.steer` for the default
`steer` / `interrupt` modes; `queue` uses `agent.followup` (or `agent.send`),
and `inject` uses `agent.inject` (or `agent.send`). `position: "front"` and
`dsh_worker_inbox` need the host inbox API (`inbox.prepend`, `inbox.remove`,
`inbox.replace`, `inbox.clear`). When the host does not expose them, the tools
return a clear error instead of silently starting a new, amnesiac worker.

The hub `/doctor` response includes:

```json
{
  "host": {
    "version": "0.4.0-rc.1",
    "tested": "0.4.0-rc.1",
    "minimum": "0.2.2-rc.1",
    "max_exclusive": "0.5.0",
    "status": "supported",
    "continue_supported": true,
    "message_supported": true
  }
}
```
