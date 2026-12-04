[#25 — Discover and approve project-local workflow modules](https://github.com/ghita/durable-subagents-pi-extension/issues/25) · [Base runtime PR #23](https://github.com/ghita/durable-subagents-pi-extension/pull/23)

## Why the change

Project-local workflow code needs an explicit, content-scoped approval step before the extension evaluates any module.

## Special things to note

- Approval allows listed modules and imported code to execute without sandboxing; `/workflows` inspects definitions but does not call their `run` functions.
- Symlink rejection for relative imports could not be exercised in this Windows environment because symlink creation failed with `EPERM`; the loader checks the paths, but that branch lacks a passing runtime check here.
- This PR targets `issue/21-extract-durable-subagent-runtime`, the base branch of open PR #23, rather than `main`.

## Change outline

### Discovery and approval flow

```text
/workflows
  └─ discover .agents/workflows recursively without following symlinks
       ├─ any file is new or changed → show the complete set; evaluate nothing
       └─ all contents are approved → load captured snapshots and list definitions

/workflows approve
  ├─ show paths and content hashes
  ├─ ask for confirmation
  └─ store approvals in user-local Pi configuration, scoped by project folder

loader remains active for deferred imports
  ├─ serve the approved source buffers
  └─ reject workflow scripts outside the approved snapshot
```

### Changed responsibilities

```text
src/
├── project-workflows.ts       # discovery, approval, defineWorkflow, listing
├── workflow-module-loader.ts  # content snapshots and guarded imports
└── index.ts                   # register /workflows

docs/workflows.md              # approval and definition guide
test/project-workflows.test.ts # approval, isolation, snapshots, and reload coverage
README.md                      # user-facing entry point
GLOSSARY.md                    # shared workflow domain terms
```
