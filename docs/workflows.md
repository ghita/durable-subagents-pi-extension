# Project-local workflows

This extension discovers JavaScript and TypeScript workflow modules recursively under the current project's `.agents/workflows/` directory. It does not follow symlinks, and it ignores TypeScript declaration files (`*.d.ts`, `*.d.mts`, and `*.d.cts`).

## Discover and approve

Use these Pi commands:

```text
/workflows
/workflows list
/workflows approve
```

`/workflows` is an alias for `/agents workflows`. Both command forms show the discovered file set and whether each file's current bytes are approved. If any file is new or changed, no workflow module is evaluated. `/workflows approve` (or `/agents workflows approve`) shows the complete current set in a confirmation dialog; declining leaves approvals unchanged. If a file changes while confirmation is open, nothing is approved and the file set must be reviewed again.

Approvals are stored in the user's Pi agent directory (`getAgentDir()/project-workflow-approvals.json`), not in project files or a managed-agent session. The approval is scoped to the resolved project folder and the SHA-256 digest of each exact workflow file. Unchanged files remain approved when a file is added or changed; however, no module from the current set is loaded until every discovered file has been approved. Confirming the new set approves its new and changed content.

Approval is consent to evaluate the listed modules and execute code they import. Imported code is not sandboxed. Modules can perform top-level side effects, and imports can execute additional project or package code. Approve only files and dependencies you trust.

## Define and run a workflow

The extension provides `defineWorkflow` as a global when it loads. A JS module can default-export one definition:

```js
export default defineWorkflow({
  name: "summarize",
  description: "Summarize a project area with useful file references.",
  async run(input, ctx) {
    const report = await ctx.agent(`Summarize ${input.path}`, {
      presetId: "scout",
      label: "project summary",
    });
    return { path: input.path, report };
  },
});
```

TypeScript modules use the same API and may export named definitions:

```ts
export const inspect = defineWorkflow<{ path: string }, { summary: string | null }>({
  name: "inspect",
  description: "Inspect a project path and return a summary.",
  async run(input, ctx) {
    const report = await ctx.agent(`Inspect ${input?.path ?? "the project"}`, {
      presetId: "review",
      label: "path inspection",
    });
    return { summary: report };
  },
});
```

Every definition needs a non-empty name, a non-empty description, and a `run` function. Listing evaluates only a fully approved file set and reports the definitions it finds; it does not call `run`.

Run a workflow with JSON arguments using the blocking command or the main-agent tool:

```text
/workflows run inspect {"path":"src"}
```

`/agents workflows run` is also available as an alias.

The `project_workflow` tool uses `action: "run"`, a workflow `name`, and optional JSON-compatible `args`. Both forms wait for completion and return the workflow result once. Arguments default to `{}`. Results must be strict JSON values (`null`, booleans, finite numbers, strings, arrays, or plain objects), or `undefined` for no result. `ctx.signal` is aborted when the invocation is cancelled.

`ctx.agent(prompt, { presetId, label? })` creates a private, preset-backed one-shot subagent and waits for that request's text report. `presetId` is required. `label` is an optional descriptive identity, not an address or a follow-up handle. Every distinct call gets independent work; a workflow call never reuses or changes an ordinary managed agent, even when its label matches that agent's name. Private workflow subagents and their reports do not appear in ordinary agent listing, lookup, `send`, or chat steering.

Identical calls in one run share their execution and outcome, including concurrent calls and ordinary failures that resolve to `null`. Identity is the prompt plus `{ presetId, label }`; choose a different label for an independent attempt with the same prompt and preset. Each workflow run starts fresh and shares no subagent conversation or memoized result with another run.

An ordinary per-agent failure or missing report resolves to `null` whether or not the call is inside `ctx.parallel`. Invalid arguments, cancellation, and hard Durable runtime failures reject instead of becoming `null`. `ctx.parallel(thunks)` runs calls concurrently, waits for all of them, and preserves successful sibling results when an ordinary per-item failure happens. Cancellation stops unfinished subagents owned by that run, including a subagent whose spawn was still in progress. Workflow-awaited reports are consumed by the workflow and are never delivered as ordinary steering messages, including if they arrive after cancellation. Use `value !== null` when filtering parallel results so valid `false`, `0`, or empty strings are preserved.

See [`examples/workflows/compare-reports.ts`](../examples/workflows/compare-reports.ts) for a workflow that fans out to distinct agents and combines their reports.
