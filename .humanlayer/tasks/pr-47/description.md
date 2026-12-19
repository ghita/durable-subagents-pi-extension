[#44 — Publish a Durable-native web-search tool package](https://github.com/ghita/durable-subagents-pi-extension/issues/44) | [#45 — Expose registered Durable tools and preloaded skills through presets](https://github.com/ghita/durable-subagents-pi-extension/issues/45) | [#46 — Add a blocking web-research workflow example](https://github.com/ghita/durable-subagents-pi-extension/issues/46) | [#48 — Centralize dynamic preset tool discovery and resolution](https://github.com/ghita/durable-subagents-pi-extension/issues/48) | Closes #44, #45, #46, #48

## Why the change

Presets can now select any registered Durable tool through one runtime registry, while the packaged web-search tools and research workflow make those capabilities useful without coupling generic agent services to web-search metadata.

## Special things to note

- Explicit `tools: []` remains empty, Code Mode remains opt-in, and ambiguous tool names—including a selected `codemode` tool alongside Code Mode—fail instead of silently choosing a provider.
- Research URLs are researcher-reported; reachability checks do not prove how a URL was found or that its content supports a claim, and redirect targets are not independently validated.
- The registry-to-agent configuration has Durable harness coverage; the production host's `ManagedAgentRuntime.extensions` wiring is type-checked but not directly exercised by a dedicated integration test.

## Change outline

The host builds one tool registry from managed-runtime registrations, and each preset resolves its exact allowlist to tool registrations and owners before agent creation:

```text
ManagedAgentRuntime.extensions
  ├─ codingTools
  └─ additional
       └─ ToolRegistry (built once)
            ├─ duplicate name -> fail with provider details
            └─ resolve(preset.tools)
                 └─ exact tools + first-use owners
                      └─ AgentService { extensions, tools, modelTools }

Code Mode
  └─ added only for codemode: true
       └─ name collision with a selected tool -> fail
```

```text
src/
├── tool-registry.ts       # discovers registrations, resolves names and owners
├── presets.ts             # validates exact, unique names without a tool allowlist
├── runtime.ts             # builds registry from managed-runtime extensions
└── agent-service.ts       # applies exact tool/extension selection and Code Mode

packages/
├── pi-durable-tools/      # Durable-native web_search tool
└── agent-workflows/       # blocking workflow API for private managed agents

examples/workflows/
└── web-research.ts        # bounded researcher fan-out and source checks
```

```text
question
  -> researcher preset selects web_search through ToolRegistry
  -> parallel reports with declared sources
  -> bounded HTTP(S) reachability checks
  -> synthesis limited to reachable reported URLs
  -> cited research result plus unavailable-source notes
```
