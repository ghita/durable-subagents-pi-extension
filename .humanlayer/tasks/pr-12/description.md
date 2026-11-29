Closes #10 · Closes #11

## Why the change
Issues #10 and #11 need observer-independent activity delivery and bounded HC renderers without changing managed-agent execution or existing Herdr assignment behavior.

## Special things to note
- `/agents panes [K]` is intentionally removed; the Herdr budget command is `/agents herdr panes [K]`.
- Existing hash-named HC renderers and adjacent legacy SQLite sidecars are recognized and reused; new renderers use readable names and new databases use the grouped location.
- Idle renderers have no age-based expiry: retain at most three, evicting the longest-idle first; active renderer count is uncapped. Sessions without display observers skip periodic feed polling.

## Change outline

The observers share the feed's projected conversation view, while Herdr continues to read work boundaries from `AgentService`.

```text
AgentService activity summaries + Durable conversation watches
                           │
                           ▼
              ManagedAgentActivityFeed
               ├─ ordered ActivityEvent ──> HC observer
               │                            active → reset + replay
               │                            idle → persist idleSince → retain/evict
               └─ currentView() ──────────> Herdr monitor
                                            + work boundaries
                                            + /agents herdr panes [K]
```

A missing Durable work boundary must not pull previous work into a new-period replay:

```text
on new workKey
  clear projected lines
  if workStart is known
    replay entries from workStart
  else
    wait for workStart
    rebuild and publish the current-period projection
```

```text
src/
├── activity-feed.ts          # ordered snapshots, projection, isolated observer queues
├── agent-service.ts          # display-independent activity and work-period summaries
├── hc-activity-observer.ts   # readable child names, idle retention, IPC health/recovery
├── herdr-monitor.ts          # consumes the shared view while preserving pane scheduling
├── runtime.ts                # wires the feed to independent observers
├── storage-path.ts           # grouped new sidecars with in-place legacy reuse
└── command-parser.ts/index.ts # explicit Herdr budget path

test/
├── activity-feed.test.ts
└── hc-activity-observer.test.ts
```