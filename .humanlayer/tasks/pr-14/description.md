[Issue #13](https://github.com/ghita/durable-subagents-pi-extension/issues/13)

## Why the change

Herdr currently re-reads conversation views instead of applying the shared activity feed, so panes can lag or replay stale work; applying ordered snapshots and events keeps both observers current while preserving Herdr’s pane policy.

## Special things to note

- `AgentService` remains the source of pane-scheduling metadata; persisted work-period identity ensures restored panes match the current feed projection, otherwise Herdr resets and replays.
- HC and Herdr share sequence- and conversation-checked state transitions; Herdr retains its pane budgeting, placement, persistence, and recovery without a fallback conversation watch.
- Review fixes cover removal resurrection, state reset boundaries, work-period restore, and terminal-safe tool names. The independent re-review found no remaining issues. `npm test` passed (16 files, 161 tests), as did typecheck and `git diff --check`.

## Change outline

Both observers consume the same ordered activity projection, then apply their own display policy:

```text
ActivityEventState
  snapshot -> replace cached agents
  activity -> append a line
  state    -> replace lines; advance reset boundary
  removed  -> remove and tombstone conversation
  all      -> reject stale sequence or conversation identity

HC    -> renderer/terminal policy
Herdr -> pane budget, assignment, persistence, recovery
```

A restored pane is reused only when its saved output format and displayed work period match the current feed summary:

```text
restore pane
  if format is current and saved workKey matches current workKey
    keep displayed projection
  else
    reset pane
    replay current feed projection
```

```text
src/
├── activity-feed.ts          # ordered feed and shared state transitions
├── hc-activity-observer.ts   # HC renderer policy
├── herdr-monitor.ts          # feed-backed pane scheduling and display
├── agent-service.ts          # pane and displayed-work metadata persistence
└── runtime.ts                # snapshot replay and observer subscriptions

test/
├── activity-state.test.ts    # replacement, removal, identity and reset boundaries
├── activity-feed.test.ts     # ordered events and terminal-safe projected lines
└── herdr-*.test.ts           # pane lifecycle, restore and recovery policy
```
