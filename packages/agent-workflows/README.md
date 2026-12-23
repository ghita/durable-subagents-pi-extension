# @ghita-m/agent-workflows

Backend-independent project-local agent workflows for Node.js hosts. The package discovers and executes workflow modules under a project's `.agents/workflows/` directory, manages persistent per-project trust, and delegates agent work to a host-supplied backend. It has no Pi or Durable dependency.

## Writing a workflow script

### Where scripts go

Create a JavaScript or TypeScript module anywhere under the project root's `.agents/workflows/` directory. Discovery is recursive. Supported extensions are `.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, and `.cts`; TypeScript declaration files such as `*.d.ts` are ignored.

The folder must be trusted before its modules can be evaluated or run. Trust applies to the whole folder, including scripts added or changed later. Evaluating a module executes its top-level code and its imports, so keep work in the workflow's `run` function and only trust scripts and dependencies you trust. Workflow code is not sandboxed.

### Define and export workflows

The loader provides `defineWorkflow` as a global while loading trusted workflow modules. Export each workflow definition as a default or named export:

```ts
export default defineWorkflow<{ path: string }, { report: string | null }>({
  name: "summarize",
  description: "Summarize a project path.",
  async run(input, ctx) {
    const report = await ctx.agent(`Summarize ${input.path}`, { presetId: "scout" });
    return { report };
  },
});
```

Named exports work too:

```ts
export const inspect = defineWorkflow<{ path?: string }, { report: string | null }>({
  name: "inspect-project",
  description: "Inspect a project path.",
  async run(input, ctx) {
    const path = input?.path ?? ".";
    const report = await ctx.agent(`Inspect ${path}`, { presetId: "review" });
    return { report };
  },
});
```

The export name (`inspect`) is independent of the workflow's `name` (`inspect-project`). Workflow names must be non-empty and unique across all discovered modules. Each definition requires a non-empty `description` and a `run` function. A module may export helpers as well; only values created by `defineWorkflow` are treated as workflow definitions. `defineWorkflow` returns a shallow-frozen definition object.

### Workflow definition and input/output contract

The public definition shape is:

```ts
interface WorkflowDefinition<TInput = unknown, TResult = unknown> {
  name: string;
  description: string;
  run: (input: TInput | undefined, context: WorkflowContext) => TResult | Promise<TResult>;
}
```

Use the type parameters to describe the input and result for TypeScript scripts. The host passes the JSON-compatible `args` supplied to `run`; if no args are provided, the input is `{}`. The `input` parameter is typed as possibly `undefined`, so handle that if your workflow allows it.

A workflow may return synchronously or return a promise. Its result must be JSON-compatible: `null`, booleans, strings, finite numbers, arrays, or plain objects containing JSON-compatible values. A top-level `undefined` is also allowed to mean “no result.” Nested `undefined`, `bigint`, functions, class instances, `Date`, `Map`, cyclic values, `NaN`, and infinities are not valid results. Workflow arguments are subject to the same JSON-compatible validation.

### `WorkflowContext`

The `run(input, ctx)` function receives this context:

```ts
interface WorkflowAgentOptions {
  presetId?: string;
  label?: string;
}

interface WorkflowContext {
  /** Aborted when this workflow invocation is cancelled. */
  signal: AbortSignal;

  /** Replace the run's current flat phase. */
  phase(title: string): void;

  /** Emit informational progress without changing the phase. */
  log(message: string): void;

  /** Start/await one agent report. */
  agent(prompt: string, options?: WorkflowAgentOptions): Promise<string | null>;

  /** Run calls concurrently; ordinary per-call failures are returned as null. */
  parallel<T>(calls: ReadonlyArray<() => T | Promise<T>>): Promise<Array<T | null>>;
}
```

