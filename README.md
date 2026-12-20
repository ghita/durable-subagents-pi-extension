# Pi Durable Subagents

**Delegate work to background agents, keep working while they run, and return to the same named agents for follow-up tasks.**

Pi Durable Subagents is a Pi extension for managing named, reusable agents backed by `@earendil-works/pi-durable`. Ask Pi to delegate work to an agent, or manage agents directly with `/agents`.

<table>
  <tr>
    <td align="center" valign="top">
      <img src="docs/images/herdr-live-agent.png" alt="Herdr shows the durable-subagents workspace and a running implementation agent in the Agents list, highlighted with a callout." width="100%">
      <em>Run a named implementation agent in the background and keep its live activity visible in Herdr App.</em>
    </td>
    <td align="center" valign="top">
      <img src="docs/images/subagent-delegation.png" alt="Pi delegates work to named agents and shows their activity in separate terminal panes." width="100%">
      <em>Delegate from the main Pi conversation and follow the child agents at work in Herdr TUI terminal panes.</em>
    </td>
  </tr>
</table>

## Why use it?

- **Delegate and keep going.** Spawn work asynchronously; the agent reports back to the main Pi conversation when it finishes.
- **Reuse named agents.** Each agent keeps its own durable conversation. Send follow-up work to the same agent, including after resuming the Pi session.
- **Choose how to work.** Ask Pi to delegate work to an agent, or manage agents yourself with `/agents`.
- **See what's happening.** Track active work, requests, usage, and costs in the Pi footer and with agent status commands. The main session also *accumulates* the tokens/cost of all spawned agents so that you can see everything directly in the orchestrator. 
- **Start with packaged tools.** Run `/agents install` to add the included agent definition presets and the user-global `web-research` workflow; customize preset tools allowlists, models, thinking levels, included skills as needed.
- **Optionally use live Herdr panes.** In a Herdr-managed TUI terminal or Herdr.App a bounded pool of panes (or terminal childs) shows agent activity so you can see what your agents are doing.

## How it works

Pi's agent delegation and `/agents` commands use the same extension service and agent registry. Child agents have their own durable conversations. Their reports return to the main Pi agent as steering messages; if Pi is busy, a report is delivered after the current tool batch.

```mermaid
flowchart LR
    User[You] --> Main[Main Pi agent]
    Main -->|agent request| Service[Durable Subagents extension]
    User -->|/agents commands| Service
    Service <--> Registry[Agent registry and SQLite sidecar]
    Service -->|spawn or send task| Child[Named durable sub-agents]
    Child -->|completed report| Service
    Service -->|steering message| Main
    Child -. activity panes .-> TerminalHerdr[Terminal Herdr observer opens workspace panes]
    Main -. child renderer terminals .-> HerdrApp[herdr.app observer opens child terminals under coding agent]
    Child -. activity updates .-> HerdrApp
```

