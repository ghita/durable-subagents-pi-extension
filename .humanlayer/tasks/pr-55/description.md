[Issue #53: Configurable search method](https://github.com/ghita/durable-subagents-pi-extension/issues/53) | [Issue #54: Personal search-skill documentation](https://github.com/ghita/durable-subagents-pi-extension/issues/54)

## Why the change

The web-research workflow should use the search method configured in the researcher preset rather than requiring one provider, while retaining Tavily as the default and keeping source reporting and citation safeguards in the workflow. The follow-up removes the bundled search skill that caused issues and moves its general evidence-based research method into the investigator assignment prompt.

## Special things to note

- Custom skills' credentials and dependencies are not preflighted; Bash-enabled researchers can run shell commands and access shell environment secrets.
- The shipped researcher preset remains configured for Tavily through `tools: [web_search]`. No search skill is bundled; users can select and configure personal skills in their researcher preset.
- The investigator prompt advises deliberate search-method use, focused queries refined only to address material gaps, exact URLs, and claims grounded in returned results. Query-count suggestions are guidance, not a quota. Search errors must be reported rather than replaced with unsupported findings.

## Change outline

The researcher preset owns the search-method selection; the workflow assignment owns general search guidance and the workflow retains control of source reporting and citation validation:

```diff
- researcher assignment requires a particular search tool and skill
+ researcher assignment follows configured preset tools and skills
+ prompt provides provider-neutral search and evidence-grounding guidance
+ search failures are reported rather than replaced with unsupported findings
+ a single workflow-owned source format feeds the existing reachability checks
- workflow rejects runs when TAVILY_API_KEY is missing
+ missing-key errors come from web_search when that default tool is invoked
- extension packages a search skill for the default researcher
+ extension ships no search skill; generic skill loading remains available
```

```text
changed responsibilities
├── examples/workflows/web-research.ts  # investigator search guidance and no Tavily preflight
├── presets/researcher.md               # general research instructions; Tavily web_search default unchanged
├── package.json and skill tests         # remove bundled skill packaging; preserve generic discovery
├── test/web-research-workflow.test.ts  # verify defaults and inline prompt guidance
└── docs/workflows.md                   # explain personal skill configuration and risks
```
