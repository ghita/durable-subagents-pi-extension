---
name: search-method
description: Search method for evidence-based web research with durable web_search.
---

Use the `web_search` tool deliberately. Start with a focused query and refine it only when the results leave a material gap. Read the returned titles, snippets, and URLs; preserve the exact source URLs returned by the tool. Return a `SEARCH_SOURCES_JSON: ["https://..."]` line containing only URLs from your actual `web_search` results, and connect factual claims to those sources. Do not invent URLs, cite sources you did not receive from search, or make claims unsupported by the returned content. A suggested target of a few searches is guidance, not a quota; use judgment and stop when evidence is sufficient.
