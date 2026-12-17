import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it, vi } from "vitest";
import { createDurableToolsExtension, createWebSearchTool } from "../packages/pi-durable-tools/src/index.ts";

type FakePayload = {
	answer?: string;
	message?: string;
	results?: Array<{ title: string; url: string; content: string }>;
};

const fakeResponse = (status: number, body: FakePayload): Response => new Response(JSON.stringify(body), { status });

function repeatedUnicode(codeUnits: number): string {
	return "🚀".repeat(codeUnits / 2);
}

const SearchOutputSchema = Type.Object({
	query: Type.String(),
	results: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), content: Type.String() })),
});

async function callSearch(tool: ReturnType<typeof createWebSearchTool>, query: string, context: Context = BACKGROUND_CONTEXT) {
	// SAFETY: web_search does not inspect its execution API; it only needs the supplied invocation context.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: this unused API value cannot be observed by the tested tool implementation.
	const api = Object.create(null) as ToolExecutionApi;

	return tool.execute({ query }, api, context);
}

function resultText(result: Awaited<ReturnType<typeof callSearch>>): string {
	const content = result.output?.find((item) => "text" in item);

	if (content === undefined || !("text" in content)) {return "";}

	return String(content.text);
}

describe("Durable Tavily web_search package", () => {
	it("passes general-topic request bounds and returns at most five bounded source results", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(fakeResponse(200, {
			answer: "This generated answer must be ignored.",
			results: Array.from({ length: 7 }, (_unused, index) => ({
				title: `T${index}`.repeat(150), url: `https://example.test/${index}`.repeat(300), content: `C${index}`.repeat(1000),
			})),
		}));

		const tool = createWebSearchTool({ tavilyApiKey: "secret-fixture", fetch });
		const result = await callSearch(tool, "  climate adaptation  ");
		const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));

		expect(body).toEqual({ api_key: "secret-fixture", query: "climate adaptation", topic: "general", max_results: 5, include_answer: false });
		expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
		expect(Value.Check(SearchOutputSchema, result.structuredOutput)).toBe(true);
		const structured = Value.Parse(SearchOutputSchema, result.structuredOutput);
		expect(structured.query).toBe("climate adaptation");
		expect(structured.results).toHaveLength(5);
		expect(structured.results[0]?.title).toHaveLength(200);
		expect(structured.results[0]?.url.length).toBeLessThanOrEqual(2048);
		expect(structured.results[0]?.content).toHaveLength(1200);
		expect(result.details).toEqual(structured);
		expect(JSON.stringify(result.output)).not.toContain("This generated answer");
		expect(JSON.stringify(result)).not.toContain("secret-fixture");
	});

	it("keeps maximum escaped JSON output bounded and parseable without losing structured results", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(fakeResponse(200, {
			results: Array.from({ length: 5 }, () => ({
				title: "\u0000".repeat(200), url: "\u0000".repeat(2048), content: "\u0000".repeat(1200),
			})),
		}));

		const tool = createWebSearchTool({ tavilyApiKey: "fixture-key", fetch });
		const result = await callSearch(tool, "\u0000".repeat(500));
		const serialized = resultText(result);
		const parsed = JSON.parse(serialized);

		expect(serialized.length).toBeGreaterThan(12_000);
		expect(new TextEncoder().encode(serialized).byteLength).toBeLessThanOrEqual(tool.outputLimits?.maxBytes ?? 0);
		expect(parsed.query).toHaveLength(500);
		expect(parsed.results).toHaveLength(5);
		expect(parsed.results[0].title).toHaveLength(200);
		expect(parsed.results[0].url).toHaveLength(2048);
		expect(parsed.results[0].content).toHaveLength(1200);
		expect(result.structuredOutput).toEqual(parsed);
		expect(result.details).toEqual(parsed);
	});

	it("measures multibyte result text against the UTF-8 byte limit", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(fakeResponse(200, {
			results: Array.from({ length: 5 }, () => ({
				title: repeatedUnicode(200), url: repeatedUnicode(2048), content: repeatedUnicode(1200),
			})),
		}));

		const tool = createWebSearchTool({ tavilyApiKey: "fixture-key", fetch });
		const result = await callSearch(tool, repeatedUnicode(500));
		const serialized = resultText(result);

		expect(JSON.parse(serialized).results).toHaveLength(5);
		expect(new TextEncoder().encode(serialized).byteLength).toBeLessThanOrEqual(tool.outputLimits?.maxBytes ?? 0);
	});

	it("reports missing credentials and provider failures without leaking the key", async () => {
		const missing = await callSearch(createWebSearchTool({ fetch: vi.fn() }), "test");
		expect(missing.isError).toBe(true);
		expect(JSON.stringify(missing.output)).toContain("TAVILY_API_KEY");

		const provider = await callSearch(createWebSearchTool({
			tavilyApiKey: "never-leak-this", fetch: vi.fn().mockResolvedValue(fakeResponse(401, { message: "never-leak-this" })),
		}), "test");

		expect(provider.isError).toBe(true);
		expect(JSON.stringify(provider.output)).toContain("HTTP 401");
		expect(JSON.stringify(provider.output)).not.toContain("never-leak-this");
	});

	it("combines the host abort signal with its bounded provider request", async () => {
		const controller = new AbortController();

		const fetch = vi.fn((_url: string | URL | Request, options?: RequestInit) => new Promise<Response>((_resolve, reject) => {
			options?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
		}));

		const tool = createWebSearchTool({ tavilyApiKey: "fixture-key", fetch });
		const running = callSearch(tool, "interruptible query", withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
		controller.abort();

		await expect(running).rejects.toMatchObject({ name: "AbortError" });
		expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
	});

	it("returns safe transport diagnostics and wires the stable extension/tool ID", async () => {
		const failed = await callSearch(createWebSearchTool({ tavilyApiKey: "key", fetch: vi.fn().mockRejectedValue(new Error("key transport failure")) }), "test");
		expect(JSON.stringify(failed.output)).toContain("network connectivity");
		expect(JSON.stringify(failed.output)).not.toContain("key transport failure");
		const extension = createDurableToolsExtension({ tavilyApiKey: "key" });
		expect(extension.name).toBe("durable-public-tools");
		expect(extension.tools?.map(({ name }) => name)).toEqual(["web_search"]);
	});
});
