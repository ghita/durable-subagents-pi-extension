# Project-local workflows

This extension discovers JavaScript and TypeScript workflow modules recursively under the current project's `.agents/workflows/` directory. It does not follow symlinks, and it ignores TypeScript declaration files (`*.d.ts`, `*.d.mts`, and `*.d.cts`).

## Discover and approve

Use these Pi commands:

```text
/agents workflows
/agents workflows list
/agents workflows approve
```

`/agents workflows` and `/agents workflows list` show the discovered file set and whether each file's current bytes are approved. If any file is new or changed, no workflow module is evaluated. `/agents workflows approve` shows the complete current set in a confirmation dialog; declining leaves approvals unchanged. If a file changes while confirmation is open, nothing is approved and the file set must be reviewed again.

Approvals are stored in the user's Pi agent directory (`getAgentDir()/project-workflow-approvals.json`), not in project files or a managed-agent session. The approval is scoped to the resolved project folder and the SHA-256 digest of each exact workflow file. Unchanged files remain approved when a file is added or changed; however, no module from the current set is loaded until every discovered file has been approved. Confirming the new set approves its new and changed content.

Approval is consent to evaluate the listed modules and execute code they import. Imported code is not sandboxed. Modules can perform top-level side effects, and imports can execute additional project or package code. Approve only files and dependencies you trust. Discovery and approval do not run a workflow's `run` function; this extension currently inspects definitions only.

## Define a workflow

The extension provides `defineWorkflow` as a global when it loads. A JS module can default-export one definition:

```js
export default defineWorkflow({
  name: "summarize",
  description: "Summarize a project area with useful file references.",
  async run(input) {
    // The run function is declared here for a host to use; /agents workflows only inspects it.
    return { input };
  },
});
```

TypeScript modules use the same API and may export named definitions instead:

```ts
export const inspect = defineWorkflow<{ path: string }, { summary: string }>({
  name: "inspect",
  description: "Inspect a project path and return a summary.",
  async run(input) {
    return { summary: `Inspect ${input?.path ?? "the project"}` };
  },
});
```

Every definition needs a non-empty name, a non-empty description, and a `run` function. `/agents workflows list` evaluates only a fully approved file set and reports the definitions it finds; it does not call `run`.
