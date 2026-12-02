Closes [#21 — Extract a reusable Durable subagent runtime package](https://github.com/ghita/durable-subagents-pi-extension/issues/21)

## Why the change

Managed-agent execution is currently coupled to the Pi extension, so extracting it lets other Node.js hosts use the Durable runtime without depending on `pi-coding-agent`.

## Special things to note

- `app.durable-subagents` is now v2 with no v1 migration; existing v1 sidecars are explicitly rejected and require operator action.
- Passing storage transfers ownership to the runtime; callers must close the returned runtime and must not separately close its Harness, root handle, or storage. Host-supplied models, environment, telemetry/exporters, and extension resources remain host-owned.
- The optional live model-bridge smoke test was not run because provider credentials were unavailable. Feed replay/restoration is covered by feed unit tests, not one end-to-end package-plus-Pi test.

## Change outline

### Runtime API and resource ownership

```text
Host supplies storage, Durable-native models, environment, optional telemetry/extensions
  └─ openManagedAgentRuntime(...)
       ├─ ManagedAgentService: spawn / send / list / status / stop / stats
       ├─ pendingReports() ── host delivery ── markReportDelivered(id)
       ├─ borrowed Harness and root handles
       └─ close()
            ├─ Harness ── closes transferred storage
            └─ Code Mode sandbox
```

### Persistence and adapter boundary

```text
app.durable-subagents v2      managed-agent execution, work periods, pending reports
app.durable-subagents-pi v1   Pi presets/inheritance and Herdr/HC observer metadata

Pi adapter
  ├─ preset parsing and model bridge
  ├─ session storage and telemetry exporter setup
  ├─ activity feed and Herdr/HC observers
  └─ Pi report delivery and acknowledgement
```

### Changed responsibilities

```text
packages/pi-durable-subagents/
├── src/runtime.ts       # open/close lifecycle and storage ownership
├── src/service.ts       # managed-agent operations, activity, report acknowledgement
├── src/tasks.ts         # execution and report tasks
└── src/state.ts         # v2 runtime-owned Durable document
src/
├── agent-service.ts     # Pi preset/model adaptation and Pi-owned observer metadata
└── runtime.ts           # Pi session wiring, feed/observers, and report transport
.github/workflows/
└── runtime-release.yml  # independent runtime package release
```
