# @ghita-m/pi-durable-subagents

A Node.js ESM managed-agent runtime over `@earendil-works/pi-durable`. This package has no dependency on `pi-coding-agent`; hosts supply their Durable-native model catalog, storage, execution environment, optional telemetry, and additional Durable extensions.

```ts
import { openManagedAgentRuntime } from "@ghita-m/pi-durable-subagents";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createModels } from "@earendil-works/pi-ai/models";

const runtime = await openManagedAgentRuntime({
  storage: await openNodeSqliteStorage("./agents.sqlite"),
  models: createModels(),
  env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? process.cwd() }),
  rootAgent: { model: { provider: "provider", modelId: "model" } },
});
try {
  await runtime.service.spawn({ name: "researcher", message: "Summarize the project." });
  const reports = await runtime.service.pendingReports();
  for (const report of reports) {
    await deliverToHost(report);
    await runtime.service.markReportDelivered(report.id);
  }
} finally {
  await runtime.close();
}
```

For a request-scoped wait, keep the tagged acknowledgement returned by `spawn()` (`kind: "spawn"`) or `send()` (`kind: "message"`) and pass it to `runtime.service.waitForReport(acceptedRequest)`. This waits for and returns only that request's report, even when several requests are outstanding. It returns `undefined` if the request ends without producing a report (for example, when aborted). Waiting does not mark an ordinary managed-agent report delivered: hosts must still deliver it and call `markReportDelivered(report.id)` when their delivery is acknowledged. The existing `spawn()` and `send()` methods continue to return asynchronous acceptance acknowledgements.

`spawnPrivate({ message, config })` creates a one-shot child conversation that is not registered as a managed agent. Its conversation ID is recorded in the root Durable document atomically with child and reporter-task creation, so a caller interruption after the commit cannot leave the private conversation unowned. Its `PrivateAgentRequest` handle (tagged with `kind: "private"`) can be passed to `waitForReport()` and `cancelPrivate()`; its report is excluded from `pendingReports()` and carries request ownership metadata, so it cannot fall back to ordinary host-chat delivery. It has no name-based lookup or follow-up API.

When opening through `openManagedAgentRuntime()`, pass `outputSchema` (JSON Schema with `type: "object"` at the root) to `spawnPrivate()` to enable a request-specific model-only `submit_result` tool. The runtime validates arguments using Durable's tool-schema semantics. The standalone workflow API restricts the keywords it passes to this runtime so its own output check agrees with Durable. Use the same `waitForReport()` method for private text and structured requests: it returns a tagged `{ kind: "report", report }`, `{ kind: "submission", outcome }`, or `{ kind: "no_report" }` result. The submission outcome is `{ kind: "submitted", value }` or `{ kind: "no_submission", diagnostic? }`. An aborted request rejects with `AbortError`; runtime failures also reject. `cancelPrivate()` works for both kinds of private request. The schema and registration are persisted with the request and reconstructed for in-flight work before the harness resumes on reopen. Its submitted value never enters the ordinary report queue.

The runtime selects Durable `CodingTools` by default. Code Mode and extensions passed to `openManagedAgentRuntime({ extensions })` are registered but not enabled for an agent unless that agent's native Durable `config.extensions` selects them. Runtime-owned telemetry instrumentation uses the optional `telemetry` context; exporter configuration and shutdown remain host-owned.

Passing storage transfers ownership immediately. `runtime.close()` closes the Harness (and thus storage) and the Code Mode sandbox. Do not separately close the returned borrowed `harness` or `root`, or the transferred storage. Models, environment, telemetry/exporters, additional extension definitions, and resources owned by those extensions remain host-owned and should be closed by the host after `runtime.close()`. If initialization fails, runtime-owned resources and transferred storage are cleaned up before the promise rejects.

The `app.durable-subagents` document is version 2. Version 1 is explicitly rejected; there is no migration. The document is initialized lazily when the runtime opens, and contains only managed-agent execution and report-delivery state.

## API reference

The package's public API is exported from `src/index.ts` and documented with TypeDoc comments. Generate the HTML reference from the repository root with:

```sh
npm --workspace packages/pi-durable-subagents run docs
```

The generated reference is written to `packages/pi-durable-subagents/docs/api/`.
