[#44 — Publish a Durable-native web-search tool package](https://github.com/ghita/durable-subagents-pi-extension/issues/44) | [#45 — Expose registered Durable tools and preloaded skills through presets](https://github.com/ghita/durable-subagents-pi-extension/issues/45) | [#46 — Add a blocking web-research workflow example](https://github.com/ghita/durable-subagents-pi-extension/issues/46) | Closes #44, #45, #46

## Why the change

Presets could not grant private researchers a Durable web-search tool and preloaded skill, so this adds a reusable, cited research workflow without changing the main agent’s tools.

## Special things to note

- The extension host passes `TAVILY_API_KEY` to the stateless public-tools package; Bash-enabled subagents may inherit the key, an accepted V1 limitation.
- Citation sources are collected from successful `web_search` results tied to each investigator conversation; search-count guidance is not enforced as a quota, and the workflow does not add `maxTurns`.
- The extension version is `0.7.0` so the release workflow’s exact-version guard can publish the updated extension.

## Change outline

The host registers the public tool and resolves preset selections only for subagents:

```text
Pi host
  ├─ passes TAVILY_API_KEY to the public-tools extension
  ├─ loads the available Pi skill catalog
  └─ preset selection
       ├─ omitted tools -> existing Coding Tools defaults
       └─ explicit tools/skills -> selected extensions + full skill instructions
            ├─ named managed agents
            └─ workflow-private agents
```

The web-research workflow keeps the research stages bounded and citations tied to actual tool output:

```text
question
  -> validate 1–3 investigators
  -> run researcher preset calls in parallel
       -> web_search -> { query, results: [{ title, url, content }] }
       -> attach successful tool results for that private conversation
  -> collect exact returned URLs
  -> synthesize with that URL allowlist
  -> remove unsupported citations
  -> return one JSON-compatible result
```

```text
packages/
├── pi-durable-tools/       # Public ESM Durable tools; Tavily web_search
└── agent-workflows/        # Optional per-call backend metadata
src/
├── presets.ts              # Tool allowlists and exact skill names
├── agent-service.ts        # Selected registrations, skill injection, source metadata
├── runtime.ts              # Host configuration and skill catalog
└── workflows/              # Durable adapter for per-investigator results
examples/workflows/
└── web-research.ts         # Bounded parallel research and citation-safe synthesis
presets/researcher.md + .pi/skills/search-method/
                           # Copyable researcher instructions
```