The main-agent/sub-agent communication design was inspired by [Pi's background subagent example](https://github.com/earendil-works/pi/blob/main/packages/durable/test/examples/22-subagent-background.ts).

### Reusable Node.js managed-agent runtime

The execution service is also published independently as [`@ghita-m/pi-durable-subagents`](./packages/pi-durable-subagents). It is a Node.js ESM package with TypeScript declarations and does not depend on `pi-coding-agent`. Hosts provide Durable storage, a Durable-native model catalog and execution environment, optional telemetry, and any extra Durable extensions. The Pi extension remains responsible for Pi presets, model bridging, session storage, activity observers/feed, telemetry exporters, and Pi report delivery. See the [runtime package guide](./packages/pi-durable-subagents/README.md) and [ADR-0003](./docs/adr/adr-0003-managed-agent-runtime-package-and-v2-state.md) for its API, ownership contract, release path, and v2 persistence choice.

## Install

Install from npm:

```sh
pi install npm:pi-durable-subagents-extension
```

Or install directly from GitHub:

```sh
pi install git:github.com/ghita/durable-subagents-pi-extension
```

For local development, load the extension directly:

```sh
pi --extension ./src/index.ts
```

## Requirements

- Pi `1.5.2` or compatible.
- A persisted Pi session transcript. Temporary or transcript-less sessions cannot use durable agents.
- A model available through Pi's `ModelRegistry` and configured provider authentication. The extension reuses Pi's model registry; it does not ask for or store a second credential.

## Quick start

Install the packaged presets if they are missing, then reload Pi before using newly installed presets:

```text
/agents install
/reload
/agents presets
```

For example, start the Scout preset with:

```text
/agents spawn scout -- Map the main modules and report how they fit together.
```

Or ask Pi to delegate a task in natural language, for example:

> Start a named agent called `researcher` and ask it to compare the main approaches in this project. Continue with my other request while it works, then summarize its report when it arrives.

Or spawn and manage an agent directly:

```text
/agents spawn researcher -- Compare the main approaches in this project and report the tradeoffs.
/agents list
/agents send researcher Check whether the project has tests for those approaches.
/agents status researcher
```

Pi's agent tool supports `spawn`, `send`, `list`, `status`, `stop`, `stop-all`, `stats`, and `usage`. It shares the same registry, presets, history, and service as `/agents`.

## Workflows — beta, initial support

Project-local workflows let you turn a repeatable, multi-agent task into a JavaScript or TypeScript function under `.agents/workflows/`; packaged user-global workflows are installed under the Pi agent directory's `workflows/` library with `/agents install`. Discover both with `/agents workflows`, then run one with `/agents workflows run <name> [JSON arguments]` or ask the main Pi agent to call the `agent_workflow` tool. Approved same-name project-local workflows take precedence in that project; otherwise global workflows are available from any project without project-folder approval. Workflow execution still uses the current project context. A workflow coordinates private, one-shot agents: it can fan out work in parallel, collect their reports, and return a combined result to the main agent.

For example, `compare-reports` asks Review and Scout agents the same question in parallel, then gives both reports to a comparison agent:

```mermaid
flowchart LR
    Main[Main Pi agent] -->|invoke workflow| Workflow[Workflow orchestrator]
    Workflow -->|parallel request| Review[Review agent]
    Workflow -->|parallel request| Scout[Scout agent]
    Review -->|report| Workflow
    Scout -->|report| Workflow
    Workflow -->|combine reports| Compare[Comparison agent]
    Compare -->|report| Workflow
    Workflow -->|combined result| Main
```

```text
/agents workflows
/agents workflows run compare-reports {"question":"Compare the main approaches in this project."}
```

Trust a project's `.agents/workflows/` folder with `/agents workflows approve` before running project-local code. This existing approval policy is scoped to the project folder and stored in user-local Pi configuration; it covers current and future scripts. Installed user-global workflows do not require project approval, and an approved local workflow of the same name wins. **Workflow code and its imports are not sandboxed.** Use `/agents workflows block` to disable project-local workflows or `/agents workflows reset` to clear that folder's trust state. The implementation is also published as [`@ghita-m/agent-workflows`](packages/agent-workflows/README.md), allowing other Node.js hosts to supply their own confirmation and agent backend without Pi or Durable. See the [workflow guide](docs/workflows.md) for the `defineWorkflow` API, `ctx.parallel`, and more detail; the [example workflow](examples/workflows/compare-reports.ts) shows this fan-out-and-combine pattern.

## Commands

```text
/agents help
/agents presets
/agents install
/agents list
/agents status <name>
/agents spawn <name> [--preset <preset-id>] -- <task>
/agents send <name> <message>
/agents stop <name>
/agents stop --all
/agents stats
/agents usage
/agents footer alwaysOn|activity
/agents herdr panes
/agents herdr panes <K>
```

Names containing spaces can be quoted. If a spawn name matches a preset ID, that preset is used by default; `--preset` can select a different preset while retaining the chosen instance name. Explicitly requested preset IDs must exist and be valid; an unknown or invalid preset fails before an agent is created. Spawning without a preset remains an unconfigured, all-tools agent. Name collisions—including with idle agents—receive a numeric suffix. Agents remain registered after completing or stopping work, and later `send` operations reuse their conversation. A send to busy work is steered into the existing agent. `stop --all` affects managed work only, never the main Pi agent.

## Features in detail

### Durable conversations and reports

Each managed agent is stored in a SQLite sidecar under a `durable-subagents-extension` subfolder beside its Pi transcript, named `<transcript-base>.durable.sqlite`. Resuming that transcript reopens its agents, work, and pending reports. For compatibility, an existing sidecar in the transcript folder is reused in place; it is not moved automatically. A deleted Pi transcript can leave an orphan sidecar; automatic cleanup is intentionally not implemented.

Reports are extension-authored custom steering messages, not user commands. When Pi is busy, a report is queued for the next model call after the current tool batch; when Pi is idle, it triggers a turn immediately. Steering can redirect the main agent's current task, but does not interrupt a tool already running. Each report includes a stable ID; the extension acknowledges it only after the entry is visible in Pi's session. Pi's transcript and the Durable sidecar cannot be committed atomically, so a crash or storage divergence at that boundary can still produce at-least-once delivery. Message counters are stored with the managed-agent registry and updated idempotently around stable report/request IDs.

Named-agent status remains scoped to registered managed agents; workflow-private agents stay absent from `/agents list`, `status`, and other management actions. `/agents stats` includes named managed-agent usage plus a grouped `Workflow-private` row, while excluding the main Pi conversation. `/agents usage` reports model-response usage from the current Pi transcript, grouped by main agent, named managed agent, or workflow-private agents and then provider/model. Private conversation ownership is recorded atomically with child/task creation in the session's Durable sidecar, and usage is recovered from child conversation entries rather than report delivery. The session footer and `/agents usage` include the appended named/private model-response usage. Usage includes input, output, reasoning, image-output, cache-read/cache-write (including 1-hour cache writes), total tokens, and the corresponding cost categories. Each scope also shows `CH` (cache-read divided by input + cache-read + cache-write). Compaction, branch-summary, and tool-result usage is shown separately as session maintenance when the transcript records it. Usage cost uses the best available provider-reported or model-catalog value, so aggregate costs may mix those sources.

### Managed-agent execution limits

Every newly spawned named or workflow-private agent is configured with a finite Durable turn limit and a bounded Bash command timeout. These limits apply only to child agents, never the outer Pi conversation. Configure the extension-specific values in Pi's effective `~/.pi/agent/settings.json` or project `.pi/settings.json`:

```json
{
  "durableSubagents": {
    "maxTurns": 100,
    "bashTimeoutSeconds": 120,
    "bashMaxTimeoutSeconds": 120
  }
}
```

`maxTurns` is a positive integer number of model/tool rounds **per run** (default `100`); a preset may override it with its own positive-integer `maxTurns`. A run that reaches the limit ends unanswered with a `turn_limit` outcome and a clear no-answer report. This is not a wall-clock limit or a lifetime cap: the final round's tools still execute.

`bashTimeoutSeconds` and `bashMaxTimeoutSeconds` are positive finite durations in **seconds**, both defaulting to `120`. The first supplies the timeout if the model omits one; the second is a hard cap on model-requested Bash timeouts. Shorter valid requested timeouts are preserved. An expired command is terminated and returned as a normal tool error. The Bash timeout bounds one command, while `maxTurns` bounds repeated model/tool rounds; both are needed because a turn limit does not interrupt an already-running command. Invalid settings fail managed runtime initialization with the setting name and expected value. Settings are read from Pi's effective settings when the managed runtime opens and apply to newly spawned agents.

### Presets

Presets are user-global Markdown files discovered recursively under:

```text
<Pi configured agent directory>/agents/**/*.md
```

The base directory comes from Pi's `getAgentDir()` configuration. A file defines a preset only when its YAML frontmatter contains `name`; Markdown without `name` is ignored and can be used as supporting documentation. The frontmatter `name`, not the filename or folder, is the preset ID and must be unique. For example:

```md
---
name: researcher
description: Research a topic and return a concise, sourced report.
tools: [read, bash]
model: inherit
effort: high
---

Search the project and return a concise summary with file references.
```

`name`, `description`, and either `effort` or Pi-native `thinking` are required. `model` is optional and defaults to the parent model; it also accepts `inherit` or `provider/model-id`. Explicit model references must resolve through Pi's model registry and configured provider authentication. `effort` (or its `thinking` alias) accepts `inherit` or `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` (mapped to Pi's thinking level). Inherited model and effort follow later parent changes; explicit values remain fixed for existing agents.

