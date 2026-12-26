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

`/agents install` installs or refreshes packaged workflows in `<Pi agent dir>/workflows/durable-subagents-pi-extension/`. These user-global scripts are listed by `/agents workflows` and can be run with `/agents workflows run <name> [JSON arguments]` from any project without project-folder approval. They run through the current project's agent runtime and context. Existing `.agents/workflows/` approval, block, and reset behavior is unchanged: when the current project folder is approved, a same-name local definition takes precedence; otherwise, the user-global definition remains available. Re-running `/agents install` replaces the packaged workflow copy with the version shipped by the installed extension.

### Try `repo-tour`

Run `/agents install`, then `/agents workflows run repo-tour` to get an evidence-backed introduction to the current project. The workflow asks two no-preset agents to work in parallel: one maps the project's purpose and structure; the other finds setup, test, build, lint, and typecheck commands. A third no-preset agent combines their reports into a concise tour with repository-relative file references. It is designed to be read-only: the agent instructions ask them not to modify project files. Each run uses the current project as its context and returns the tour and source reports to the caller.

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

`args` is passed as the `input` parameter to `run(input, ctx)`. If omitted, it defaults to `{}`. All invocation arguments must be JSON-compatible. To validate their application shape at runtime, declare an `argsSchema` using TypeBox; only definitions that declare this field get shape validation. Validation runs before `run` and before any backend agent starts, without coercion, and invalid arguments reject with `workflow_invalid_arguments`. Definitions without `argsSchema` retain JSON-compatibility-only behavior. The schema also infers the `run` input type:

```ts
const Type = defineWorkflow.schema;
const Args = Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false });

export default defineWorkflow({
  name: "inspect",
  description: "Inspect a project path.",
  argsSchema: Args,
  async run(input, ctx) {
    // input is inferred as { path: string }
    return ctx.agent(`Inspect ${input.path}`);
  },
});
```

A TypeScript generic alone still describes types only; use `argsSchema` when runtime field validation is required.

A workflow may return synchronously or return a promise. Its result must be JSON-compatible: `null`, a boolean, a finite number, a string, an array, or a plain object recursively containing those values. Top-level `undefined` is also allowed and means there is no result. Values such as `Date`, `Map`, `bigint`, functions, class instances, cyclic objects, nested `undefined`, `NaN`, and infinities are rejected. Both the command and tool wait for the workflow to finish and return its result once. `ctx.signal` is aborted when the invocation is cancelled.

To get this guide's location from the `agent_workflow` tool, call it with `{"action":"help"}`. The response provides the path to this file so an agent can read the full authoring guide.

`ctx.agent(prompt, options?)` creates a private one-shot subagent and waits for that request's text report. `options` and `options.presetId` are optional: `ctx.agent(prompt)`, `ctx.agent(prompt, {})`, and `ctx.agent(prompt, { label: "inspection" })` all use no-preset configuration. In that mode the child inherits the main/parent agent's effective model and thinking level, and uses the extension's normal default Coding Tools and managed-agent execution-policy configuration. It does not get any named preset's instructions, tool allowlist, or skills, and no preset is selected implicitly. Supplying `{ presetId: "review", label: "inspection" }` continues to resolve and validate that preset and use its configured behavior. `label` is optional descriptive identity, not an address or a follow-up handle. Every distinct call gets independent work; a workflow call never reuses or changes an ordinary managed agent, even when its label matches that agent's name. Private workflow subagents and their reports do not appear in ordinary agent listing, lookup, `send`, or chat steering.

Identical calls in one run share their execution and outcome, including concurrent calls and ordinary failures that resolve to `null`. Identity is the prompt plus `{ presetId, label }`, with omitted preset and label treated as `null`; choose a different label for an independent attempt with the same prompt and configuration. Each workflow run starts fresh and shares no subagent conversation or memoized result with another run.

