[#27 — Run workflows using named durable agents](https://github.com/ghita/durable-subagents-pi-extension/issues/27) · [Approval dependency PR #30](https://github.com/ghita/durable-subagents-pi-extension/pull/30) · [Report API PR #29](https://github.com/ghita/durable-subagents-pi-extension/pull/29)

## Why the change

Workflow authors need to orchestrate preset-backed durable agents and return a request-specific result through one blocking workflow run.

## Special things to note

- This PR is stacked on the issue-25 approval branch and includes the issue-26 request-scoped report API as a prerequisite.
- Workflow-awaited reports are acknowledged by the workflow and not delivered again as steering messages; ordinary `ctx.parallel` failures become `null`, while cancellation and hard runtime failures fail the run.
- Agent-name reservations coordinate workflow and direct-spawn calls within one `AgentService`; separate Pi processes sharing a session database are not covered by the tests.

## Change outline

### Run and return a workflow

```text
/workflows run <name> [JSON arguments]
project_workflow tool { action: "run", name, args }
  └─ load only fully approved definitions
       └─ execute in src/workflow-execution.ts
            ├─ return a JSON-compatible value (or no value)
            └─ deliver the completed result once
```

### Named-agent request flow

```text
ctx.agent(prompt, { name, presetId })
  └─ shared per-name reservation
       ├─ matching agent exists → send request
       └─ otherwise → create named agent with preset
            └─ waitForReport(accepted request)
                 ├─ mark that report delivered
                 └─ return its text

ctx.parallel(thunks)
  ├─ different agent names can overlap
  ├─ overlapping calls to one name are rejected
  ├─ ordinary per-call failure → null
  └─ cancellation or hard runtime failure → reject
```

### Changed responsibilities

```text
src/
├── workflow-execution.ts       # command/tool execution and ctx helpers
├── agent-name-reservations.ts # shared direct-spawn/workflow name coordination
├── agent-service.ts            # named create-or-reuse and request reporting
├── project-workflows.ts        # route /workflows run; retain approval/listing
├── report-delivery.ts          # skip reports no longer pending
└── runtime.ts                  # suppress duplicate steering during workflow waits

packages/pi-durable-subagents/  # request-correlated report wait
examples/workflows/             # compare-reports workflow
```
