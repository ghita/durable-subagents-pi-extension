[#36 — Extract and publish a backend-independent agent workflows package](https://github.com/ghita/durable-subagents-pi-extension/issues/36)

## Why the change

Project-local workflows currently depend on the Pi extension's Durable adapter, so this change publishes discovery, trust, and execution as a standalone Node.js package with a host-supplied agent backend.

## Special things to note

- Persistent approval trusts current and future scripts in `.agents/workflows/` and code they import; workflow code remains unsandboxed.
- The release pipeline clean-installs the standalone artifact, publishes it before the extension, and runs the Pi RPC smoke after publication; that published smoke was not run locally.

## Change outline

**Host-facing API**

```ts
interface WorkflowBackendRun {
  waitForReport(): Promise<string | null>;
  cancel(): Promise<void>; // idempotent and scoped to this run
}

interface WorkflowBackend {
  start(prompt, options, signal): Promise<WorkflowBackendRun>;
}

const workflows = createWorkflowManager({
  projectDirectory,
  approvalDirectory,
  confirm,
  backend,
});

workflows.list();
workflows.approve();
workflows.block();
workflows.reset();
workflows.run(name, args, signal);
```

**Run path and ownership**

```text
createWorkflowManager
  list / approve / block / reset -> shared per-project trust state
  run(name, args, signal)
    discover exact workflow snapshot -> execute trusted definition
      ctx.agent(prompt, options) -> backend.start(...)
        waitForReport() -> text | null
        cancel() on abort or run cleanup

Pi adapter -> Durable request handles, report translation, and Durable error classification
```

**Package and release boundaries**

```text
packages/agent-workflows/   # ESM API, trust controls, snapshot loader, backend contract
src/workflows/              # Pi command/tool bridge and Durable adapter
scripts/ + release.yml      # clean-install package check -> publish workflow package before extension
                               -> published Pi RPC smoke
```
