[Issue #38 — Record managed-agent usage in the owning Pi session](https://github.com/ghita/durable-subagents-pi-extension/issues/38) | Closes #38

## Why the change

Managed-agent work finishes asynchronously, so this records each child response’s usage in the session that owns it while preserving model attribution and avoiding duplicate counts.

## Special things to note

- Session-switch deferral is tested at the accounting helper level; an end-to-end child-running switch/resume test remains a coverage gap.

## Change outline

A report drain collects each completed response’s actual usage and appends it only to the matching owner session:

```text
report drain
  collect each managed child's assistant-response usage
  for each {provider, model, usage, conversationId:entryId}
    if active session != owner
      leave it for the owner runtime to rescan on resume
    else if owner transcript lacks source note
      pi.appendUsage(kind="durable_subagent", ...)
```

```text
src/
├── index.ts              # exposes Pi's appendUsage API
├── runtime.ts            # records usage while draining reports
├── agent-service.ts      # lists managed-agent conversations
└── usage-accounting.ts   # reads per-response usage and deduplicates
test/
├── usage-accounting.test.ts
└── ... integration coverage for model attribution and resumed sessions
```
