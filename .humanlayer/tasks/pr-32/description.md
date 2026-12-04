[#28 — Add asynchronous workflow lifecycle and UI-only phase progress](https://github.com/ghita/durable-subagents-pi-extension/issues/28) · [Workflow execution dependency PR #31](https://github.com/ghita/durable-subagents-pi-extension/pull/31)

## Why the change

Users need to start long-running project workflows asynchronously, track their lifecycle, and see transient progress without polluting conversation history.

## Special things to note

- This PR is stacked on issue 27's branch (PR #31); the per-session manifest stores only run ID, workflow name/hash, involved agent names, and status, separately from managed-agent persistence.
- Cancelling or restarting stops involved named agents; unfinished runs become interrupted and are not resumed in v1. The final result is delivered as one workflow-result message.
- Tests do not exercise session-switch delivery isolation or restart recovery through a real Pi session, and they do not inject delivery or manifest-write failures.

## Change outline

### Start and observe a run

```text
/workflows start <name> [JSON arguments]
  ├─ verify/load the approved workflow and content hash
  ├─ persist a minimal per-session run record
  ├─ return the run ID immediately
  └─ execute asynchronously
       ├─ ctx.phase / ctx.log → transient Pi UI notifications only
       └─ completion → one custom result message to the initiating conversation

/workflows runs | status <run-id> | cancel <run-id>
```

### Stop and recover

```text
cancel / session shutdown / extension reload
  ├─ abort the run
  ├─ stop every recorded managed-agent name
  └─ mark cancelled or interrupted

next startup
  └─ mark unfinished runs interrupted and stop their agents; never resume them
```

### Changed responsibilities

```text
src/
├── workflow-lifecycle.ts  # per-session manifest, async execution, cancellation, recovery
├── workflow-execution.ts  # phase/log callbacks and shared execution context
├── project-workflows.ts  # route lifecycle commands alongside run/list/approve
└── index.ts              # session lifecycle wiring

docs/workflows.md         # lifecycle, progress, and no-resume contract
test/workflow-lifecycle.test.ts # manifest, cancellation, restart, and progress coverage
```
