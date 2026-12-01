[Issue #16](https://github.com/ghita/durable-subagents-pi-extension/issues/16)

## Why the change
This adds a repository-local workflow that takes an issue or direct task through implementation, independent review, verification, and preparation of an open PR while keeping the current Pi session as Feature Owner.

## Special things to note
- The packaged `.pi/prompts/implement-ticket.md` includes the user-requested branch-slug commit prefix; its general review loop remains separate from the factory's bounded review cycle.
- GitHub issues stay read-only, and the factory stops for user direction if a second review finds issues.

## Change outline

The skill coordinates the task while each agent independently uses the issue specification as its source of truth:

```text
Issue or direct task
  → intake and strict dependency preflight
  → protect worktree; fetch and validate latest default-branch base
  → fresh factory-implement agent
      → implementation commit
  → separate review agent
      ├─ no confirmed fixes → visual-pr publication
      └─ fixes → same implementer, one commit per fix
          → same reviewer, second review
              └─ findings → stop and escalate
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
