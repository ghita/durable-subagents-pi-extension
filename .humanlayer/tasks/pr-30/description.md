[#25 — Discover and approve project-local workflow modules](https://github.com/ghita/durable-subagents-pi-extension/issues/25) · [Base runtime PR #23](https://github.com/ghita/durable-subagents-pi-extension/pull/23)

## Why the change

Project-local workflow code needs one persistent workspace-level permission decision instead of repeated per-file or per-change approvals.

## Special things to note

- Allowing a workspace lets workflow modules execute code from anywhere under that workspace tree; this is intentionally not sandboxed.
- Symlinks receive no special handling or protection.
- Permission is workspace-scoped and is retained independently of workflow file contents or discovery changes.
- This PR targets `issue/21-extract-durable-subagent-runtime`, the base branch of open PR #23, rather than `main`.

## Change outline

### Permission flow

```text
/workflows
  ├─ discover .agents/workflows recursively
  ├─ no saved choice → ask allow or deny for this workspace
  ├─ allowed         → evaluate modules and list definitions
  └─ denied          → evaluate no modules

/workflows allow  → persist allow for the resolved workspace
/workflows deny   → persist deny for the resolved workspace
/workflows reset  → clear the choice

file edits and additions
  └─ use the saved workspace choice; no hashes or reapproval
```

### Permission storage

```json
{
  "version": 1,
  "projects": {
    "/resolved/workspace": "allow"
  }
}
```

### Changed responsibilities

```text
src/
├── project-workflows.ts       # discovery, workspace permission, defineWorkflow, listing
├── workflow-module-loader.ts  # unrestricted module loading for an allowed workspace
└── index.ts                   # register /workflows

docs/workflows.md              # workspace permission and definition guide
test/project-workflows.test.ts # permission, persistence, scope, imports, and reload coverage
README.md                      # user-facing entry point
GLOSSARY.md                    # shared workflow permission terms
```
