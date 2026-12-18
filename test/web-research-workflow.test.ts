import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { runProjectWorkflow } from "../packages/agent-workflows/src/execution.ts";
import type { WorkflowBackend, WorkflowBackendRun, WorkflowAgentOptions } from "../packages/agent-workflows/src/project-workflows.ts";

const directories: Array<string> = [];
const SOURCE_START = "--- SOURCES ---";
const SOURCE_END = "--- END SOURCES ---";

const WebResearchResultSchema = Type.Object({
	question: Type.String(),
	investigatorReports: Type.Array(Type.String()),
	sources: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), relevance: Type.String() })),
	unavailableSources: Type.Array(Type.Object({ title: Type.String(), url: Type.Optional(Type.String()), reason: Type.String() })),
	report: Type.String(),
});

type WorkflowArgs = { question?: string; investigators?: number };

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "web-research-workflow-"));
	directories.push(directory);

	return directory;
}

async function approvedExample() {
	const projectDirectory = await temporaryDirectory();
	const approvalDirectory = join(projectDirectory, "pi-agent");
	const workflowDirectory = join(projectDirectory, ".agents", "workflows");
	await mkdir(workflowDirectory, { recursive: true });
	await mkdir(approvalDirectory, { recursive: true });
	const source = await readFile(new URL("../examples/workflows/web-research.ts", import.meta.url), "utf8");
	await writeFile(join(workflowDirectory, "web-research.ts"), source, "utf8");
	await writeFile(join(approvalDirectory, "project-workflow-trust.json"), JSON.stringify({
		version: 1,
		projects: { [projectDirectory]: "trusted" },
	}), "utf8");

	return { projectDirectory, approvalDirectory };
}

function sourceBlock(title: string, url: string, relevance = "Supports the finding."): string {
	return `- Title: ${title}\n  URL: ${url}\n  Relevance: ${relevance}`;
}

function abortableFetch() {
	let signal: AbortSignal | undefined;
	let markStarted: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {markStarted = resolve;});

	const fetcher = vi.fn<typeof fetch>((_input, init) => {
		const requestSignal = init?.signal;

		if (requestSignal === undefined || requestSignal === null) {throw new Error("Expected request to include an abort signal.");}

		signal = requestSignal;
		markStarted?.();

		return new Promise<Response>((_resolve, reject) => {
			requestSignal.addEventListener("abort", () => reject(requestSignal.reason), { once: true });
		});
	});

	return { fetcher, started, requestSignal: () => signal };
}

function fakeBackend(options: { sourceReports?: ReadonlyArray<string | null>; synthesis?: string | null } = {}) {
	const calls: Array<{ prompt: string; options: WorkflowAgentOptions }> = [];
	let activeReports = 0;
	let maximumConcurrentReports = 0;

	const backend: WorkflowBackend = {
		async start(prompt, agentOptions): Promise<WorkflowBackendRun> {
			calls.push({ prompt, options: agentOptions });
			const label = agentOptions.label;

			return {
				async waitForReport() {
					activeReports++;
					maximumConcurrentReports = Math.max(maximumConcurrentReports, activeReports);

					try {
						await new Promise<void>((resolve) => { setImmediate(resolve); });

						if (label?.startsWith("investigator ")) {
							const index = Number(label.slice("investigator ".length)) - 1;

							return options.sourceReports?.[index] ?? null;
						}

						return options.synthesis ?? null;
					} finally {activeReports--;}
				},
				async cancel() {},
			};
		},
	};

	return { backend, calls, maximumConcurrentReports: () => maximumConcurrentReports };
}