`tools` is optional and Pi-specific. Supported durable-native tools are `read`, `write`, `edit`, and `bash`; an explicit list (including an empty list) is an exact allowlist. If omitted, all four tools are available. Optional `maxTurns` overrides the extension-wide managed-agent turn limit for this preset and must be a positive integer. Claude Code tool names and Claude-only settings are not supported. Unknown frontmatter fields, malformed definitions, duplicate IDs, invalid settings, and empty instruction bodies are reported as preset errors and never silently broaden tool access or substitute another model. The `/agents presets` listing includes each description and its available tools; the main agent receives the descriptions to help it select a useful preset.

Preset files are read and cached when the extension loads. Changes apply to new agents after Pi `/reload`; they do not rewrite existing agents.

The extension ships these defaults:

| Preset | Use it for | Model | Thinking | Tools | Code Mode |
|---|---|---|---|---|---|
| `scout` | Codebase reconnaissance with evidence and file paths | Inherited | Low | `read`, `bash` | Yes; model helpers disabled |
| `review` | Reviewing changes for correctness, security, and regressions | Inherited | High | `read`, `bash` | Yes; model helpers disabled |

`/agents presets` identifies missing defaults and recommends `/agents install`. Installation copies missing packaged presets into the user-global agent library and installs the packaged `web-research` workflow into `<Pi agent dir>/workflows/durable-subagents-pi-extension/`. Preset IDs and workflow files are never overwritten, installation is safe to repeat, and copies remain after package removal. Package upgrades do not replace user copies; delete an installed workflow file and run `/agents install` to get its updated packaged version. Run `/reload` after installing presets before using them. The preset instructions are Markdown files under `presets/`; see the [workflow guide](docs/workflows.md) for workflow details.

