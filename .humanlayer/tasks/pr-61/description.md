[Issue #59](https://github.com/ghita/durable-subagents-pi-extension/issues/59)

## Why the change

Workflow callers cannot currently observe progress while an invocation runs, so this adds a typed event stream that lets them build a live in-memory view of workflow phases, logs, subagent lifecycle, and safe backend activity.

## Special things to note

- The stream is invocation-scoped only: it is not persisted, replayable, or attachable after execution starts, and it adds no extension/UI wiring.
- Backend activity is a bounded display-safe summary; adapters remain responsible for closing their activity sources and avoiding handoff gaps or duplicates.

## Change outline

The package keeps workflow authoring, observation, and backend reporting behind explicit contracts:

```ts
WorkflowContext: phase(title), log(message), agent(prompt, options), parallel(calls)
runWorkflowDefinition({ backend, definition, args, signal, observer })
WorkflowManager.run(name, args, signal, observer)
WorkflowBackend.start(prompt, options, signal, onActivity)
```

```text
validate lookup and inputs
emit run.started
run workflow
  phase/log calls ───────────────> sequenced observer events
  agent call
    emit starting
    backend.start(..., onActivity) ─> bounded agent.activity events
    emit running
    await report ─────────────────> completed | no_report | failed | cancelled
cancel outstanding runs
emit exactly one run.settled
```

```text
packages/agent-workflows/src/
├── workflows.ts      # public context, event, observer, and backend contracts
├── execution.ts      # run IDs, sequencing, lifecycle, activity, and settlement
└── index.ts          # exports the new API
packages/agent-workflows/README.md # author and observer/backend guidance
test/
├── project-workflows-package.test.ts
└── workflow-progress-observer.test.ts # sequencing, lifecycle, cancellation, and activity coverage
```