An ordinary per-agent failure or missing report resolves to `null` whether or not the call is inside `ctx.parallel`. Invalid arguments, cancellation, and hard Durable runtime failures reject instead of becoming `null`. `ctx.parallel(thunks)` runs calls concurrently, waits for all of them, and preserves successful sibling results when an ordinary per-item failure happens. Cancellation stops unfinished subagents owned by that run, including a subagent whose spawn was still in progress. Workflow-awaited reports are consumed by the workflow and are never delivered as ordinary steering messages, including if they arrive after cancellation. Use `value !== null` when filtering parallel results so valid `false`, `0`, or empty strings are preserved.

### Structured workflow subagent calls

Use `ctx.agent({ prompt, outputSchema, presetId?, label? })` instead of `ctx.agent()` when the next stage needs validated data. The optional `inputSchema` form takes `input` and a typed `prompt` builder instead of a string prompt. Define schemas with the TypeBox builders on `defineWorkflow.schema`; the input is validated before any child starts and the output type is inferred from `outputSchema`. Use `Type.Object(...)` for the output root. Output schemas use a [supported JSON Schema subset](../packages/agent-workflows/README.md#ctxagentstructuredcall); for example, use a string `pattern` instead of a custom `format`. The workflow rejects unsupported output constraints before spawning and snapshots the schema before invoking the prompt builder.

Durable adds `submit_result` to that private child's model tools without removing its preset tools or exposing submission to Code Mode. Use schema descriptions rather than JSON-format instructions in the prompt. Invalid tool arguments are reported to the same conversation for correction. The first valid submission is saved durably, and the workflow waits for the child to finish; final prose cannot stand in for a submission. Handle `{ kind: "no_submission", diagnostic? }` separately from `{ kind: "submitted", value }`. Cancellation and runtime failures still reject. See the [package authoring guide](../packages/agent-workflows/README.md#ctxagentstructuredcall) for an example and backend contract.

## Private-agent activity source limitation

Workflow-private agents currently provide trustworthy lifecycle milestones only (`starting`, `running`, and a terminal status). The private service API returns a request handle and supports cancellation and report waiting; it has no explicit child-authored safe-activity reporting API. The extension's host-side conversation activity projection is not a suitable substitute: it includes user prompts, assistant text, tool arguments, and tool results, and it is designed for named managed agents rather than request-scoped private agents. Therefore the Durable workflow adapter does not infer a message from a prompt, transcript, or tool activity and does not emit `agent.activity`. A future activity source must be explicitly safe, associated with one private request, bounded, and detached on every terminal path before it can be forwarded. Until then, a workflow footer shows lifecycle state and any workflow-authored `phase()`/`log()` events, but no invented child activity.

The extension footer consumes invocation-scoped events for both `/agents workflows run` and `agent_workflow`. It keeps simultaneous runs separate by run ID, nests child rows, sanitizes terminal control characters, and truncates each row to terminal width. It displays the terminal run state briefly before removing it; absent backend activity simply leaves the child lifecycle row without an activity message. Only observer metadata is rendered—not workflow prompts, reports/model output, or raw tool inputs/outputs.

See [`examples/workflows/compare-reports.ts`](../examples/workflows/compare-reports.ts) for a fan-out-and-combine authoring example. To run it, copy it into the current project's `.agents/workflows/` folder and approve that folder first.

## web-research workflow

The repository also includes [`examples/workflows/web-research.ts`](../examples/workflows/web-research.ts), a blocking workflow that runs at most five preset-backed investigators in parallel and retains successful reports when a sibling fails. Clarity, planning, and investigation use structured workflow subagent calls. A submitted unclear decision asks the user to clarify; a missing submission stops planning and reports the failed clarity check instead. Investigators submit findings and a typed source list with titles, exact URLs, and relevance notes. Source submission does not establish which search method produced a URL. Synthesis remains a prose `ctx.agent()` call.

The workflow validates every unique, syntactically valid reported URL, with at most five concurrent GET requests and a five-second timeout per request; there is no total URL-check or citation-count cap. Every reachable reported URL is offered to synthesis as a citation, and any other URL in the synthesis is replaced with an omission marker. It uses ordinary `fetch` redirect behavior, cancels response bodies after headers, and marks a source reachable only for a final 2xx response. HTTP 429 is noted as rate-limited with reachability unconfirmed. Invalid or unreachable URLs remain listed separately and are not offered as citations. These requests may reach private destinations, including through redirects. The returned user-facing result includes `question`, `metadata`, `sources`, and the final `report`. The saved JSON contains the full `WebResearchResult`, including the agent-call trace, `unavailableSources`, `excludedSources`, a structured `evidenceGaps` array, and a top-level `run` object. `stopReason` and `deferredTasks` are included in the JSON and Markdown only when the planner requested further work that an input limit blocked. If the follow-up-round limit is reached after a planner marks coverage insufficient and the allowed research batch runs, the stop reason notes that no additional coverage check ran, so whether still more research is needed remains unknown. `run.callerArgs` records the supplied arguments; `run.effective` records the resolved investigator/follow-up limits, output directory, and reviewer/researcher preset IDs; and `run.usage` records investigators scheduled and follow-up planning/research rounds actually used. Workflow code appends a deterministic `Unavailable sources` section to the report; when no sources are reachable, synthesis is skipped. Every completed run writes the complete result to `<outputDirectory>/<question-slug>_research.json` (the slug is limited to 30 characters) and a readable Markdown companion to `<outputDirectory>/<question-slug>_research.md`. The Markdown includes run settings, report, evidence gaps, sources, and collapsible prompt/response sections for each agent call. The JSON and Markdown traces record structured outcomes, including missing submissions and their diagnostics when available, alongside the synthesis text. `outputDirectory` is an optional argument and defaults to the process working directory; the result’s `metadata` records both filenames and absolute paths plus `savedAt`. If the base filenames already exist, the workflow uses matching numeric suffixes (`_research-1.json` and `_research-1.md`, then `-2`, and so on) instead of overwriting either file. The shipped [`researcher` preset](../presets/researcher.md) remains configured for Tavily through `tools: [web_search]`. No search skill is bundled. The default `web_search` tool returns its own actionable error if `TAVILY_API_KEY` is missing; the workflow itself does not preflight it.

### Use a personal search skill

The investigator prompt follows the search method selected in the `researcher` preset rather than requiring a particular provider. The shipped preset defaults to Tavily through `web_search`, but no search skill is bundled. To use a personal Pi web-search skill, copy or edit your installed `researcher` preset and add the skill to its `skills` selection and the required tool names to its `tools` allowlist. For example, a locally installed Brave Search skill could be configured as follows; Brave Search is only an example and is not bundled with this extension. A script-based skill may need Bash in the preset's tools:

```yaml
skills: [brave-search]
tools: [bash]
```

Use the actual skill name and allow only the tools it needs; if it uses Pi tools directly rather than a shell script, allow those tools instead. Make sure the skill's credentials, external programs, and other dependencies are installed and available to the extension host. A researcher allowed to use Bash can run shell commands and access shell environment secrets, including credentials inherited by its process, so grant Bash only when you trust the skill and its commands. The workflow does not preflight arbitrary custom-skill credentials or dependencies; those skills and tools must report their own errors. The workflow's prompt provides general search guidance, but it does not verify which search method produced a URL or establish provenance for an arbitrary custom skill.

To try it from any project:

1. Run `/agents install` to install the packaged presets and user-global `web-research` workflow. Alternatively, copy `presets/researcher.md` to your Pi agent `agents/` directory and adapt it as above. No search skill is installed or bundled; select and configure your own personal skill in the researcher preset if desired.
2. Run `/agents workflows run web-research {"question":"What changed in ...?","investigators":2}` or use `agent_workflow` with `action: "run"`, `name: "web-research"`, and equivalent JSON arguments. Set `outputDirectory` in the JSON arguments to choose a different artifact directory. Optional `reviewerPresetId` and `researcherPresetId` arguments select alternate installed presets for planning/clarification/synthesis and investigation respectively; use these to route stages through separately configured models or tools. A preset's model connection does not guarantee that model supports all required agent capabilities, so validate the chosen model/tool setup for your task. The defaults remain `review` and `researcher`.

The `investigators` argument must be an integer from one to five (default five), `followUpRounds` must be an integer from zero to five (default two), `outputDirectory` must be a non-empty path when provided, and either preset ID must be a non-empty string when provided.
