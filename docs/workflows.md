# Workflows

This extension discovers JavaScript and TypeScript workflow modules recursively under the current project's `.agents/workflows/` directory and the user's Pi workflow library at `<Pi agent dir>/workflows/`. It does not follow symlinks, and it ignores TypeScript declaration files (`*.d.ts`, `*.d.mts`, and `*.d.cts`).

## Discover and approve

Use `/agents workflows` to inspect the workflow folder and its trust state:

```text
/agents workflows
/agents workflows approve
/agents workflows block
/agents workflows reset
/agents workflows help
```

An untrusted folder is listed without evaluating its modules. `approve` asks for interactive confirmation and then trusts the project's entire `.agents/workflows/` folder, including supported scripts added or changed in the future. Changes do not trigger another approval prompt. An empty folder can be trusted in advance.

`block` persistently prevents workflow modules in that project folder from being evaluated or run. `reset` removes the folder's saved trust/block state and returns it to untrusted; approval is required again before evaluation. `approve` can explicitly restore trust after a block. These actions are scoped to the resolved project folder and stored in the user's Pi agent directory (`getAgentDir()/project-workflow-trust.json`), not in project files or a managed-agent session. The former hash-based `project-workflow-approvals.json` file is not read or migrated; existing folders must be explicitly trusted once under this policy.

Folder trust is consent to evaluate current and future workflow scripts and execute code they import. Imported code is not sandboxed. Scripts can perform top-level side effects, and imports can execute additional project or package code. Trust only folders whose current and future contents and dependencies you trust. The module loader still checks paths, refuses symlinks, and evaluates a per-run source snapshot; those integrity checks do not trigger approval prompts.

Because trust is stored separately from prior per-file approvals, folders begin untrusted under this policy and need one explicit confirmation.

## Use the standalone Node.js package

The same discovery, trust, and execution implementation is available as [`@ghita-m/agent-workflows`](../packages/agent-workflows/README.md). A Node.js host supplies its project directory, approval-state directory, interactive confirmation callback, and backend; the package does not import Pi or Durable. The Durable-backed private agent implementation and error mapping remain in this extension adapter. The published package README documents the ESM API, run-handle contract, cancellation, and standalone in-memory example.

The extension's `/agents workflows` controls and `agent_workflow` tool both delegate project-local discovery and execution to this package with the same project and approval directories, so they observe identical trust and block state.

## User-global workflows

`/agents install` copies packaged workflows into `<Pi agent dir>/workflows/durable-subagents-pi-extension/`. These user-global scripts are listed by `/agents workflows` and can be run with `/agents workflows run <name> [JSON arguments]` from any project without project-folder approval. They run through the current project's agent runtime and context. Existing `.agents/workflows/` approval, block, and reset behavior is unchanged: when the current project folder is approved, a same-name local definition takes precedence; otherwise, the user-global definition remains available. Global workflow files are not overwritten on re-install or package upgrade; delete an installed file and run `/agents install` to install the updated packaged copy.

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

The `agent_workflow` tool uses `action: "run"`, a workflow `name`, and optional JSON-compatible `args`:

```json
{
  "action": "run",
  "name": "inspect",
  "args": { "path": "src" }
}
```

`args` is passed as the `input` parameter to `run(input, ctx)`. If omitted, it defaults to `{}`. It can be any JSON-compatible value; TypeScript generic annotations on `defineWorkflow<TInput, TResult>` describe the expected types but do not validate application-specific fields at runtime. Validate required fields in `run` and report a useful error when they are missing or malformed.

A workflow may return synchronously or return a promise. Its result must be JSON-compatible: `null`, a boolean, a finite number, a string, an array, or a plain object recursively containing those values. Top-level `undefined` is also allowed and means there is no result. Values such as `Date`, `Map`, `bigint`, functions, class instances, cyclic objects, nested `undefined`, `NaN`, and infinities are rejected. Both the command and tool wait for the workflow to finish and return its result once. `ctx.signal` is aborted when the invocation is cancelled.

To get this guide's location from the `agent_workflow` tool, call it with `{"action":"help"}`. The response provides the path to this file so an agent can read the full authoring guide.

