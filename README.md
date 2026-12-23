# Pi Durable Subagents

**Delegate work to background agents, keep working while they run, and return to the same named agents for follow-up tasks.**

[![npm version](https://img.shields.io/npm/v/pi-durable-subagents-extension)](https://www.npmjs.com/package/pi-durable-subagents-extension)
[![CI](https://github.com/ghita/durable-subagents-pi-extension/actions/workflows/pr-checks.yml/badge.svg)](https://github.com/ghita/durable-subagents-pi-extension/actions/workflows/pr-checks.yml)
[![License](https://img.shields.io/github/license/ghita/durable-subagents-pi-extension)](LICENSE)

Pi Durable Subagents is a Pi extension for managing named, reusable agents backed by `@earendil-works/pi-durable`. Ask Pi to delegate work, or manage agents directly with `/agents`.

<table>
  <tr>
    <td align="center" valign="top">
      <img src="docs/images/herdr-live-agent.png" alt="Herdr shows a running implementation agent in the Agents list." width="100%">
      <em>Follow a named agent's activity in Herdr App.</em>
    </td>
    <td align="center" valign="top">
      <img src="docs/images/pi-web-research-workflow.png" alt="Pi TUI showing the web-research workflow running with progress and a clarification step." width="100%">
      <em>Run a packaged research workflow directly from Pi; Herdr is optional.</em>
    </td>
  </tr>
</table>

## What you can do

- **Delegate and resume.** Agents work in the background, keep their own durable conversations, and report back to Pi. Send follow-up tasks to the same named agent, even after resuming a session.
- **Automate repeatable work.** Run JavaScript or TypeScript workflows that coordinate agents in parallel. Packaged examples include `repo-tour` and `web-research`.
- **Stay in control.** Use `/agents` to manage work and inspect status, usage, and costs. Optional integrations show agent activity in Herdr TUI workspace panes or in child terminals when Pi runs in an HC-managed terminal, as in Herdr App.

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

## Quick start

Install the packaged presets and workflows. Reload Pi before using newly installed or updated presets:

```text
/agents install
/reload
/agents presets
```

**For durable agents:** use a persisted Pi session and configure a model and provider authentication in Pi. The extension uses Pi's model registry and credentials; it does not store a separate provider credential.

Spawn a preset agent:

```text
/agents spawn scout -- Map the main modules and report how they fit together.
```

Send a follow-up to the same agent to continue its durable conversation:

```text
/agents send scout Check whether the project has tests for those modules.
/agents status scout
```

Or ask Pi to delegate in natural language:

> Start a named agent called `researcher` and ask it to compare the main approaches in this project. Continue with my other request while it works, then summarize its report when it arrives.

Try a packaged workflow:

```text
/agents workflows run repo-tour
```

## How it works

Pi's agent delegation and `/agents` commands use the same extension service and agent registry. Child agents have their own durable conversations. Their reports return to the main Pi agent as steering messages; if Pi is busy, a report is delivered after the current tool batch.

```mermaid
flowchart LR
    User[You] --> Main[Main Pi agent]
    Main -->|agent request| Service[Durable Subagents extension]
    User -->|/agents commands| Service
    Service <--> Registry[Agent registry and SQLite sidecar]
    Service -->|spawn or send task| Child[Named durable agents]
    Child -->|completed report| Service
    Service -->|steering message| Main
    Child -. activity .-> TerminalHerdr[Herdr panes]
    Child -. activity .-> HerdrApp[Herdr child terminals]
```

The main-agent/subagent communication design was inspired by [Pi's background subagent example](https://github.com/earendil-works/pi/blob/main/packages/durable/test/examples/22-subagent-background.ts).

## Workflows

Workflows turn repeatable multi-agent tasks into JavaScript or TypeScript functions. Project workflows live in `.agents/workflows/`; packaged user-global workflows are installed with `/agents install`. List them with `/agents workflows`, run one with `/agents workflows run <name> [JSON arguments]`, or let Pi invoke one through the `agent_workflow` tool.

Workflows run in the current project context and can coordinate private, one-shot agents in parallel. An approved same-name project workflow takes precedence over its global counterpart. Global workflows need no project-folder approval; local workflows do. Workflow code and its imports are not sandboxed.

After `/agents install`, try `repo-tour` to get an evidence-backed introduction to the current project. It uses two agents in parallel—without requiring named presets—to map the codebase and find the development commands, then returns a combined tour:

```text
/agents workflows run repo-tour
```

Trust a project's `.agents/workflows/` folder with `/agents workflows approve` before running project-local code. This existing approval policy is scoped to the project folder and stored in user-local Pi configuration; it covers current and future scripts. Installed user-global workflows do not require project approval, and an approved local workflow of the same name wins. **Workflow code and its imports are not sandboxed.** Use `/agents workflows block` to disable project-local workflows or `/agents workflows reset` to clear that folder's trust state. The implementation is also published as [`@ghita-m/agent-workflows`](packages/agent-workflows/README.md), allowing other Node.js hosts to supply their own confirmation and agent backend without Pi or Durable. See the [workflow guide](docs/workflows.md) for the `defineWorkflow` API, `ctx.parallel`, and more detail. [`compare-reports`](examples/workflows/compare-reports.ts) remains a fan-out-and-combine authoring example; copy it into `.agents/workflows/` and approve the folder before running it.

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

The Pi agent tool supports the same management operations and shares the command interface's registry, presets, history, and service.

Names containing spaces can be quoted. A spawn name matching a preset ID uses that preset by default; `--preset` selects another preset without changing the instance name. Unknown or invalid explicit presets fail before an agent is created. Spawning without a preset creates an unconfigured agent with all tools available. Name collisions receive a numeric suffix. Agents remain registered after completing or stopping, so later `send` calls resume their conversation. Sending to a busy agent adds work to its existing conversation. `stop --all` affects managed agents only, not the main Pi agent.

## Features in detail

### Durable conversations and reports

Each managed agent is stored in a SQLite sidecar under a `durable-subagents-extension` subfolder beside its Pi transcript, named `<transcript-base>.durable.sqlite`. Resuming that transcript reopens its agents, work, and pending reports. For compatibility, an existing sidecar in the transcript folder is reused in place; it is not moved automatically. A deleted Pi transcript can leave an orphan sidecar; automatic cleanup is intentionally not implemented.

Reports are extension-authored custom steering messages, not user commands. When Pi is busy, a report is queued for the next model call after the current tool batch; when Pi is idle, it triggers a turn immediately. Steering can redirect the main agent's current task, but does not interrupt a tool already running. Each report includes a stable ID; the extension acknowledges it only after the entry is visible in Pi's session. Pi's transcript and the Durable sidecar cannot be committed atomically, so a crash or storage divergence at that boundary can still produce at-least-once delivery. Message counters are stored with the managed-agent registry and updated idempotently around stable report/request IDs.

Named-agent status remains scoped to registered managed agents; workflow-private agents stay absent from `/agents list`, `status`, and other management actions. `/agents stats` includes named managed-agent usage plus a grouped `Workflow-private` row, while excluding the main Pi conversation. `/agents usage` reports model-response usage from the current Pi transcript, grouped by main agent, named managed agent, or workflow-private agents and then provider/model. Private conversation ownership is recorded atomically with child/task creation in the session's Durable sidecar, and usage is recovered from child conversation entries rather than report delivery. The session footer and `/agents usage` include the appended named/private model-response usage. Usage includes input, output, reasoning, image-output, cache-read/cache-write (including 1-hour cache writes), total tokens, and the corresponding cost categories. Each scope also shows `CH` (cache-read divided by input + cache-read + cache-write). Compaction, branch-summary, and tool-result usage is shown separately as session maintenance when the transcript records it. Usage cost uses the best available provider-reported or model-catalog value, so aggregate costs may mix those sources.

### Presets

Presets are user-global Markdown files discovered recursively under:

```text
<Pi configured agent directory>/agents/**/*.md
```

The base directory comes from Pi's `getAgentDir()` configuration. A file defines a preset only when its YAML frontmatter contains `name`; Markdown without `name` is ignored and can be used as supporting documentation. The frontmatter `name`, not the filename or folder, is the preset ID and must be unique. For example:

```md
---
name: codebase-guide
description: Explore a codebase and report its main modules.
tools: [read, bash]
model: inherit
effort: low
codemode: true
---

Map the main modules and explain how they fit together, citing relevant files.
```

`name`, `description`, and either `effort` or Pi-native `thinking` are required. `model` is optional and defaults to the parent model; it also accepts `inherit` or `provider/model-id`. Explicit model references must resolve through Pi's model registry and configured provider authentication. `effort` (or its `thinking` alias) accepts `inherit` or `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` (mapped to Pi's thinking level). Inherited model and effort follow later parent changes; explicit values remain fixed for existing agents.

`tools` is optional and Pi-specific. Supported durable-native tools are `read`, `write`, `edit`, and `bash`; an explicit list (including an empty list) is an exact allowlist. If omitted, all four tools are available. Optional `maxTurns` overrides the extension-wide managed-agent turn limit for this preset and must be a positive integer. Claude Code tool names and Claude-only settings are not supported. Unknown frontmatter fields, malformed definitions, duplicate IDs, invalid settings, and empty instruction bodies are reported as preset errors and never silently broaden tool access or substitute another model. The `/agents presets` listing includes each description and its available tools; the main agent receives the descriptions to help it select a useful preset.

Preset files are read and cached when the extension loads. Changes apply to new agents after Pi `/reload`; they do not rewrite existing agents.

The extension includes these packaged presets:

| Preset | Use it for | Model | Thinking | Tools | Code Mode |
|---|---|---|---|---|---|
| `scout` | Evidence-backed codebase reconnaissance | Inherited | Low | `read`, `bash` | Yes; model helpers disabled |
| `review` | Finding correctness, security, and maintainability issues | Inherited | High | `read`, `bash` | Yes; model helpers disabled |
| `researcher` | Web research with verifiable sources | Inherited | Medium | `web_search` | No |

`/agents presets` identifies missing defaults and recommends `/agents install`. Installation adds missing packaged presets and refreshes `researcher` and `web-research`; other existing preset IDs are preserved. It is safe to repeat, and installed files remain after package removal. Run `/reload` after installing or updating presets before using them. Preset instructions are in [`presets/`](presets/); workflow authoring is covered in the [workflow guide](docs/workflows.md).

See [the agent preset file guide](docs/agents/agent-files.md) for the complete schema, installation behavior, and portability caveats.

### Running-agent footer

By default, in Pi's interactive TUI, the footer temporarily shows a moving spinner and a stacked status block for every running managed agent. Each block includes the agent name, its state (`queued`, `running`, or `idle`), short model ID and thinking level, cumulative assistant turns and executed tool uses, cumulative message in/out counts and cost, an estimated context-token count, and a one-line preview of its latest request. `[fresh]` appears only for an agent's first task. Idle and completed agents are omitted, and the built-in footer returns when no managed agent is running.

Use `/agents footer alwaysOn` to keep the custom footer visible and show managed-agent summaries even after they become idle. `/agents footer activity` restores the default behavior, showing only active agents and keeping the footer for the three-second hide delay. This setting lasts for the current Pi extension process.

The display refreshes about once a second while agents are running. Context usage is a proxy from the latest model-reported input usage and may lag until the agent's next model response. On short terminals, task previews are hidden before agent status lines. The extension recreates the normal cwd, usage, model, and extension-status footer lines while its custom multi-line footer is active.

### Herdr live agent panes

In Herdr-managed terminals, the extension can display agent activity in a bounded pool of panes. The default budget is three; it limits displays, not agent execution. Configure the budget with `/agents herdr panes`. See the [Herdr live agent panes guide](docs/herdr.md) for requirements, assignment behavior, and recovery details.

When Pi runs in an HC-managed terminal, active agents are also shown in dedicated child renderer terminals. This observer uses local IPC and does not create workspace panes. It keeps up to three idle renderers as recent display history, evicting the longest-idle renderer when needed; active renderers are not capped. Idle times survive extension reload through HC labels, and reactivated agents reuse their renderer with a clean replay. Active renderers are pinged about once per second and recreated after two failures only after ownership is verified. Renderers are named `dsa-<sanitized-agent-name>-<hash>` and end with the parent Pi terminal.

### Managed-agent execution limits

Every newly spawned named or workflow-private agent is configured with a finite Durable turn limit and a bounded Bash command timeout. Configure the extension-specific values in Pi's effective `~/.pi/agent/settings.json` or project `.pi/settings.json`:

```json
{
  "durableSubagents": {
    "maxTurns": 100,
    "bashTimeoutSeconds": 120,
    "bashMaxTimeoutSeconds": 300
  }
}
```

`maxTurns` is a positive integer number of model/tool rounds **per run** (default `100`); a preset may override it with its own positive-integer `maxTurns`. A run that reaches the limit ends unanswered with a `turn_limit` outcome and a clear no-answer report. This is not a wall-clock limit or a lifetime cap: the final round's tools still execute.

`bashTimeoutSeconds` and `bashMaxTimeoutSeconds` are positive finite durations in **seconds**; they default to `120` and `300`, respectively. The first supplies the timeout if the model omits one; the second is a hard cap on model-requested Bash timeouts. Shorter valid requested timeouts are preserved. An expired command is terminated and returned as a normal tool error. The Bash timeout bounds one command, while `maxTurns` bounds repeated model/tool rounds; both are needed because a turn limit does not interrupt an already-running command. Invalid settings fail managed runtime initialization with the setting name and expected value. Settings are read from Pi's effective settings when the managed runtime opens and apply to newly spawned agents.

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

### Reusable Node.js runtime

The managed-agent execution service is also published as [`@ghita-m/pi-durable-subagents`](./packages/pi-durable-subagents), a Node.js ESM package with TypeScript declarations and no dependency on `pi-coding-agent`. Hosts provide Durable storage, a model catalog, and an execution environment. See the [runtime package guide](./packages/pi-durable-subagents/README.md) and [ADR-0003](./docs/adr/adr-0003-managed-agent-runtime-package-and-v2-state.md) for integration details.

## Common questions

**Do I need Herdr?** No. Herdr panes are optional; agents and workflows can be managed from Pi with `/agents` and the `agent_workflow` tool.

**Where is durable agent state stored?** In a SQLite sidecar under `durable-subagents-extension/` beside the persisted Pi transcript. Resuming the transcript reopens its agents and pending work.

**Why don't newly installed or updated presets appear?** Presets are read when the extension loads. Run `/reload` after `/agents install` before using them.

**Are project-local workflows sandboxed?** No. Approval trusts the project's workflow folder; workflow code and its imports run without sandboxing. Review the files before approving them.

## Development

Run the offline checks with:

```sh
npm test
npm run lint
npm run typecheck
npm run check:runtime-package
```

The runtime check builds and packs `@ghita-m/pi-durable-subagents`, then imports the extracted tarball rather than the workspace link.

The optional `npm run test:model-bridge` makes a real model request through Pi's configured provider authentication and is not part of the offline test suite. It uses Pi's configured default model, or you can set `PI_DURABLE_MODEL=provider/model` to choose one.
