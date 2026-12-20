[Issue #53: Configurable search method](https://github.com/ghita/durable-subagents-pi-extension/issues/53) | [Issue #54: Personal search-skill documentation](https://github.com/ghita/durable-subagents-pi-extension/issues/54)

## Why the change

The web-research workflow's Tavily-only preflight and provider-specific prompts prevent researchers from using a user's configured search skill; this makes search methods customizable while preserving Tavily defaults and citation safeguards.

## Special things to note

- Custom skills' credentials and dependencies are not preflighted; Bash-enabled researchers can run shell commands and access shell environment secrets.
- The shipped researcher preset remains configured for Tavily through `web_search` and the bundled search-method skill.

## Change outline

The researcher preset now owns the search-method choice while the workflow retains control of source reporting and citation validation:

```diff
- researcher assignment requires web_search and durable-subagents-search-method
+ researcher assignment follows configured preset tools and skills
+ search failures are reported rather than replaced with unsupported findings
+ a single workflow-owned source format feeds the existing reachability checks
- workflow rejects runs when TAVILY_API_KEY is missing
+ missing-key errors come from web_search when that default tool is invoked
```

```text
changed responsibilities
├── examples/workflows/web-research.ts  # provider-neutral investigator prompt and no Tavily preflight
├── presets/researcher.md               # general research instructions; Tavily defaults unchanged
├── test/web-research-workflow.test.ts  # verify defaults and override-ready prompts
└── docs/workflows.md                   # explain personal skill configuration and risks
```