See [the agent preset file guide](docs/agents/agent-files.md) for the complete schema, installation behavior, and portability caveats.

### Running-agent footer

By default, in Pi's interactive TUI, the footer temporarily shows a moving spinner and a stacked status block for every running managed agent. Each block includes the agent name, its state (`queued`, `running`, or `idle`), short model ID and thinking level, cumulative assistant turns and executed tool uses, cumulative message in/out counts and cost, an estimated context-token count, and a one-line preview of its latest request. `[fresh]` appears only for an agent's first task. Idle and completed agents are omitted, and the built-in footer returns when no managed agent is running.

Use `/agents footer alwaysOn` to keep the custom footer visible and show managed-agent summaries even after they become idle. `/agents footer activity` restores the default behavior, showing only active agents and keeping the footer for the three-second hide delay. This setting lasts for the current Pi extension process.

The display refreshes about once a second while agents are running. Context usage is a proxy from the latest model-reported input usage and may lag until the agent's next model response. On short terminals, task previews are hidden before agent status lines. The extension recreates the normal cwd, usage, model, and extension-status footer lines while its custom multi-line footer is active.

### Herdr live agent panes

In Herdr-managed terminals, the extension can display agent activity in a bounded pool of panes. The default budget is three; it limits displays, not agent execution. Configure the budget with `/agents herdr panes`. See the [Herdr live agent panes guide](docs/herdr.md) for requirements, assignment behavior, and recovery details.

When Pi runs in an HC-managed terminal, active agents are also shown in dedicated child renderer terminals. This observer uses local IPC and does not create workspace panes. It keeps up to three idle renderers as recent display history, evicting the longest-idle renderer when needed; active renderers are not capped. Idle times survive extension reload through HC labels, and reactivated agents reuse their renderer with a clean replay. Active renderers are pinged about once per second and recreated after two failures only after ownership is verified. Renderers are named `dsa-<sanitized-agent-name>-<hash>` and end with the parent Pi terminal.

### Opt-in OpenTelemetry

Telemetry export is disabled unless `DURABLE_SUBAGENTS_OTLP_ENDPOINT` is set. The value is the OTLP collector base endpoint (for example, `http://localhost:4318`); HTTP/protobuf is the default transport and the extension sends traces to `/v1/traces` and metrics to `/v1/metrics`. Set `OTEL_EXPORTER_OTLP_PROTOCOL=grpc` for an OTLP/gRPC collector. Standard OpenTelemetry headers, signal-specific endpoints, timeouts, resource attributes, and metric export interval settings are also honored. For example:

```powershell
$env:DURABLE_SUBAGENTS_OTLP_ENDPOINT = "http://localhost:4318"
$env:OTEL_EXPORTER_OTLP_HEADERS = "Authorization=Bearer%20collector-token"
pi
```

```sh
DURABLE_SUBAGENTS_OTLP_ENDPOINT=http://localhost:4318 \
OTEL_EXPORTER_OTLP_HEADERS='Authorization=Bearer%20collector-token' pi
```

When enabled, traces cover managed-agent requests through child model/tool activity and report delivery. Task text, assistant responses, tool-call arguments, and tool outputs are included (each field is capped at 64 KiB with truncation metadata); hidden reasoning is excluded, and credential-like keys in tool arguments are redacted. Free-form task and tool content may still contain sensitive data, so configure a trusted collector and review its access and retention policies. Telemetry setup/export failures are fail-open: agent work continues and telemetry may be lost. The extension does not write operational details or task content to a plain-text log. See the [full telemetry guide](docs/telemetry.md) for HTTP/protobuf and gRPC setup, configuration, and troubleshooting.

## Development

Run the offline checks with:

```sh
npm test
npm run typecheck
npm run check:runtime-package
```

The runtime check builds and packs `@ghita-m/pi-durable-subagents`, then imports the extracted tarball rather than the workspace link.

The optional `npm run test:model-bridge` makes a real model request through Pi's configured provider authentication and is not part of the offline test suite. It uses Pi's configured default model, or you can set `PI_DURABLE_MODEL=provider/model` to choose one.
