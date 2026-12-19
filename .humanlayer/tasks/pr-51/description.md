[Issue #50](https://github.com/ghita/durable-subagents-pi-extension/issues/50)

## Why the change
Web research currently gives every investigator the same broad question, so it cannot deliberately cover distinct angles or fill identified evidence gaps.

## Special things to note
- The planner is prompt-driven; tests use canned plans and do not measure semantic diversity against a live model.
- Source validation and citation restrictions remain in effect: only reachable HTTP(S) URLs reported by investigators can be cited.

## Change outline
Research flow now separates planning, bounded investigation rounds, and synthesis:

```text
plan initial tasks (at most investigators)
  -> run assigned tasks in parallel
  -> repeat up to followUpRounds (0–3, default 2):
       plan from findings, attempts, failures, and gaps
       stop if coverage is sufficient or no new tasks remain
       run at most investigators new tasks
  -> verify sources and synthesize successful findings with failures/gaps
     while restricting citations to reachable reported URLs
```

```text
examples/workflows/
└── web-research.ts             # distinct assignments, follow-up planning, bounded synthesis context

test/
└── web-research-workflow.test.ts # assignment, bounds, stopping, failures, gaps, and input validation
```
