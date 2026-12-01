[Issue #16](https://github.com/ghita/durable-subagents-pi-extension/issues/16)

## Why the change
This adds a repository-local workflow that takes an issue or direct task through implementation, independent review, verification, and preparation of an open PR while keeping the current Pi session as Feature Owner.

## Special things to note
- The packaged `.pi/prompts/implement-ticket.md` includes the user-requested branch-slug commit prefix and follows the same maximum of two review-fix rounds as the factory.
- GitHub issues stay read-only. After two fix rounds, a final review is performed; confirmed findings there stop the workflow and require user direction.

## Change outline

The skill coordinates the task while each agent independently uses the issue specification as its source of truth:

```text
Issue or direct task
  → intake and strict dependency preflight
  → protect worktree; fetch and validate latest default-branch base
  → fresh factory-implement agent
      → implementation commit
  → separate review agent (review 1)
      ├─ no confirmed fixes → visual-pr publication
      └─ fixes → same implementer, fix round 1 (one commit per fix)
          → same reviewer (review 2)
              ├─ no confirmed fixes → visual-pr publication
              └─ confirmed findings → same implementer, fix round 2
                  → same reviewer (final review 3)
                      └─ confirmed findings → stop and escalate
```

```text
.pi/
├── prompts/
│   └── implement-ticket.md       # packaged manual prompt; branch-slug commit subjects
└── skills/
    └── start-factory/
        └── SKILL.md              # intake, preflight, delegation, bounded review, PR handoff

package.json                      # publishes .pi/ and registers its skills/prompts
```
