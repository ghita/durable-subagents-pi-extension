# `@ghita-m/pi-durable-tools`

A small ESM package exposing `createDurableToolsExtension()` and `createWebSearchTool()` for Durable hosts. It provides the stateless Tavily-backed `web_search` tool.

## Install and configure

Install this package alongside `@earendil-works/pi-durable` and `typebox`. The host is responsible for reading `TAVILY_API_KEY` and passing it explicitly:

```ts
import { createDurableToolsExtension } from "@ghita-m/pi-durable-tools";

const publicTools = createDurableToolsExtension({ tavilyApiKey: hostConfig.tavilyApiKey });
// Register publicTools with the Durable registry. Select it only for agents
// whose preset allowlist includes `web_search`.
```

The package does not read process environment variables, log credentials, persist search state, enforce caller budgets, or generate answers. Searches use Tavily's general topic, request at most five results, disable generated answers, and have a 30-second abort-aware timeout. Each bounded result contains `title`, `url`, and `content`; the response also includes the query. Missing credentials and provider failures return actionable tool errors without exposing the key. V1 does not filter `TAVILY_API_KEY` from the process environment inherited by Bash-enabled subagents; that is an accepted limitation.

Pass a custom `fetch` implementation to either factory for deterministic tests or a host-specific transport. No live key or network is needed for tests.
