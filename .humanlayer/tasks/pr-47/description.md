[#44 — Publish a Durable-native web-search tool package](https://github.com/ghita/durable-subagents-pi-extension/issues/44) | [#45 — Expose registered Durable tools and preloaded skills through presets](https://github.com/ghita/durable-subagents-pi-extension/issues/45) | [#46 — Add a blocking web-research workflow example](https://github.com/ghita/durable-subagents-pi-extension/issues/46) | Closes #44, #45, #46

## Why the change

Agent presets can now grant researchers reusable Durable tools and skills, and the example workflow demonstrates them without coupling generic agent services to web-search metadata.

## Special things to note

- Source URLs are researcher-reported, not proven tool results; the workflow checks reachability with ordinary `fetch`, filters citations to reachable reported URLs, and cannot verify that a page supports a claim.
- Fetch uses the platform's default redirect behavior; redirect targets are not independently validated.
- The extension version is `0.7.0`; suggested search counts remain prompt guidance, with no enforced search quota or `maxTurns`.

## Change outline

Preset configuration controls the tools and instructions available to each subagent, while the workflow API remains text-only:

```text
Pi host
  ├─ registers the public Durable tools
  ├─ resolves selected Pi skills
  └─ applies preset selections
       ├─ named managed agents
       └─ workflow-private agents
            ├─ selected tools
            └─ preloaded skill instructions

WorkflowContext
  └─ agent(prompt, options) -> report string
```

The web-research example owns its report parsing and reachability checks; this logic does not enter the generic agent service:

```text
question
  -> 1–3 parallel researcher agents
  -> parse each report's delimited Sources section
  -> check up to 15 unique HTTP(S) URLs
       ├─ at most 5 checks concurrently
       └─ 5-second timeout per check
  -> synthesize using reachable reported URLs only
  -> omit citations outside that URL set
  -> append an Unavailable sources section
  -> return one JSON-compatible workflow result
```

```text
packages/
├── pi-durable-tools/       # Public ESM Durable tools; Tavily web_search
└── agent-workflows/        # Generic blocking workflows with text-only agent reports
src/
├── presets.ts              # Tool allowlists and exact skill names
├── agent-service.ts        # Selected registrations and skill injection
└── workflows/              # Generic Durable adapter for private-agent reports
examples/workflows/
└── web-research.ts         # Workflow-local source parsing, fetch checks, synthesis
presets/researcher.md + .agents/skills/search-method/
                           # Copyable researcher instructions
```
