[Issue #50](https://github.com/ghita/durable-subagents-pi-extension/issues/50)

## Why the change
Web research now checks that a question has the key details needed for a useful deep-research brief before assigning distinct tasks and running bounded follow-up rounds.

## Special things to note
- Unclear questions return a report and stop; child-focused product recommendations require the child's age and buyer's budget.
- Prompts are centralized in preset-prefixed constants and wrapped to at most 100 source columns; planner tests use canned responses rather than measuring semantic diversity against a live model.
- Source validation and citation restrictions remain in effect: only reachable HTTP(S) URLs reported by investigators can be cited.

## Change outline
The flow checks researchability before planning, then performs bounded rounds and synthesis:

```text
validate inputs
  -> assess whether details suffice for deep research
       missing material detail: report what to clarify and stop
       enough detail: plan distinct initial tasks (at most investigators)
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
└── web-research.ts             # preset-prefixed prompt constants and research workflow

test/
└── web-research-workflow.test.ts # clarity, assignments, bounds, failures, gaps, and input validation
```
