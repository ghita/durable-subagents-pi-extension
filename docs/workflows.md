# Project-local workflows

This extension discovers JavaScript and TypeScript workflow modules recursively under the current project's `.agents/workflows/` directory. It does not follow symlinks, and it ignores TypeScript declaration files (`*.d.ts`, `*.d.mts`, and `*.d.cts`).

## Discover and approve

Use these Pi commands:

```text
/workflows
/workflows list
/workflows approve
```

`/workflows` and `/workflows list` show the discovered file set and whether each file's current bytes are approved. If any file is new or changed, no workflow module is evaluated. `/workflows approve` shows the complete current set in a confirmation dialog; declining leaves approvals unchanged. If a file changes while confirmation is open, nothing is approved and the file set must be reviewed again.

Approvals are stored in the user's Pi agent directory (`getAgentDir()/project-workflow-approvals.json`), not in project files or a managed-agent session. The approval is scoped to the resolved project folder and the SHA-256 digest of each exact workflow file. Unchanged files remain approved when a file is added or changed; however, no module from the current set is loaded until every discovered file has been approved. Confirming the new set approves its new and changed content.

Approval is consent to evaluate the listed modules and execute code they import. Imported code is not sandboxed. Modules can perform top-level side effects, and imports can execute additional project or package code. Approve only files and dependencies you trust. Discovery and approval do not run a workflow's `run` function; `/workflows run` executes synchronously and `/workflows start` executes in the background after approval.

## Define and run a workflow

The extension provides `defineWorkflow` as a global when it loads. A JS module can default-export one definition. The first `run` argument is the JSON-compatible invocation input; the second is a workflow context with managed-agent and parallel helpers:

```js
export default defineWorkflow({
  name: "summarize",
  description: "Summarize a project area with useful file references.",
  async run(input, ctx) {
    const report = await ctx.agent(`Summarize ${input.path}`, {
      name: "project-summarizer",
      presetId: "scout",
    });
    return { path: input.path, report };
  },
});
```

TypeScript modules use the same API and may export named definitions instead:

```ts
export const inspect = defineWorkflow<{ path: string }, { summary: string }>({
  name: "inspect",
  description: "Inspect a project path and return a summary.",
  async run(input, ctx) {
    const report = await ctx.agent(`Inspect ${input?.path ?? "the project"}`, {
      name: "inspector",
      presetId: "review",
    });
    return { summary: report };
  },
});
```

Every definition needs a non-empty name, a non-empty description, and a `run` function. Workflow results must be strict JSON values (`null`, booleans, finite numbers, strings, arrays, or plain objects) or `undefined` for no result. A workflow receives `{}` when its arguments are omitted. `ctx.signal` is aborted when the invocation is cancelled or interrupted. `ctx.phase(message)` and `ctx.log(message)` show transient Pi UI notifications; they do not enter the transcript, model context, session history, or workflow-run manifest.

Run a workflow with JSON arguments using the blocking or asynchronous command:

```text
/workflows run inspect {"path":"src"}
/workflows start inspect {"path":"src"}
/workflows runs
/workflows status <run-id>
/workflows cancel <run-id>
```

`/workflows run` remains blocking. `/workflows start` records a run and returns its ID without waiting for completion; the completed result is delivered once to the initiating Pi conversation as an extension-authored message. `runs`, `status`, and `cancel` inspect or control runs for the current session. Cancelling a run stops every involved named managed agent, including any other work those named agents may have.

Each session has a separate workflow-owned manifest under `durable-subagents-extension/`. It stores only the run ID, workflow name and approved content hash, involved agent names, and lifecycle status. It does not add state to managed-agent persistence documents. After Pi or the extension restarts, unfinished runs are marked interrupted and their involved agents are stopped. Workflows are never resumed automatically; **v1 does not support manual resume**. The `project_workflow` main-agent tool continues to use `action: "run"`, a workflow `name`, and optional JSON-compatible `args`, and waits for completion. Modules and imports are trusted project code; approval is required before execution.

`ctx.agent(prompt, { name, presetId })` creates that named managed agent with the preset on first use and reuses it for later calls during or after the workflow. An existing agent must already use the requested preset ID. The call waits for and returns the report from that specific request. Two calls to the same named agent cannot overlap in one workflow run; calls to different names can overlap.

`ctx.parallel(thunks)` runs calls concurrently, waits for all of them, and keeps each ordinary per-call failure as `null` in its result array. Cancellation and hard Durable runtime failures reject the parallel operation and fail the workflow. A `ctx.agent` failure outside `ctx.parallel` rejects the workflow. Workflow-awaited reports are consumed by the workflow and are not also delivered as separate managed-agent steering messages. Use `value !== null` when filtering parallel results so valid `false`, `0`, or empty strings are preserved.

See [`examples/workflows/compare-reports.ts`](../examples/workflows/compare-reports.ts) for a workflow that fans out to distinct agents and combines their reports. `/workflows list` evaluates only a fully approved file set and reports the definitions it finds; it does not call `run`.