`phase(title)` replaces one flat current phase; it is not a stack. Prefer calls at workflow-level transitions. `log(message)` adds informational progress without changing that phase. Both reject empty/whitespace-only text and truncate longer messages to 500 characters. Progress is observer/UI data, not a workflow result or content added to model context. Concurrent `parallel()` tasks may call these methods, but their calls race to set the single current phase. Avoid racing global phase updates. Never report prompts, hidden reasoning, secrets, or raw tool input/output.

#### `ctx.agent(prompt, options)`

- `prompt` must contain non-whitespace text.
- `options` and `options.presetId` are optional. `ctx.agent(prompt)`, `ctx.agent(prompt, {})`, and `ctx.agent(prompt, { label: "inspection" })` are no-preset calls; the host backend uses its default agent configuration and does not implicitly select a preset.
- When supplied, `options.presetId` must contain non-whitespace text and identifies a preset understood and validated by the host backend.
- `options.label` is optional descriptive metadata. It must contain non-whitespace text when supplied; it is not an agent address or a handle for later follow-up.
- The promise resolves to the agent's text report, or `null` when the backend has no usable report. Backend failures may reject; use `try`/`catch` when you need to handle a failure directly.
- Identical calls within one workflow invocation share their in-flight work and resolved outcome. Identity is the exact prompt, `presetId`, and `label` (omitted preset and label are treated as `null`). Use a different label to request an independent call with the same prompt and configuration. Calls are not shared across separate workflow invocations.
- Await agent calls. Runs still outstanding when the workflow ends or is cancelled are cancelled by the workflow runner.

#### `ctx.parallel(thunks)`

Pass functions (thunks) so the calls can be started concurrently. The returned array preserves the input order. Each ordinary per-call failure becomes `null`; successful sibling results are retained. The host backend can classify particular failures as fatal, in which case `ctx.parallel()` rejects instead of returning partial results. Invalid arguments and cancellation also reject.

```ts
const [left, right] = await ctx.parallel([
  () => ctx.agent("Review the design", { presetId: "review", label: "left" }),
  () => ctx.agent("Review the design", { presetId: "scout", label: "right" }),
]);

// null means no usable report or an ordinary per-call failure; don't use truthiness,
// because valid results such as an empty string, false, or 0 must be preserved.
const available = [left, right].filter((value) => value !== null);
```

The `T` in `Array<T | null>` is the thunk result type. If `T` itself includes `null`, the returned value cannot distinguish that from a per-call failure; use a different result shape if that distinction matters.

#### Cancellation

`ctx.signal` is aborted when the caller cancels the workflow. Pass it to other APIs that support `AbortSignal` if you want those operations to stop too. The runner passes cancellation to its backend and cancels outstanding agent runs. A promise from unrelated work that ignores the signal is not automatically cancelled; it may continue after the workflow stops awaiting it. Avoid starting unawaited work unless you manage its cancellation yourself.

### Example: combine two agent reports

```ts
export default defineWorkflow<{ question: string }, {
  leftReport: string | null;
  rightReport: string | null;
}>({
  name: "compare-reports",
  description: "Ask two agents the same question and return both reports.",
  async run(input, ctx) {
    if (!input?.question?.trim()) {
      throw new Error('Provide input like {"question":"..."}.');
    }

    ctx.phase("Collecting independent reviews");
    ctx.log("Starting two private reviewers.");
    const [leftReport, rightReport] = await ctx.parallel([
      () => ctx.agent(input.question, { presetId: "review", label: "left" }),
      () => ctx.agent(input.question, { presetId: "scout", label: "right" }),
    ]);

    ctx.phase("Comparing reports");
    const comparison = await ctx.agent(
      `Compare these reports for: ${input.question}\n\nLeft: ${leftReport}\n\nRight: ${rightReport}`,
      { presetId: "review", label: "comparison" },
    );
    ctx.log("Review comparison is ready.");
    return { leftReport, rightReport, comparison };
  },
});
```

## Running workflows from a host

The host creates a manager with the project directory, an approval-state directory, an interactive confirmation callback, and an agent backend:

