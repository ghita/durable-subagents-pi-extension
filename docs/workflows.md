# Project-local workflows

This extension discovers JavaScript and TypeScript workflow modules recursively under the current project's `.agents/workflows/` directory. It does not follow symlinks, and it ignores TypeScript declaration files (`*.d.ts`, `*.d.mts`, and `*.d.cts`).

## Discover and approve

Use `/agents workflows` to inspect the workflow folder and its trust state:

```text
/agents workflows
/agents workflows approve
/agents workflows block
/agents workflows reset
```

An untrusted folder is listed without evaluating its modules. `approve` asks for interactive confirmation and then trusts the project's entire `.agents/workflows/` folder, including supported scripts added or changed in the future. Changes do not trigger another approval prompt. An empty folder can be trusted in advance.

`block` persistently prevents workflow modules in that project folder from being evaluated or run. `reset` removes the folder's saved trust/block state and returns it to untrusted; approval is required again before evaluation. `approve` can explicitly restore trust after a block. These actions are scoped to the resolved project folder and stored in the user's Pi agent directory (`getAgentDir()/project-workflow-trust.json`), not in project files or a managed-agent session. The former hash-based `project-workflow-approvals.json` file is not read or migrated; existing folders must be explicitly trusted once under this policy.

Folder trust is consent to evaluate current and future workflow scripts and execute code they import. Imported code is not sandboxed. Scripts can perform top-level side effects, and imports can execute additional project or package code. Trust only folders whose current and future contents and dependencies you trust. The module loader still checks paths, refuses symlinks, and evaluates a per-run source snapshot; those integrity checks do not trigger approval prompts.

Because trust is stored separately from prior per-file approvals, folders begin untrusted under this policy and need one explicit confirmation.

## Use the standalone Node.js package

The same discovery, trust, and execution implementation is available as [`@ghita-m/agent-workflows`](../packages/agent-workflows/README.md). A Node.js host supplies its project directory, approval-state directory, interactive confirmation callback, and backend; the package does not import Pi or Durable. The Durable-backed private agent implementation and error mapping remain in this extension adapter. The published package README documents the ESM API, run-handle contract, cancellation, and standalone in-memory example.

The extension's `/agents workflows` controls and `agent_workflow` tool both delegate to this package with the same project and approval directories, so they observe identical trust and block state.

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

Every definition needs a non-empty name, a non-empty description, and a `run` function. Listing evaluates definitions only when the project workflow folder is trusted; it does not call their `run` functions.

Run a workflow with JSON arguments using the blocking command or the main-agent tool:

```text
/agents workflows run inspect {"path":"src"}
```

The `agent_workflow` tool uses `action: "run"`, a workflow `name`, and optional JSON-compatible `args`. Both forms wait for completion and return the workflow result once. Arguments default to `{}`. Results must be strict JSON values (`null`, booleans, finite numbers, strings, arrays, or plain objects), or `undefined` for no result. `ctx.signal` is aborted when the invocation is cancelled.

`ctx.agent(prompt, { presetId, label? })` creates a private, preset-backed one-shot subagent and waits for that request's text report. `presetId` is required. `label` is an optional descriptive identity, not an address or a follow-up handle. Every distinct call gets independent work; a workflow call never reuses or changes an ordinary managed agent, even when its label matches that agent's name. Private workflow subagents and their reports do not appear in ordinary agent listing, lookup, `send`, or chat steering.

Identical calls in one run share their execution and outcome, including concurrent calls and ordinary failures that resolve to `null`. Identity is the prompt plus `{ presetId, label }`; choose a different label for an independent attempt with the same prompt and preset. Each workflow run starts fresh and shares no subagent conversation or memoized result with another run.

An ordinary per-agent failure or missing report resolves to `null` whether or not the call is inside `ctx.parallel`. Invalid arguments, cancellation, and hard Durable runtime failures reject instead of becoming `null`. `ctx.parallel(thunks)` runs calls concurrently, waits for all of them, and preserves successful sibling results when an ordinary per-item failure happens. Cancellation stops unfinished subagents owned by that run, including a subagent whose spawn was still in progress. Workflow-awaited reports are consumed by the workflow and are never delivered as ordinary steering messages, including if they arrive after cancellation. Use `value !== null` when filtering parallel results so valid `false`, `0`, or empty strings are preserved.

See [`examples/workflows/compare-reports.ts`](../examples/workflows/compare-reports.ts) for a workflow that fans out to distinct agents and combines their reports.