`ctx.agent(prompt, { presetId, label? })` creates a private, preset-backed one-shot subagent and waits for that request's text report. `presetId` is required. `label` is an optional descriptive identity, not an address or a follow-up handle. Every distinct call gets independent work; a workflow call never reuses or changes an ordinary managed agent, even when its label matches that agent's name. Private workflow subagents and their reports do not appear in ordinary agent listing, lookup, `send`, or chat steering.

Identical calls in one run share their execution and outcome, including concurrent calls and ordinary failures that resolve to `null`. Identity is the prompt plus `{ presetId, label }`; choose a different label for an independent attempt with the same prompt and preset. Each workflow run starts fresh and shares no subagent conversation or memoized result with another run.

An ordinary per-agent failure or missing report resolves to `null` whether or not the call is inside `ctx.parallel`. Invalid arguments, cancellation, and hard Durable runtime failures reject instead of becoming `null`. `ctx.parallel(thunks)` runs calls concurrently, waits for all of them, and preserves successful sibling results when an ordinary per-item failure happens. Cancellation stops unfinished subagents owned by that run, including a subagent whose spawn was still in progress. Workflow-awaited reports are consumed by the workflow and are never delivered as ordinary steering messages, including if they arrive after cancellation. Use `value !== null` when filtering parallel results so valid `false`, `0`, or empty strings are preserved.

See [`examples/workflows/compare-reports.ts`](../examples/workflows/compare-reports.ts) for a workflow that fans out to distinct agents and combines their reports.

## web-research workflow

The repository also includes [`examples/workflows/web-research.ts`](../examples/workflows/web-research.ts), a blocking workflow that runs at most five preset-backed investigators in parallel and retains successful reports when a sibling fails. Investigators return a clearly delimited `Sources` section in their text report; each entry has a title, exact URL, and brief relevance note. This report-only format is specific to the example and does not provide evidence that a URL came from `web_search`.

Before starting any agent work, the workflow checks that `TAVILY_API_KEY` is non-empty in the extension host environment. It checks presence only; it does not validate the key or include its value in agent prompts, workflow results, or logs. If it is missing, the workflow stops with an actionable error. The workflow checks at most 30 unique reported URLs, with at most five concurrent GET requests and a five-second timeout per request, then includes at most 15 reachable sources in synthesis and citations. Unreachable URLs do not consume the 15-source limit. It uses ordinary `fetch` redirect behavior, cancels response bodies after headers, and marks a source reachable only for a final 2xx response. These requests may reach private destinations, including through redirects. Only reachable reported URLs are offered to synthesis as citations, and any other URL in the synthesis is replaced with an omission marker. The returned JSON includes actual usage counters: `investigatorsUsed` counts researcher calls scheduled across all rounds (including calls that return no report); `followUpPlanningRoundsUsed` counts follow-up gap-planning calls made; and `followUpResearchRoundsUsed` counts follow-up rounds that scheduled at least one researcher task. These counts can be lower than the configured limits. The JSON also includes `sources`, `unavailableSources`, investigator reports, and the final report. Workflow code appends a deterministic `Unavailable sources` section; when no sources are reachable, synthesis is skipped. The included [`researcher` preset](../presets/researcher.md) opts into `web_search` and the `durable-subagents-search-method` skill.

To try it from any project:

1. Install the Durable Subagents Pi extension and the `@ghita-m/pi-durable-tools` package. Configure `TAVILY_API_KEY` in the extension host; the host passes the key to the tool package. Run `/agents install` to install the packaged presets and user-global `web-research` workflow. (Alternatively, copy `presets/researcher.md` to your Pi agent `agents/` directory.) The extension bundles the `durable-subagents-search-method` skill from its `.agents/skills` directory.
2. Run `/agents workflows run web-research {"question":"What changed in ...?","investigators":2}` or use `agent_workflow` with `action: "run"`, `name: "web-research"`, and equivalent JSON arguments. No project workflow copy or project-folder approval is needed for the installed global workflow. An approved project-local workflow named `web-research`, if present, takes precedence.

The `investigators` argument must be an integer from one to five (default five), and `followUpRounds` must be an integer from zero to five (default two). The `web_search` tool has no per-run quota, and this example does not set `maxTurns`.
