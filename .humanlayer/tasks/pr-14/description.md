[Issue #13](https://github.com/ghita/durable-subagents-pi-extension/issues/13)

## Why the change

Herdr independently re-read conversation views instead of applying the shared activity feed, which could leave panes stale across missed work periods or restarts; consuming ordered projections keeps HC and Herdr current while preserving Herdr’s pane policy.

## Special things to note

- `AgentService` retains pane-scheduling metadata; Herdr only restores displayed output when its saved work identity and projection fingerprint match the feed, otherwise it resets and replays.
- HC and Herdr share sequence- and conversation-checked state transitions but keep separate display policies.
- Crash/restart coverage uses test doubles rather than a real durable store and process restart. Independent review found no actionable findings; all 165 tests and typecheck pass.

## Change outline

Both display observers apply one ordered projection while retaining their own lifecycle policies:

```text
ManagedAgentActivityFeed
  snapshot / activity / state / removed
             |
             v
      ActivityEventState
      sequence + conversation checks
         |                 |
         v                 v
   HC observer        Herdr monitor
   terminal policy    pane budget, scheduling,
                      persistence, recovery
```

Herdr commits pane output only after its work identity and feed projection agree:

```text
restore pane
  if output version, work identity, and projection fingerprint match
    keep existing pane output
    append only unseen activity
  else
    invalidate the saved marker
    reset and replay the current ready projection
    save work identity and projection fingerprint
    save output version last

feed update
  if a period changes, including one already completed between polls
    emit the replacement projection
```

```text
src/
├── activity-feed.ts          # ordered projection and shared state transitions
├── hc-activity-observer.ts   # HC terminal policy
├── herdr-monitor.ts          # feed-backed pane scheduling and rendering
├── agent-service.ts          # durable pane/work/projection metadata
└── runtime.ts                # snapshot replay and live subscriptions

test/
├── activity-state.test.ts    # ordering, identity, removal, reset boundaries
├── activity-feed.test.ts     # projection and completed-period delivery
└── herdr-*.test.ts           # pane lifecycle, restoration, and recovery
```
