[Issue #56 — Bound managed-agent runs with turn and Bash time limits](https://github.com/ghita/durable-subagents-pi-extension/issues/56)

## Why the change
Managed-agent children could wait indefinitely on repeated model/tool rounds or a long-running Bash command, so this adds configurable finite run and command bounds.

## Special things to note
- The limits apply only to newly spawned named and workflow-private agents; the outer Pi conversation is unaffected.
- `maxTurns` is a per-run bound, while Bash timeouts are per-command durations in seconds; defaults are 100 turns, a 120-second default Bash timeout, and a 300-second hard maximum.
- Preset `maxTurns` overrides the extension-wide value and, like the setting, must be a positive safe integer.

## Change outline

**Effective settings become child-only execution policy**

```json
{
  "durableSubagents": {
    "maxTurns": 100,
    "bashTimeoutSeconds": 120,
    "bashMaxTimeoutSeconds": 300
  }
}
```

```text
openManagedSessionRuntime
  pi.getSettings()
    readManagedAgentExecutionPolicy
  named spawn / workflow-private ctx.agent
    maxTurns = preset.maxTurns ?? policy.maxTurns
    if child has Bash:
      timeout = min(requested ?? default, maximum)
      -> Durable Bash tool -> timeout error on expiry
    turn_limit
      -> settled no-answer report / workflow outcome
```

```text
src/
├── managed-agent-policy.ts       # validate settings and wrap Bash
├── runtime.ts                    # load policy from Pi effective settings
├── agent-service.ts              # apply limits to child conversations
├── presets.ts                    # support per-preset maxTurns
├── test/                          # policy, timeout and settlement coverage
├── README.md                     # user configuration and behavior
└── docs/agents/agent-files.md    # preset maxTurns reference
```
