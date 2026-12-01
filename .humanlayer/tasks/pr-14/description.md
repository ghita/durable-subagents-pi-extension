[Issue #13](https://github.com/ghita/durable-subagents-pi-extension/issues/13)

## Why the change

Herdr currently re-reads conversation views during refresh instead of applying the shared feed, so panes can lag or use stale state; this makes snapshots and ordered events the observer's activity source while preserving Herdr's pane policy.

## Special things to note

- `AgentService` remains the source for pane scheduling metadata such as work keys and work-start boundaries; the feed owns the current activity projection.
- Herdr applies feed events synchronously and coalesces pane refreshes, preventing slow display operations from detaching the observer during event bursts.
- Independent review's P2 queue finding was fixed and re-reviewed with no remaining findings. Verification: `npm test` (156 tests passed) and `npm run typecheck` passed.

## Change outline

The shared state transition layer is used by both display observers:

```typescript
interface ActivityState extends AgentActivity {
  resetSequence: number; // snapshot/state event that last replaced lines
}

snapshot -> replace all cached agents
activity -> append one line
state    -> replace active status and lines
removed  -> remove matching conversation
// Ignore stale sequence or conversation-identity updates.
```

Herdr's pane scheduler continues to own assignment, budgeting, persistence, placement, and recovery; it consumes the feed projection rather than opening a second conversation watch.

```text
src/
├── activity-feed.ts          # ordered feed and shared state transitions
├── hc-activity-observer.ts   # HC renderer policy over shared transitions
├── herdr-monitor.ts          # feed-backed Herdr panes and pane budget
└── runtime.ts                # snapshot replay and coalesced refresh scheduling

test/
├── activity-feed.test.ts     # burst delivery and conversation replacement
├── activity-state.test.ts    # replay, transitions, stale event checks
└── herdr-*.test.ts           # feed-backed pane lifecycle and policy
```
