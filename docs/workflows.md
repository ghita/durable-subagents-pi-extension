# Project-local workflows

This extension discovers JavaScript and TypeScript workflow modules recursively under the current workspace's `.agents/workflows/` directory. It ignores TypeScript declaration files (`*.d.ts`, `*.d.mts`, and `*.d.cts`).

## Workspace permission

Use these Pi commands:

```text
/agents workflows
/agents workflows list
/agents workflows allow
/agents workflows deny
/agents workflows reset
```

The first `/agents workflows` or `/agents workflows list` invocation in an interactive Pi session asks whether project workflow scripts may run for the resolved workspace. The choice is saved in the user's Pi agent directory (`getAgentDir()/project-workflow-permissions.json`) and retained across sessions and extension reloads.

```text
workspace permission
├── allow  -> evaluate workflow modules and inspect definitions
├── deny   -> evaluate no workflow modules
└── unset  -> ask once in an interactive session
```

The choice applies to the resolved workspace folder, not to individual files. It does not track hashes, timestamps, or file changes. Adding, editing, deleting, or replacing workflow files does not require a new permission choice.

`/agents workflows allow` (or the compatibility alias `/agents workflows approve`) stores an allow choice. `/agents workflows deny` stores a deny choice. `/agents workflows reset` removes the saved choice.

## Execution boundary

Allowed workflow modules execute without sandboxing. A module may import or execute code from anywhere under the workspace tree, including relative imports outside `.agents/workflows/`. Symlinks receive no special handling or protection; a symlink under the workspace may point outside it.

Discovery and permission handling do not run a workflow's `run` function. `/agents workflows` evaluates module top-level code and inspects `defineWorkflow` definitions. Treat an allowed workspace as trusted code execution.

## Define a workflow

The extension provides `defineWorkflow` as a global when project workflows are loaded. A JS module can default-export one definition:

```js
export default defineWorkflow({
  name: "summarize",
  description: "Summarize a project area with useful file references.",
  async run(input) {
    return { input };
  },
});
```

TypeScript modules use the same API and may export named definitions:

```ts
export const inspect = defineWorkflow<{ path: string }, { summary: string }>({
  name: "inspect",
  description: "Inspect a project path and return a summary.",
  async run(input) {
    return { summary: `Inspect ${input?.path ?? "the project"}` };
  },
});
```

Every definition needs a non-empty name, a non-empty description, and a `run` function. `/agents workflows` reports its available definitions but does not call `run`.