```ts
import { createWorkflowManager } from "@ghita-m/agent-workflows";

const workflows = createWorkflowManager({
  projectDirectory: process.cwd(),
  approvalDirectory: "/path/to/user-agent-config",
  confirm: async ({ title, message }) => askUser(title, message),
  backend: {
    async start(prompt, options, signal) {
      const run = await myAgent.start({ prompt, preset: options.presetId, label: options.label, signal });
      let cancellation: Promise<void> | undefined;
      return {
        waitForReport: () => run.waitForReport(),
        cancel: () => cancellation ??= run.cancel(),
      };
    },
    isFatalError: (error) => isHostFatalError(error),
  },
});

const listing = await workflows.list();
if (listing.state !== "trusted") {
  const approval = await workflows.approve();
  if (approval.state !== "trusted") throw new Error("Workflow folder was not approved.");
}

const outcome = await workflows.run("summarize", { path: "src" });
console.log(outcome.result);
```

`WorkflowManager` exposes:

- `list(): Promise<ProjectWorkflowListing>` — lists supported files and, only when trusted, evaluates modules to report workflow names/descriptions. Evaluation executes module top-level code.
- `approve(): Promise<WorkflowControlResult>` — asks the host's `confirm` callback to trust the entire workflow folder.
- `block(): Promise<WorkflowControlResult>` — persistently blocks workflow evaluation and execution for this project.
- `reset(): Promise<WorkflowControlResult>` — removes this project's saved trusted/blocked state; it becomes untrusted.
- `run(name, args?, signal?, observer?): Promise<WorkflowRunOutcome>` — runs a named trusted workflow. `args` defaults to `{}`; a backend is required. An optional observer must be supplied before execution starts. The result is `{ workflowName, result }`.

Trust is stored in `approvalDirectory/project-workflow-trust.json`, keyed by the resolved project directory. `WorkflowControlResult` reports the trust `state`, project and workflow-directory paths, discovered files, and (for approval) whether confirmation succeeded. `ProjectWorkflowListing` adds `workflows`, `evaluated`, and `errors` fields. When the folder is untrusted or blocked, `list()` reports discovered files without evaluating their modules.

### Backend contract

The host supplies a `WorkflowBackend`:

```ts
interface WorkflowBackendActivity {
  message: string;
}

interface WorkflowBackend {
  start(
    prompt: string,
    options: WorkflowAgentOptions,
    signal: AbortSignal,
    onActivity: (activity: WorkflowBackendActivity) => void,
  ): Promise<WorkflowBackendRun>;
  isFatalError?(error: unknown): boolean;
}

interface WorkflowBackendRun {
  waitForReport(): Promise<string | null>;
  cancel(): Promise<void>;
}
```

Each successful `start` returns a handle for that specific run. `waitForReport()` resolves to report text or `null`, and may reject on failure. `cancel()` should be idempotent and cancel only that handle's run. The runner passes the invocation signal and an activity callback to `start`, stops waiting when it aborts, and calls `cancel()` for outstanding handles. `isFatalError` lets the host identify failures that should reject `ctx.parallel()`; other per-call failures are converted to `null` there. Backend start failures and invalid workflow-agent arguments are fatal.

The callback may be called while `start()` is pending or while the runner waits for the report. Forward only a short, display-safe summary, never a prompt, hidden reasoning, secret, or raw tool input/output. The workflow engine bounds activity messages to 500 characters, adds run/agent IDs and sequence numbers, and ignores activity after that attempt settles. Activity delivery must not affect report waiting, cancellation, or error classification. Backends without an activity source can omit events. Stop/detach the source on report completion, failure, and cancellation; the engine's late-callback guard is not a substitute for source cleanup. If the source attaches after child creation, close the snapshot-to-live gap with an atomic snapshot-and-subscribe/cursor handoff and prevent or deduplicate handoff duplicates.

For example, adapt a backend's *safe summary* stream while ensuring the adapter closes it on every terminal path:

