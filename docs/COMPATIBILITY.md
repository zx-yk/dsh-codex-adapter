# DSH compatibility

| DSH host | Status | Continue / message |
| --- | --- | --- |
| `0.2.2-rc.5` | tested | supported |
| `0.2.2-rc.1` … current | supported | supported |
| `0.2.2-rc.5` … newer | untested | expected; verify on the host |
| < `0.2.2-rc.1` | legacy | unavailable; ordinary dispatch still works |
| unknown | unknown | fail closed only when the host API is missing |

`dsh_worker_continue` needs `agents.resume` for a cold continuation and a live
agent for a warm one. `dsh_worker_message` needs `agent.steer`. When the host
does not expose them, the tools return a clear error instead of silently
starting a new, amnesiac worker.

The hub `/doctor` response includes:

```json
{
  "host": {
    "version": "0.2.2-rc.5",
    "tested": "0.2.2-rc.5",
    "minimum": "0.2.2-rc.1",
    "status": "supported",
    "continue_supported": true,
    "message_supported": true
  }
}
```
