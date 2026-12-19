import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";

const SearchParameters = Type.Object({
	query: Type.String({ minLength: 1, maxLength: 500, description: "General-topic search query." }),
}, { additionalProperties: false });

const SearchOutput = Type.Object({
	query: Type.String(),
	results: Type.Array(Type.Object({
		title: Type.String(),
		url: Type.String(),
		content: Type.String(),
	})),
});

type SearchResult = { title: string; url: string; content: string };

const TavilyResponseSchema = Type.Object({
	results: Type.Optional(Type.Array(Type.Object({
		title: Type.Optional(Type.String()),
		url: Type.Optional(Type.String()),
		content: Type.Optional(Type.String()),
	}, { additionalProperties: true }))),
}, { additionalProperties: true });

const MAX_TITLE = 200;
const MAX_URL = 2048;
const MAX_CONTENT = 1200;
const MAX_QUERY = 500;
const MAX_RESULTS = 5;
const MAX_OUTPUT_BYTES = 110_000; // Worst case: 17,740 code units x 6 escaped bytes + 199 JSON bytes = 106,639.
const REQUEST_TIMEOUT_MS = 30_000;

function bounded(value: string | undefined, limit: number): string {
	return (value ?? "").slice(0, limit);
}

function errorResult(message: string) {
	return { output: [{ type: "text" as const, text: message }], isError: true };
}

/** Build a stateless Tavily web-search tool. The host supplies credentials; no ambient environment is read. */
export function createWebSearchTool(options: {
	tavilyApiKey?: string;
	fetch?: typeof fetch;
}): ToolRegistration<typeof SearchParameters> {
	const request = options.fetch ?? fetch;

	const tool: ToolRegistration<typeof SearchParameters> = {
		name: "web_search",
		description: "Search the web for up to five general-topic results. Returns source title, URL, content snippet, and the original query; it does not generate an answer.",
		parameters: SearchParameters,
		structuredOutputSchema: SearchOutput,
		outputLimits: { maxBytes: MAX_OUTPUT_BYTES, maxLines: 60, retain: "head" },
		async execute(args, _api, context) {
			const query = args.query.trim();

			if (query === "") {return errorResult("web_search requires a non-empty query.");}

			if (!options.tavilyApiKey) {return errorResult("web_search is unavailable: configure TAVILY_API_KEY in the extension host.");}

			const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
			const signal = context.abortSignal === undefined ? timeout : AbortSignal.any([context.abortSignal, timeout]);

			try {
				const response = await request("https://api.tavily.com/search", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ api_key: options.tavilyApiKey, query, topic: "general", max_results: MAX_RESULTS, include_answer: false }),
					signal,
				});

				if (!response.ok) {
					return errorResult(`Tavily web search failed with HTTP ${response.status}. Check provider availability and the extension host's Tavily credentials.`);
				}

				const payload: unknown = await response.json();

				if (!Value.Check(TavilyResponseSchema, payload) || payload.results === undefined) {
					return errorResult("Tavily returned an unexpected response. Check the provider configuration and try again.");
				}

				const results: Array<SearchResult> = payload.results.slice(0, MAX_RESULTS).flatMap(({ title, url, content }) => {
					if (url === undefined) {return [];}

					return [{ title: bounded(title, MAX_TITLE), url: bounded(url, MAX_URL), content: bounded(content, MAX_CONTENT) }];
				});

				const output = { query: query.slice(0, MAX_QUERY), results };

				return { output: [{ type: "text" as const, text: JSON.stringify(output) }], structuredOutput: output, details: output };
			} catch (error) {
				if (context.abortSignal?.aborted) {throw error;}

				if (signal.aborted) {return errorResult("Tavily web search timed out after 30 seconds. Try again with a shorter query.");}

				return errorResult("Tavily web search could not reach the provider. Check network connectivity and Tavily service status.");
			}
		},
	};

	return tool;
}

/** Create the public package's Durable extension without reading process environment variables. */
export function createDurableToolsExtension(options: { tavilyApiKey?: string; fetch?: typeof fetch } = {}): Extension {
	return { name: "durable-public-tools", tools: [createWebSearchTool(options)] };
}

export const WEB_SEARCH_TOOL_ID = "web_search";