```ts
async start(prompt, options, signal, onActivity) {
  const run = await myAgent.start({
    prompt,
    preset: options.presetId,
    label: options.label,
    signal,
    // The adapter must use a gap-free snapshot/subscription handoff if this
    // source becomes available only after child creation.
    onSafeActivity: ({ summary }) => onActivity({ message: summary }),
  });
  let stopped: Promise<void> | undefined;
  const stopActivity = () => stopped ??= run.stopActivitySource();
  return {
    async waitForReport() {
      try { return await run.waitForReport(); }
      finally { await stopActivity(); }
    },
    async cancel() {
      try { await run.cancel(); }
      finally { await stopActivity(); }
    },
  };
}
```

## Invocation-scoped progress observation

Pass the observer when starting the invocation, so it sees events from the beginning:

```ts
import { createWorkflowManager, runWorkflowDefinition } from "@ghita-m/agent-workflows";
import type { WorkflowRunEvent } from "@ghita-m/agent-workflows";

const events: Array<WorkflowRunEvent> = [];
const view = { currentPhase: undefined as string | undefined, logs: [] as Array<string>, events };
const observer = (event: WorkflowRunEvent) => {
  events.push(event);
  if (event.type === "phase") view.currentPhase = event.title;
  if (event.type === "log") view.logs.push(event.message);
};

// Setup/trust workflows as usual, then attach before this invocation begins.
const outcome = await workflows.run("compare-reports", args, undefined, observer);

// The lower-level execution API accepts the same observer in its options object:
await runWorkflowDefinition({ backend, definition, args, signal, observer });
```

The typed event union contains `run.started`, `phase`, `log`, `agent.status`, `agent.activity`, and `run.settled`. Every event has an invocation-unique `runId` and a per-run `seq` starting at 1. The engine centrally assigns sequence numbers; they represent observed delivery order, not causal order across concurrent agents or concurrent logging. Agent lifecycle events are automatic for actual memoized backend attempts (identical calls share the same agent ID/lifecycle); phases and logs are reported explicitly by workflow authors. A retry after a failed attempt gets a new agent ID.

After lookup and input/preflight validation succeed, `run.started` is emitted immediately before the workflow body. Preflight rejection emits no events. An admitted invocation emits exactly one `run.settled` after execution and outstanding-run cleanup: `completed` includes a valid `undefined` result, `failed` covers execution/result/backend/cleanup failures, and `cancelled` means cancellation won and the invocation ended by abort. These events carry status, not errors or workflow results. The normal returned outcome or thrown error remains authoritative.

Observers are synchronous, should return quickly, and are best-effort: thrown exceptions are suppressed. Synchronous observer work can still block the event loop, so enqueue heavier work yourself. This is a complete in-memory stream only when observed from invocation start. It is invocation-scoped and non-persistent: there is no history registry, persistence, replay, `getRunDetail`, or late attachment. Events are display-only and bounded to 500 characters per text field.

## Public API and types

The package exports `createWorkflowManager`, `defineWorkflow`, and `WORKFLOW_PROGRESS_TEXT_MAX_LENGTH` as values. It exports these types: `WorkflowAgentOptions`, `WorkflowContext`, `WorkflowDefinition`, `WorkflowBackend`, `WorkflowBackendActivity`, `WorkflowBackendRun`, `WorkflowRunEventBase`, `WorkflowRunEvent`, `WorkflowRunObserver`, `WorkflowManager`, `WorkflowManagerOptions`, `WorkflowControlResult`, `ProjectWorkflowListing`, `WorkflowListEntry`, `WorkflowApprovalPrompt`, `WorkflowTrustState`, `WorkflowJsonValue`, and `WorkflowRunOutcome`.

Import the types from the package when writing host-side TypeScript. Workflow modules themselves use the loader-provided global `defineWorkflow` and receive `WorkflowContext` as the second argument to `run`.

The package keeps workflow module loading internal. Its public exports do not include the raw source snapshot loader or an unchecked definition execution API. Discovery validates containment and rejects symlinks. Each load captures a per-run source snapshot, and deferred imports remain pinned to the snapshot captured for that run.
