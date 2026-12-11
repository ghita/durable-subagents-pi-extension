# @ghita-m/agent-workflows

Backend-independent project-local agent workflows for Node.js hosts. This ESM package discovers and lists trusted `.agents/workflows/` definitions, manages persistent per-project trust, and executes a named workflow using the host's own agent backend. It has no Pi or Durable dependency.

## Usage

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
        waitForReport: () => run.waitForReport(), // Promise<string | null>
        cancel: () => cancellation ??= run.cancel(),
      };
    },
    isFatalError: (error) => isHostFatalError(error),
  },
});

const listing = await workflows.list(); // Does not evaluate modules unless state is "trusted".
if (listing.state !== "trusted") {
  await workflows.approve(); // Confirmation names the folder and warns that scripts/imports are unsandboxed.
}
const result = await workflows.run("summarize", { path: "src" });
console.log(result.result);
```

A minimal workflow module can use the global `defineWorkflow` supplied while trusted modules are loaded:

```ts
export default defineWorkflow({
  name: "summarize",
  description: "Summarize a project path.",
  async run(input, ctx) {
    const report = await ctx.agent(`Summarize ${input.path}`, { presetId: "review" });
    return { report };
  },
});
```

`WorkflowManager` exposes `list()`, `approve()`, `block()`, `reset()`, and `run(name, args?, signal?)`. Trust is persistent for the entire resolved project's `.agents/workflows/` folder. `block()` prevents loading and execution; `reset()` deletes that project's saved trust/block entry. Listing an untrusted or blocked folder reports its supported files without evaluating them. Approval covers current and future scripts and code they import. Workflow code is arbitrary, unsandboxed Node.js code; only trust contents and dependencies you trust.

The `backend.start(prompt, options, signal)` method starts one agent run and returns a run-scoped handle with `waitForReport(): Promise<string | null>` and `cancel(): Promise<void>`. A report is text, `null` indicates no usable report, and a rejection is surfaced as a failure. The runner memoizes identical backend calls during one workflow invocation, runs `ctx.parallel()` calls concurrently, and cancels outstanding runs when the workflow ends or is aborted. A run whose handle resolves after abort is cancelled as soon as the handle arrives. `isFatalError` lets a host classify runtime-specific failures that should reject parallel execution; unclassified individual failures become `null` inside `ctx.parallel()` while successful siblings are retained.

The package keeps workflow module loading internal. Its public exports do not include the raw source snapshot loader or an unchecked definition execution API. Discovery validates containment and rejects symlinks. Each load captures a per-run source snapshot, and deferred imports remain pinned to the snapshot captured for that run.
