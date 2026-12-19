[Issue #50](https://github.com/ghita/durable-subagents-pi-extension/issues/50)

## Why the change
Web research previously gave investigators the same broad question and began without checking whether the request was researchable, so distinct assignments, bounded follow-ups, and clear reports for ambiguous requests are now possible.

## Special things to note
- Unclear questions receive a report explaining what is missing; the workflow does not pause for a user response.
- Planner tests use canned responses and do not verify semantic task diversity against a live model.
- Source validation and citation restrictions remain in effect: only reachable HTTP(S) URLs reported by investigators can be cited.

## Change outline
The flow now checks researchability before planning, then performs bounded rounds and synthesis:

```text
validate inputs
  -> assess question clarity
       unclear: report missing detail and stop before planning/research
       clear: plan distinct initial tasks (at most investigators)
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
└── web-research.ts             # clarity gate, assignments, bounded follow-ups, gap-aware synthesis

test/
└── web-research-workflow.test.ts # clarity stopping/proceeding, bounds, failures, gaps, and input validation
```
