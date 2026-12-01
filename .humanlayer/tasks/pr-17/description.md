[Issue #15](https://github.com/ghita/durable-subagents-pi-extension/issues/15) · Closes #15

## Why the change
An explicitly requested preset typo could previously start an unconfigured all-tools agent, so this change makes preset selection fail safely while preserving intentional generic spawns.

## Special things to note
- An unknown or invalid `--preset` now errors; omitting a preset still creates a generic agent.

## Change outline
Preset selection now distinguishes an explicitly requested ID from an intentional no-preset spawn, and cached guidance now shows each preset’s allowlisted tools and Code Mode state.

```text
spawn(name, presetId)
  if presetId was explicitly supplied and is not in the cache
    fail before creating an agent
  if selected preset is invalid
    fail before creating an agent
  if no preset was selected
    keep generic all-tools behavior
  otherwise
    spawn with the cached preset configuration
```

```text
README.md                              # document explicit preset errors and generic spawning
src/agent-service.ts                   # fail before agent creation for unknown explicit IDs
src/format.ts                          # include allowed tools and Code Mode in cached guidance
test/agent-service.integration.test.ts # verify missing/invalid failure and generic behavior
test/presets.test.ts                   # verify preset guidance details
```