async function runExample(
	args: WorkflowArgs,
	backend: WorkflowBackend,
	projectDirectory: string,
	approvalDirectory: string,
	signal?: AbortSignal,
) {
	return runProjectWorkflow({ projectDirectory, approvalDirectory, backend, workflowName: "web-research", args, signal });
}

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("copyable blocking web-research workflow", () => {
	it("preserves successful reports, limits citations to reachable reported URLs, and appends unavailable sources", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		const sources = [
			{ title: "Verified source", url: "https://research.example/one", relevance: "Supports the main finding." },
			{ title: "Parenthesized URL", url: "https://research.example/source_(one)", relevance: "Adds supporting detail." },
			{ title: "Punctuated URL", url: "https://research.example/version.", relevance: "The URL ends in punctuation." },
			{ title: "Unavailable source", url: "https://research.example/missing", relevance: "Relevant but unavailable." },
			{ title: "Unsupported scheme", url: "file:///private/notes", relevance: "Not fetchable." },
		];

		const reports = [
			`Investigator one found evidence.\n${SOURCE_START}\n${sources.slice(0, 3).map(({ title, url, relevance }) => sourceBlock(title, url, relevance)).join("\n")}\n${SOURCE_END}`,
			null,
			`Investigator three adds a finding.\n${SOURCE_START}\n${sourceBlock(sources[3].title, sources[3].url, sources[3].relevance)}\n${sourceBlock(sources[4].title, sources[4].url, sources[4].relevance)}\n${SOURCE_END}`,
		];

		const fake = fakeBackend({
			sourceReports: reports,
			synthesis: "Finding [verified](https://research.example/one), [parenthesized](https://research.example/source_(one)), and unsupported [invented](https://hallucinated.example/bad). Also ftp://untrusted.example/data. Quoted: 'https://hallucinated.example/quoted'.\nhttps://research.example/version.",
		});

		const responseBodies: Array<Response> = [];

		const fetcher = vi.fn<typeof fetch>(async (input, init) => {
			expect(init?.method).toBe("GET");
			expect(init?.redirect).toBeUndefined();
			const url = String(input);
			const response = new Response("response body", { status: url.endsWith("/missing") ? 404 : 200 });
			responseBodies.push(response);

			return response;
		});

		vi.stubGlobal("fetch", fetcher);

		const result = await runExample({ question: "What is the evidence?", investigators: 3 }, fake.backend, projectDirectory, approvalDirectory);
		const workflowResult = Value.Parse(WebResearchResultSchema, result.result);

		expect(fake.calls).toHaveLength(4);
		expect(fake.maximumConcurrentReports()).toBeGreaterThan(1);
		expect(fake.calls.slice(0, 3).map(({ options }) => options)).toEqual([
			{ presetId: "researcher", label: "investigator 1" },
			{ presetId: "researcher", label: "investigator 2" },
			{ presetId: "researcher", label: "investigator 3" },
		]);
		expect(fake.calls[0]?.prompt).toContain(SOURCE_START);
		expect(fake.calls[0]?.prompt).toContain("not proof of how a URL was discovered");
		expect(fake.calls[3]?.options).toEqual({ presetId: "review", label: "research synthesis" });
		expect(fetcher).toHaveBeenCalledTimes(4);
		expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(sources.slice(0, 4).map(({ url }) => url));
		expect(responseBodies.every((response) => response.bodyUsed)).toBe(true);
		expect(fake.calls[3]?.prompt).toContain("https://research.example/one");
		expect(fake.calls[3]?.prompt).toContain("https://research.example/source_(one)");
		const allowedCitationSection = fake.calls[3]?.prompt.split("Allowed citation URLs (the only URLs you may cite):\n")[1]?.split("\n\nCite claims")[0] ?? "";
		expect(allowedCitationSection).toContain("https://research.example/version.");
		expect(allowedCitationSection).not.toContain("https://research.example/missing");
		expect(allowedCitationSection).not.toContain("file:///private/notes");
		expect(fake.calls[3]?.prompt).not.toContain("hallucinated.example");
		expect(workflowResult).toMatchObject({
			question: "What is the evidence?",
			investigatorReports: expect.arrayContaining([expect.stringContaining("Investigator one"), expect.stringContaining("Investigator three")]),
			sources: [
				{ title: "Verified source", url: "https://research.example/one", relevance: "Supports the main finding." },
				{ title: "Parenthesized URL", url: "https://research.example/source_(one)" },
				{ title: "Punctuated URL", url: "https://research.example/version.", relevance: "The URL ends in punctuation." },
			],
			unavailableSources: [
				{ title: "Unavailable source", url: "https://research.example/missing", reason: "HTTP 404" },
				{ title: "Unsupported scheme", reason: "invalid or unsupported URL" },
			],
		});
		expect(workflowResult.report).toContain("[verified](https://research.example/one)");
		expect(workflowResult.report).toContain("[parenthesized](https://research.example/source_(one))");
		expect(workflowResult.report).toContain("https://research.example/version.");
		expect(workflowResult.report).toContain("[invented]([unsupported source omitted])");
		expect(workflowResult.report).toContain("'[unsupported source omitted]'.");
		expect(workflowResult.report).not.toContain("ftp://untrusted.example/data");
		expect(workflowResult.report).toContain("Unavailable sources");
		expect(workflowResult.report).toContain("Unavailable source\n  URL: https://research.example/missing\n  Reason: HTTP 404");
		expect(workflowResult.report).toContain("Unsupported scheme\n  Reason: invalid or unsupported URL");

		const invalid = fakeBackend();
		await expect(runExample({ question: "Too many", investigators: 4 }, invalid.backend, projectDirectory, approvalDirectory)).rejects.toThrow(/investigators must be an integer/);
		expect(invalid.calls).toEqual([]);

		const missingQuestion = fakeBackend();
		await expect(runExample({ investigators: 2 }, missingQuestion.backend, projectDirectory, approvalDirectory)).rejects.toThrow(/Provide JSON arguments/);
		expect(missingQuestion.calls).toEqual([]);
	});

	it("rejects incomplete source entries before fetching them", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		const report = [
			"Research report.",
			SOURCE_START,
			"- Title: Omitted relevance\n  URL: https://research.example/omitted",
			"- Title: Empty relevance\n  URL: https://research.example/empty\n  Relevance:   ",
			"- URL: https://research.example/no-title\n  Relevance: Has a URL but no title.",
			"- Title: Missing URL\n  Relevance: Has no URL.",
			sourceBlock("Complete source", "https://research.example/complete", "Complete relevance note."),
			SOURCE_END,
		].join("\n");

		const fake = fakeBackend({ sourceReports: [report], synthesis: "Supported by https://research.example/complete" });

		const fetcher = vi.fn<typeof fetch>(async () => new Response("response body", { status: 200 }));

		vi.stubGlobal("fetch", fetcher);

		const result = await runExample({ question: "Complete source fields", investigators: 1 }, fake.backend, projectDirectory, approvalDirectory);
		const workflowResult = Value.Parse(WebResearchResultSchema, result.result);

		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["https://research.example/complete"]);
		expect(workflowResult.sources).toEqual([{ title: "Complete source", url: "https://research.example/complete", relevance: "Complete relevance note." }]);
		expect(workflowResult.unavailableSources).toEqual([
			{ title: "Omitted relevance", url: "https://research.example/omitted", reason: "missing relevance note" },
			{ title: "Empty relevance", url: "https://research.example/empty", reason: "missing relevance note" },
			{ title: "Untitled source", url: "https://research.example/no-title", reason: "missing title" },
			{ title: "Missing URL", reason: "missing URL" },
		]);
	});

	it("skips synthesis when no source is reachable and includes a clear unavailable section", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		const fake = fakeBackend({
			sourceReports: [`Research with no usable sources.\n${SOURCE_START}\n${[
				sourceBlock("Unavailable", "https://research.example/down"),
				sourceBlock("Timed out", "https://research.example/slow"),
				sourceBlock("Network error", "https://research.example/network"),
			].join("\n")}\n${SOURCE_END}`],
		});

		const fetcher = vi.fn<typeof fetch>(async (input) => {
			const url = String(input);

			if (url.endsWith("/down")) {return new Response("response body", { status: 503 });}

			if (url.endsWith("/slow")) {throw new DOMException("request deadline", "TimeoutError");}

			throw new TypeError("connection refused");
		});

		vi.stubGlobal("fetch", fetcher);

		const result = await runExample({ question: "No evidence", investigators: 1 }, fake.backend, projectDirectory, approvalDirectory);
		const workflowResult = Value.Parse(WebResearchResultSchema, result.result);

		expect(fake.calls).toHaveLength(1);
		expect(fake.calls[0]?.options.label).toBe("investigator 1");
		expect(workflowResult.investigatorReports).toHaveLength(1);
		expect(workflowResult.sources).toEqual([]);
		expect(workflowResult.unavailableSources).toEqual([
			expect.objectContaining({ title: "Unavailable", reason: "HTTP 503" }),
			expect.objectContaining({ title: "Timed out", reason: "request timed out" }),
			expect.objectContaining({ title: "Network error", reason: "network error" }),
		]);
		expect(workflowResult.report).toContain("No reported sources were reachable; synthesis was skipped.");
		expect(workflowResult.report).toContain("Unavailable sources");
		expect(workflowResult.report).toContain("HTTP 503");
		expect(workflowResult.report).toContain("request timed out");
		expect(workflowResult.report).toContain("network error");
	});

	it("checks only the first 15 unique URLs and keeps request concurrency at five", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		const sourceEntries = Array.from({ length: 16 }, (_unused, index) => sourceBlock(
			`Source ${index + 1}`,
			`https://research.example/${index + 1}`,
		));

		sourceEntries.push(sourceBlock("Source 1", "https://research.example/1"));
		const fake = fakeBackend({ sourceReports: [`Research report.\n${SOURCE_START}\n${sourceEntries.join("\n")}\n${SOURCE_END}`], synthesis: "Evidence." });
		let active = 0;
		let maximum = 0;

		const fetcher = vi.fn<typeof fetch>(async () => {
			active++;
			maximum = Math.max(maximum, active);
			await new Promise<void>((resolve) => { setImmediate(resolve); });
			active--;

			return new Response("response body", { status: 200 });
		});

		vi.stubGlobal("fetch", fetcher);

		const result = await runExample({ question: "Bounded checks", investigators: 1 }, fake.backend, projectDirectory, approvalDirectory);
		const workflowResult = Value.Parse(WebResearchResultSchema, result.result);

		expect(fetcher).toHaveBeenCalledTimes(15);
		expect(maximum).toBeLessThanOrEqual(5);
		expect(maximum).toBeGreaterThan(1);
		expect(workflowResult.sources).toHaveLength(15);
		expect(workflowResult.unavailableSources).toEqual([expect.objectContaining({ reason: "source limit exceeded" })]);
	});

	it("aborts a source fetch at its five-second timeout", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();
		const fake = fakeBackend({ sourceReports: [`Research report.\n${SOURCE_START}\n${sourceBlock("Slow source", "https://research.example/slow")}\n${SOURCE_END}`] });
		const timeoutController = new AbortController();

		const timeoutFactory = vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
			expect(milliseconds).toBe(5000);

			return timeoutController.signal;
		});

		const mockedFetch = abortableFetch();
		vi.stubGlobal("fetch", mockedFetch.fetcher);

		const running = runExample({ question: "Timeout source check", investigators: 1 }, fake.backend, projectDirectory, approvalDirectory);
		await mockedFetch.started;
		timeoutController.abort(new DOMException("Source check timed out", "TimeoutError"));
		const result = await running;
		const workflowResult = Value.Parse(WebResearchResultSchema, result.result);

		expect(timeoutFactory).toHaveBeenCalledWith(5000);
		expect(mockedFetch.requestSignal()?.aborted).toBe(true);
		expect(workflowResult.unavailableSources).toEqual([expect.objectContaining({ title: "Slow source", reason: "request timed out" })]);
	});

	it("propagates workflow cancellation to an in-flight fetch instead of returning source outage data", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();
		const fake = fakeBackend({ sourceReports: [`Research report.\n${SOURCE_START}\n${sourceBlock("In-flight source", "https://research.example/pending")}\n${SOURCE_END}`] });
		const controller = new AbortController();
		const mockedFetch = abortableFetch();
		vi.stubGlobal("fetch", mockedFetch.fetcher);

		const running = runExample({ question: "Cancel source check", investigators: 1 }, fake.backend, projectDirectory, approvalDirectory, controller.signal);
		await mockedFetch.started;
		const reason = new DOMException("Workflow cancelled", "AbortError");
		controller.abort(reason);

		await expect(running).rejects.toThrow("Workflow cancelled");
		expect(mockedFetch.requestSignal()?.aborted).toBe(true);
		expect(mockedFetch.requestSignal()?.reason).toBe(reason);
	});

	it("returns a no-source section when investigators have no delimited sources", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();
		const fake = fakeBackend({ sourceReports: ["Research report without a source section."] });

		const result = await runExample({ question: "No source section", investigators: 1 }, fake.backend, projectDirectory, approvalDirectory);
		const workflowResult = Value.Parse(WebResearchResultSchema, result.result);

		expect(fake.calls).toHaveLength(1);
		expect(workflowResult.sources).toEqual([]);
		expect(workflowResult.unavailableSources).toEqual([]);
		expect(workflowResult.report).toContain("No reported sources were reachable; synthesis was skipped.");
		expect(workflowResult.report).toContain("Unavailable sources\n- None.");
	});
});
