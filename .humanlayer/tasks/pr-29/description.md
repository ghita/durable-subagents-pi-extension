[#26 — Add an awaitable request-scoped managed-agent report API](https://github.com/ghita/durable-subagents-pi-extension/issues/26) · [Base runtime PR #23](https://github.com/ghita/durable-subagents-pi-extension/pull/23)

## Why the change

Hosts need to await the report for one accepted managed-agent request while keeping `spawn()` and `send()` asynchronous acknowledgements unchanged.

## Special things to note

- `waitForReport()` returns `undefined` if a request completes without a report and does not acknowledge delivery; hosts still call `markReportDelivered()` separately.
- The concurrency test covers successful reports; the documented no-report/abort case is not explicitly tested.
- This PR targets `issue/21-extract-durable-subagent-runtime`, the base branch of open PR #23, rather than `main`.

## Change outline

### Request/report flow

```text
spawn() / send()
  └─ return the existing acknowledgement with reporterTaskId
       └─ waitForReport(acknowledgement)
            ├─ resolve that reporter task's reportId
            ├─ await that reporter task
            └─ return the matching report (or undefined)

host still calls markReportDelivered(report.id)
```

### Changed responsibilities

```text
packages/pi-durable-subagents/
├── src/service.ts       # wait for one accepted request's report
├── src/index.ts         # export the accepted-request type
├── README.md            # document waiting and delivery semantics
├── CHANGELOG.md         # record the 2.0.0 API addition
└── package.json         # publish as 2.0.0

package.json + lockfile  # resolve the workspace consumer to 2.0.0
test/runtime-package.test.ts # cover correlation and delivery compatibility
GLOSSARY.md              # shared workflow domain terms
```
