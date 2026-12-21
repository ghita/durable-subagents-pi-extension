# Agent preset files

> **Status:** Supported by the extension. Preset files are loaded once at extension initialization and refreshed with Pi `/reload`.

## Location and discovery

Presets remain user-global and live under Pi's configured agent directory. The extension resolves the base directory with Pi's `getAgentDir()` configuration; do not hard-code a home-directory path.

```text
<Pi agent directory>/agents/**/*.md
```

Discovery is recursive. The Markdown filename and folder names do not determine the preset ID; the frontmatter `name` does. A Markdown file without a `name` field is not an agent definition and is ignored, so supporting/reference Markdown can live alongside agents. A file with `name` is an agent definition and must satisfy the full schema below.

Example layout:

```text
<Pi agent directory>/agents/
├── research/
│   ├── researcher.md
│   └── sources.md          # Supporting document; no `name`, so not a preset
└── review/
    └── code-reviewer.md
```

Preset files are loaded and cached when the extension loads. Changes take effect for newly spawned agents after Pi `/reload`; they do not rewrite existing agents.

## Frontmatter and prompt body

Each agent definition has YAML frontmatter followed by a non-empty Markdown instruction body:

```md
---
name: researcher
description: Research a topic and return a concise, sourced report.
tools: [bash]
skills: [brave-search]
model: inherit
effort: inherit
---

Investigate the assigned topic. Cite sources and distinguish evidence from uncertainty.
```

In this example, `brave-search` is the exact name of a Pi skill available to the extension, and `bash` is allowed because that skill needs it. Replace both with the skill name and tool allowlist appropriate to your setup.

### Frontmatter fields

| Field | Meaning |
| --- | --- |
| `name` | Required preset ID. It must match Pi's current ID rule: 1–64 ASCII letters, numbers, `_`, or `-`, starting with a letter or number. IDs must be unique across the recursively discovered files. Duplicate IDs invalidate the colliding definitions; the extension must not choose one based on scan order. |
| `description` | Required short explanation of when this agent is useful. Shown in `/agents presets` and supplied to the parent agent to help it select a preset. |
| `skills` | Optional list of exact Pi skill names available to the managed-agent runtime. Selected skill instructions are preloaded into the agent prompt; a missing skill makes that preset unavailable when spawned. |
| `model` | Optional. Omit it or use `inherit` to follow the parent agent's model; explicit Pi model references use `provider/model-id` form. An inherited model follows later parent model changes; an explicit model stays fixed. Explicit references must resolve through Pi's model registry and configured provider authentication. |
| `effort` or `thinking` | Required. Use one field, not both. `effort` is the canonical preset field; `thinking` is accepted as a Pi-native alias. Use `inherit` to follow the parent agent's thinking level, or a supported Pi level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Inherited effort follows later parent changes; an explicit value stays fixed. Pi maps either field to its thinking-level setting. |

### Optional `tools`

`tools` is an optional YAML list of exact Pi Durable tool names:

```yaml
tools: [read, bash]
```

The default Coding Tools are `read`, `write`, `edit`, and `bash`. Extension-registered tools can also be selected by their exact registered names. For example, the packaged `web_search` tool can be explicitly allowed with:

```yaml
tools: [web_search]
```

`web_search` uses Tavily and requires `TAVILY_API_KEY` in the extension host; without it, the tool reports a configuration error. Listing tools is an exact allowlist. If `tools` is omitted, the agent receives the default Coding Tools, not extension-provided tools. An empty list is a valid allowlist that gives the agent no tools. Claude Code tool names are not accepted or translated.

### Optional `codemode`

`codemode` is an optional boolean. When `true`, the managed agent receives Pi Durable's Code Mode tool, which can compose calls only to the tools enabled for that preset. It does not expand the preset's `tools` allowlist. Code Mode's `models.*` helpers are disabled for managed agents. Omit the field or set it to `false` to disable Code Mode.

### Optional `maxTurns`

`maxTurns` is an optional positive integer that overrides `durableSubagents.maxTurns` for newly spawned agents using this preset. It limits Durable model/tool rounds in each run, not the agent's lifetime or elapsed wall-clock time; the tool calls in the last allowed round still execute before the run ends unanswered with `turn_limit`.

### Unsupported fields and validation

Only `name`, `description`, `tools`, `skills`, `model`, `codemode`, `maxTurns`, and one of `effort` or `thinking` are supported. Unknown frontmatter fields are errors; Claude-specific options such as `disallowedTools`, `permissionMode`, `hooks`, or `mcpServers` are not silently ignored. Malformed frontmatter, missing required fields, invalid values, duplicate IDs, and an empty instruction body must produce clear preset errors and must not silently broaden tool access or substitute another model.

The field names follow Claude Code's custom-subagent convention, but this is not full value/runtime compatibility. In particular, tool names are Pi-specific; `provider/model-id` is Pi-specific; and Pi's `effort: inherit`, `off`, and `minimal` values are outside Claude Code's documented effort values.

## Packaged defaults and installation

The extension ships lowercase `scout`, `review`, and `researcher` presets. `scout` and `review` inherit the current model, use only `read` and `bash`, and enable Code Mode with model helpers disabled; Scout uses low thinking and Review uses high thinking. `researcher` inherits the current model, uses the packaged `web_search` tool, and selects medium effort. `web_search` requires `TAVILY_API_KEY` in the extension host. Their definitions are included in the packaged `presets/` Markdown files.

Use `/agents presets` to see installed presets and which packaged defaults are missing. `/agents install` copies missing packaged presets into `<Pi agent dir>/agents/durable-subagents-pi-extension/` (or a numbered sibling if that directory path is occupied) and checks identity by frontmatter `name`. It refreshes the user-global `researcher` definition from the packaged version on every run, replacing the existing definition file even if it is outside the extension's namespace; other existing preset IDs are preserved. If duplicate `researcher` definitions exist, installation leaves them untouched because the target is ambiguous. The same command installs or refreshes the packaged `web-research` workflow in `<Pi agent dir>/workflows/durable-subagents-pi-extension/`; see the [workflow guide](../workflows.md). If a preset target filename is occupied by unrelated content, installation uses another unused filename. Installed files belong to the user-global libraries and remain there if the extension package is removed. After presets are installed or updated, run `/reload` before using them.

## References from an agent prompt

A prompt may tell its agent to consult a supporting file, but the extension does not automatically include adjacent Markdown files in the system prompt. The agent must read a referenced file with an available tool. Supporting files without a `name` field are not loaded as separate presets.
