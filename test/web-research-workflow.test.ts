import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createWorkflowManager } from "@ghita-m/agent-workflows";
import type { WorkflowBackend, WorkflowBackendRun, WorkflowAgentOptions } from "../packages/agent-workflows/src/workflows.ts";

const directories: Array<string> = [];
const SOURCE_START = "--- SOURCES ---";
const SOURCE_END = "--- END SOURCES ---";

const WebResearchResultSchema = Type.Object({
	question: Type.String(),
	metadata: Type.Object({ fileName: Type.String(), savedTo: Type.String(), markdownFileName: Type.String(), markdownSavedTo: Type.String(), savedAt: Type.String() }),
	run: Type.Object({
		callerArgs: Type.Object({
			question: Type.String(),
			investigators: Type.Optional(Type.Number()),
			followUpRounds: Type.Optional(Type.Number()),
			outputDirectory: Type.Optional(Type.String()),
		}),
		effective: Type.Object({ investigatorLimit: Type.Number(), followUpRoundLimit: Type.Number(), outputDirectory: Type.String() }),
		usage: Type.Object({ investigatorsUsed: Type.Number(), followUpPlanningRoundsUsed: Type.Number(), followUpResearchRoundsUsed: Type.Number() }),
	}),
	evidenceGaps: Type.Array(Type.String()),
	stopReason: Type.Optional(Type.String()),
	deferredTasks: Type.Optional(Type.Array(Type.String())),
	agentCalls: Type.Array(Type.Object({
		sequence: Type.Number(),
		stage: Type.String(),
		round: Type.Optional(Type.Number()),
		label: Type.String(),
		presetId: Type.String(),
		prompt: Type.String(),
		response: Type.Union([Type.String(), Type.Null()]),
	})),
	sources: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), relevance: Type.String() })),
	unavailableSources: Type.Array(Type.Object({ title: Type.String(), url: Type.Optional(Type.String()), reason: Type.String() })),
	excludedSources: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), relevance: Type.String(), reason: Type.String() })),
	report: Type.String(),
});

const WebResearchResponseSchema = Type.Object({
	question: Type.String(),
	metadata: Type.Object({ fileName: Type.String(), savedTo: Type.String(), markdownFileName: Type.String(), markdownSavedTo: Type.String(), savedAt: Type.String() }),
	sources: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), relevance: Type.String() })),
	report: Type.String(),
});

type WorkflowArgs = { question?: string; investigators?: number; followUpRounds?: number | null; outputDirectory?: string };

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

function fakeBackend(options: { clarityReport?: string | null; sourceReports?: ReadonlyArray<string | null>; planReports?: ReadonlyArray<string | null>; synthesis?: string | null } = {}) {
	const calls: Array<{ prompt: string; options: WorkflowAgentOptions }> = [];
	let activeReports = 0;
	let maximumConcurrentReports = 0;
	let planningCalls = 0;

	const backend: WorkflowBackend = {
		async start(prompt, agentOptions): Promise<WorkflowBackendRun> {
			calls.push({ prompt, options: agentOptions });
			const label = agentOptions.label;
			const planIndex = label?.includes("planning") ? planningCalls++ : -1;

			return {
				async waitForReport() {
					activeReports++;
					maximumConcurrentReports = Math.max(maximumConcurrentReports, activeReports);

					try {
						await new Promise<void>((resolve) => { setImmediate(resolve); });

						if (label === "research question clarity") {
							return options.clarityReport === undefined
								? JSON.stringify({ clear: true, missingClarification: "" })
								: options.clarityReport;
						}

						if (planIndex >= 0) {
							return options.planReports?.[planIndex] ?? (planIndex === 0
								? JSON.stringify({ coverageSufficient: false, tasks: ["Investigate primary evidence", "Investigate limitations and counterevidence", "Investigate historical context"], evidenceGaps: [] })
								: JSON.stringify({ coverageSufficient: true, tasks: [], evidenceGaps: [] }));
						}

						const investigator = label?.match(/investigator (\d+)$/)?.[1];

						if (investigator !== undefined) {return options.sourceReports?.[Number(investigator) - 1] ?? null;}

						return options.synthesis ?? null;
					} finally {activeReports--;}
				},
				async cancel() {},
			};
		},
	};

	return { backend, calls, maximumConcurrentReports: () => maximumConcurrentReports };
}

async function readSavedResult(savedTo: string) {
	return Value.Parse(WebResearchResultSchema, JSON.parse(await readFile(savedTo, "utf8")));
}

async function runExample(
	args: WorkflowArgs,
	backend: WorkflowBackend,
	projectDirectory: string,
	approvalDirectory: string,
	signal?: AbortSignal,
) {
	const manager = createWorkflowManager({ projectDirectory, approvalDirectory, backend, confirm: async () => false });

	return manager.run("web-research", { ...args, outputDirectory: args.outputDirectory ?? projectDirectory }, signal);
}

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("copyable blocking web-research workflow", () => {
	it("keeps Tavily as the researcher default without selecting a bundled skill or duplicating the workflow's source format", async () => {
		const preset = await readFile(new URL("../presets/researcher.md", import.meta.url), "utf8");

		expect(preset).toContain("tools: [web_search]");
		expect(preset).not.toContain("skills:");
		expect(preset).toContain("configured search tools and skills");
		expect(preset).not.toContain(SOURCE_START);
		expect(preset).not.toContain(SOURCE_END);
	});

	it("does not preflight Tavily credentials and defers search method to the researcher preset", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		const fake = fakeBackend({
			planReports: [JSON.stringify({ coverageSufficient: false, tasks: ["Investigate the topic"], evidenceGaps: [] })],
		});

		vi.stubEnv("TAVILY_API_KEY", "");

		const result = await runExample({ question: "Research a topic", investigators: 1, followUpRounds: 0 }, fake.backend, projectDirectory, approvalDirectory);
		const investigatorCall = fake.calls.find(({ options }) => options.label === "investigator 1");

		expect(fake.calls.map(({ options }) => options.label)).toEqual([
			"research question clarity", "research planning", "investigator 1",
		]);
		expect(investigatorCall?.options.presetId).toBe("researcher");
		const investigatorPrompt = investigatorCall?.prompt.replaceAll(/\s+/g, " ") ?? "";
		expect(investigatorPrompt).toContain("search method configured in the researcher preset");
		expect(investigatorPrompt).toContain("begin with focused queries");
		expect(investigatorPrompt).toContain("refine them only when results leave a material gap");
		expect(investigatorPrompt).toContain("titles, snippets, and URLs returned by the search method");
		expect(investigatorPrompt).toContain("preserve exact URLs");
		expect(investigatorPrompt).toContain("ground claims in actual results");
		expect(investigatorPrompt).toContain("Any query-count advice is guidance, not a quota");
		expect(investigatorPrompt).toContain("report that limitation clearly");
		expect(investigatorPrompt).toContain("Do not invent URLs, sources, or claims");
		expect(investigatorPrompt).not.toContain("web_search");
		expect(result.result).toBeDefined();
	});

	it("stops before planning when the question needs clarification", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		const clarificationQuestion = "How old is your child, and what is your budget for the 3D printer?";

		const fake = fakeBackend({
			clarityReport: JSON.stringify({ clear: false, missingClarification: clarificationQuestion }),
		});

		const question = "noa ctually I want a research on what a 3D printer i could buy for my kid";

		const result = await runExample({ question }, fake.backend, projectDirectory, approvalDirectory);
		const userResult = Value.Parse(WebResearchResponseSchema, result.result);
		const workflowResult = await readSavedResult(userResult.metadata.savedTo);

		expect(fake.calls).toHaveLength(1);
		expect(fake.calls[0]?.options).toEqual({ presetId: "review", label: "research question clarity" });
		expect(fake.calls[0]?.prompt).toContain("deep-research workflow");
		expect(fake.calls[0]?.prompt).toContain("Do not silently assume a missing constraint that could change the answer.");
		expect(fake.calls.some(({ options }) => options.label?.includes("planning") || options.label?.includes("investigator") || options.label === "research synthesis")).toBe(false);
		expect(userResult).toEqual({
			question,
			metadata: expect.objectContaining({
				fileName: "noa-ctually-i-want-a-research_research.json",
				savedTo: join(projectDirectory, "noa-ctually-i-want-a-research_research.json"),
				savedAt: expect.any(String),
			}),
			sources: [],
			report: expect.stringContaining("Research cannot proceed because the question is not sufficiently clear"),
		});
		expect(Object.keys(userResult).sort()).toEqual(["metadata", "question", "report", "sources"]);
		expect(workflowResult).toMatchObject(userResult);
		expect(workflowResult.agentCalls).toEqual([expect.objectContaining({ stage: "question-clarity" })]);
		expect(workflowResult.unavailableSources).toEqual([]);
		expect(workflowResult.evidenceGaps).toEqual([]);
		expect(workflowResult.report).toContain(`Please clarify: ${clarificationQuestion}`);
		const markdown = await readFile(workflowResult.metadata.markdownSavedTo, "utf8");
		expect(markdown).toContain("## Evidence gaps");
		expect(markdown).toContain("## Agent-call trace (1)");
		expect(markdown).toContain("## Run settings");
		expect(markdown).toContain("\"investigatorLimit\": 5");
		expect(markdown).toContain("\"followUpRoundLimit\": 2");
		expect(markdown).toContain("\"clear\": false,\n  \"missingClarification\":");
		expect(markdown).toContain("You are the intake assessor");
		expect(markdown).toContain("\nQUESTION\n");
	});

	it("adds matching suffixes instead of overwriting existing result files", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();
		const question = "No overwrite";
		const first = await runExample({ question }, fakeBackend({ clarityReport: JSON.stringify({ clear: false, missingClarification: "First clarification" }) }).backend, projectDirectory, approvalDirectory);
		const firstResponse = Value.Parse(WebResearchResponseSchema, first.result);
		const firstSaved = await readSavedResult(firstResponse.metadata.savedTo);
		const second = await runExample({ question }, fakeBackend({ clarityReport: JSON.stringify({ clear: false, missingClarification: "Second clarification" }) }).backend, projectDirectory, approvalDirectory);
		const secondResponse = Value.Parse(WebResearchResponseSchema, second.result);

		expect(firstResponse.metadata.fileName).toBe("no-overwrite_research.json");
		expect(secondResponse.metadata.fileName).toBe("no-overwrite_research-1.json");
		expect(secondResponse.metadata.markdownFileName).toBe("no-overwrite_research-1.md");
		expect(await readSavedResult(firstSaved.metadata.savedTo)).toEqual(firstSaved);
		expect((await readFile(firstResponse.metadata.markdownSavedTo, "utf8"))).toContain("First clarification");
		expect((await readFile(secondResponse.metadata.markdownSavedTo, "utf8"))).toContain("Second clarification");
	});

	it("continues to planning and investigator work when the question is clear", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		const fake = fakeBackend({
			clarityReport: JSON.stringify({ clear: true, missingClarification: "" }),
			planReports: [JSON.stringify({ coverageSufficient: false, tasks: ["Assess effects on human communities"], evidenceGaps: [] })],
		});

		await runExample({ question: "How is climate change affecting people and natural systems?", investigators: 1, followUpRounds: 0 }, fake.backend, projectDirectory, approvalDirectory);

		expect(fake.calls.map(({ options }) => options.label)).toEqual([
			"research question clarity",
			"research planning",
			"investigator 1",
		]);
		expect(fake.calls[1]?.prompt).toContain("How is climate change affecting people and natural systems?");
		expect(fake.calls[2]?.prompt).toContain("Your assigned standalone research task: Assess effects on human communities");
	});

	it("allows five investigators and reports the effective execution settings", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		const fake = fakeBackend({
			planReports: [JSON.stringify({
				coverageSufficient: false,
				tasks: ["Task 1", "Task 2", "Task 3", "Task 4", "Task 5"],
				evidenceGaps: [],
			})],
		});

		const result = await runExample({ question: "Five investigator tasks", investigators: 5, followUpRounds: 0 }, fake.backend, projectDirectory, approvalDirectory);
		const userResult = Value.Parse(WebResearchResponseSchema, result.result);
		const workflowResult = await readSavedResult(userResult.metadata.savedTo);
		const investigatorCalls = fake.calls.filter(({ options }) => options.label?.match(/^investigator \d+$/));

		expect(investigatorCalls).toHaveLength(5);
		expect(workflowResult.agentCalls.filter(({ stage }) => stage === "research")).toHaveLength(5);
		expect(workflowResult.agentCalls.filter(({ stage, round }) => stage === "planning" && round !== 0)).toHaveLength(0);
		expect(workflowResult.stopReason).toBeUndefined();
		expect(workflowResult.deferredTasks).toBeUndefined();
		expect(workflowResult.run.callerArgs).toEqual({ question: "Five investigator tasks", investigators: 5, followUpRounds: 0, outputDirectory: projectDirectory });
		expect(workflowResult.run.effective).toEqual({ investigatorLimit: 5, followUpRoundLimit: 0, outputDirectory: projectDirectory });
		expect(workflowResult.run.usage).toEqual({ investigatorsUsed: 5, followUpPlanningRoundsUsed: 0, followUpResearchRoundsUsed: 0 });
	});

	it("records only planner-requested tasks blocked by the investigator limit", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		const fake = fakeBackend({
			planReports: [JSON.stringify({ coverageSufficient: false, tasks: ["Task one", "Task two", "Task three"], evidenceGaps: [] })],
			sourceReports: ["Research report without sources."],
		});

		const result = await runExample({ question: "Limit deferred tasks", investigators: 1, followUpRounds: 0 }, fake.backend, projectDirectory, approvalDirectory);
		const userResult = Value.Parse(WebResearchResponseSchema, result.result);
		const workflowResult = await readSavedResult(userResult.metadata.savedTo);
		const markdown = await readFile(userResult.metadata.markdownSavedTo, "utf8");

		expect(workflowResult.stopReason).toContain("investigator limit (1 per batch)");
		expect(workflowResult.deferredTasks).toEqual(["Task two", "Task three"]);
		expect(markdown).toContain("## Research stopped at configured limit");
		expect(markdown).toContain("- Task two\n- Task three");
	});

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
		const userResult = Value.Parse(WebResearchResponseSchema, result.result);
		const workflowResult = await readSavedResult(userResult.metadata.savedTo);

		expect(fake.calls).toHaveLength(7);
		expect(fake.maximumConcurrentReports()).toBeGreaterThan(1);
		expect(fake.calls.slice(2, 5).map(({ options }) => options)).toEqual([
			{ presetId: "researcher", label: "investigator 1" },
			{ presetId: "researcher", label: "investigator 2" },
			{ presetId: "researcher", label: "investigator 3" },
		]);
		expect(fake.calls[1]?.options).toEqual({ presetId: "review", label: "research planning" });
		expect(fake.calls[1]?.prompt).toContain("What is the evidence?");
		expect(fake.calls[2]?.prompt).toContain("Original question: What is the evidence?");
		expect(fake.calls[2]?.prompt).toContain("Your assigned standalone research task: Investigate primary evidence");
		expect(fake.calls[3]?.prompt).toContain("Your assigned standalone research task: Investigate limitations and counterevidence");
		expect(fake.calls[2]?.prompt).not.toBe(fake.calls[3]?.prompt);
		expect(fake.calls[2]?.prompt).toContain(SOURCE_START);
		expect(fake.calls[2]?.prompt).toContain(SOURCE_END);
		expect(fake.calls[2]?.prompt).toContain("including the space before the final dashes");
		expect(fake.calls[2]?.prompt).toContain("Every URL cited anywhere in your findings must also appear");
		expect(fake.calls[2]?.prompt).toContain("source section empty if you cite URLs.");
		expect(fake.calls[6]?.options).toEqual({ presetId: "review", label: "research synthesis" });
		expect(fetcher).toHaveBeenCalledTimes(4);
		expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(sources.slice(0, 4).map(({ url }) => url));
		expect(responseBodies.every((response) => response.bodyUsed)).toBe(true);
		expect(fake.calls[6]?.prompt).toContain("https://research.example/one");
		expect(fake.calls[6]?.prompt).toContain("https://research.example/source_(one)");
		expect(fake.calls[6]?.prompt).toContain("Assigned task: Investigate limitations and counterevidence\nOutcome: FAILED; no report returned");
		expect(fake.calls[6]?.prompt).toContain("Investigator one found evidence.");
		expect(fake.calls[6]?.prompt).toContain("No findings were returned for failed research task: Investigate limitations and counterevidence");
		const allowedCitationSection = fake.calls[6]?.prompt.split("Allowed citation URLs (the only URLs you may cite):\n")[1]?.split("\n\nCite claims")[0] ?? "";
		expect(allowedCitationSection).toContain("https://research.example/version.");
		expect(allowedCitationSection).not.toContain("https://research.example/missing");
		expect(allowedCitationSection).not.toContain("file:///private/notes");
		expect(fake.calls[6]?.prompt).not.toContain("hallucinated.example");
		expect(workflowResult).toMatchObject({
			question: "What is the evidence?",
			sources: [
				{ title: "Verified source", url: "https://research.example/one", relevance: "Supports the main finding." },
				{ title: "Parenthesized URL", url: "https://research.example/source_(one)" },
				{ title: "Punctuated URL", url: "https://research.example/version.", relevance: "The URL ends in punctuation." },
			],
		});
		expect(workflowResult.agentCalls).toEqual(expect.arrayContaining([
			expect.objectContaining({ stage: "research", response: expect.stringContaining("Investigator one found evidence.") }),
			expect.objectContaining({ stage: "research", response: null }),
		]));
		expect(workflowResult.unavailableSources).toEqual([
			{ title: "Unavailable source", url: "https://research.example/missing", reason: "HTTP 404" },
			{ title: "Unsupported scheme", reason: "invalid or unsupported URL" },
		]);
		expect(workflowResult.report).toContain("[verified](https://research.example/one)");
		expect(workflowResult.report).toContain("[parenthesized](https://research.example/source_(one))");
		expect(workflowResult.report).toContain("https://research.example/version.");
		expect(workflowResult.report).toContain("[invented]([unsupported source omitted])");
		expect(workflowResult.report).toContain("'[unsupported source omitted]'.");
		expect(workflowResult.report).not.toContain("ftp://untrusted.example/data");
		expect(workflowResult.report).toContain("Sources not verified by automated check");
		expect(workflowResult.report).toContain("Unavailable source\n  URL: https://research.example/missing\n  Reason: HTTP 404");
		expect(workflowResult.report).toContain("Unsupported scheme\n  Reason: invalid or unsupported URL");

		const invalid = fakeBackend();
		await expect(runExample({ question: "Too many", investigators: 6 }, invalid.backend, projectDirectory, approvalDirectory)).rejects.toThrow(/investigators must be an integer/);
		expect(invalid.calls).toEqual([]);

		const missingQuestion = fakeBackend();
		await expect(runExample({ investigators: 2 }, missingQuestion.backend, projectDirectory, approvalDirectory)).rejects.toThrow(/Provide JSON arguments/);
		expect(missingQuestion.calls).toEqual([]);
	});

	it("plans bounded follow-ups from accumulated findings, attempted tasks, and failures, then stops early", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();
		const report = `Alpha findings.\n${SOURCE_START}\n${sourceBlock("Evidence", "https://research.example/evidence")}\n${SOURCE_END}`;

		const fake = fakeBackend({
			planReports: [
				JSON.stringify({ coverageSufficient: false, tasks: ["Task alpha", "Task beta", "Task not scheduled"], evidenceGaps: ["Initial pre-research gap"] }),
				JSON.stringify({ coverageSufficient: false, tasks: ["Task alpha", "Task gamma"], evidenceGaps: ["Gap after initial findings"] }),
				JSON.stringify({ coverageSufficient: true, tasks: ["Task delta"], evidenceGaps: ["Current unresolved evidence gap"] }),
			],
			sourceReports: [report, null],
			synthesis: "Evidence supports a qualified finding: https://research.example/evidence",
		});

		vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response("response body", { status: 200 })));

		const result = await runExample({ question: "Investigate a topic", investigators: 2, followUpRounds: 2 }, fake.backend, projectDirectory, approvalDirectory);
		const userResult = Value.Parse(WebResearchResponseSchema, result.result);
		const workflowResult = await readSavedResult(userResult.metadata.savedTo);
		expect(workflowResult.stopReason).toContain("investigator limit (2 per batch)");
		expect(workflowResult.deferredTasks).toEqual(["Task not scheduled"]);
		expect(workflowResult.run.callerArgs).toEqual({ question: "Investigate a topic", investigators: 2, followUpRounds: 2, outputDirectory: projectDirectory });
		expect(workflowResult.run.effective).toEqual({ investigatorLimit: 2, followUpRoundLimit: 2, outputDirectory: projectDirectory });
		expect(workflowResult.run.usage).toEqual({ investigatorsUsed: 3, followUpPlanningRoundsUsed: 2, followUpResearchRoundsUsed: 1 });
		const labels = fake.calls.map(({ options }) => options.label);
		const researchCalls = fake.calls.filter(({ options }) => options.label?.includes("investigator"));
		expect(workflowResult.agentCalls.map(({ sequence }) => sequence)).toEqual(fake.calls.map((_call, index) => index + 1));
		expect(workflowResult.agentCalls.map(({ prompt, label, presetId }) => ({ prompt, label, presetId }))).toEqual(
			fake.calls.map(({ prompt, options }) => ({ prompt, label: options.label, presetId: options.presetId })),
		);
		expect(workflowResult.agentCalls.map(({ stage }) => stage)).toEqual([
			"question-clarity", "planning", "research", "research", "planning", "research", "planning", "synthesis",
		]);
		const planningCalls = fake.calls.filter(({ options }) => options.label?.includes("planning"));
		const synthesisCall = fake.calls.find(({ options }) => options.label === "research synthesis");

		expect(researchCalls.map(({ options }) => options.label)).toEqual([
			"investigator 1", "investigator 2", "follow-up 1 investigator 1",
		]);
		expect(labels.filter((label) => label?.includes("follow-up planning"))).toEqual(["follow-up planning 1", "follow-up planning 2"]);
		expect(planningCalls).toHaveLength(3);
		expect(researchCalls.slice(0, 2).map(({ options }) => options.label)).toEqual(["investigator 1", "investigator 2"]);
		expect(planningCalls[0]?.prompt).toContain("Propose no more than 2 tasks for this round.");
		expect(planningCalls[1]?.prompt).toContain("Task alpha: completed successfully");
		expect(planningCalls[1]?.prompt).toContain("Task beta: FAILED (no report returned)");
		expect(planningCalls[1]?.prompt).toContain("Alpha findings.");
		expect(planningCalls[2]?.prompt).toContain("Task gamma: completed successfully");
		expect(planningCalls[1]?.prompt).toContain("Initial pre-research gap");
		expect(planningCalls[1]?.prompt).toContain("Set coverageSufficient=false when a material unresolved gap");
		expect(planningCalls[2]?.prompt).toContain("Gap after initial findings");
		expect(researchCalls[2]?.prompt).toContain("Your assigned standalone research task: Task gamma");
		expect(researchCalls[2]?.prompt).not.toContain("Task alpha");
		expect(synthesisCall?.prompt).toContain("Assigned task: Task beta\nOutcome: FAILED; no report returned");
		expect(synthesisCall?.prompt).not.toContain("Initial pre-research gap");
		expect(synthesisCall?.prompt).not.toContain("Gap after initial findings");
		expect(synthesisCall?.prompt).toContain("Current unresolved evidence gap");
		expect(synthesisCall?.prompt).toContain("Alpha findings.");
		expect(workflowResult.report).toContain("Known evidence gaps");
		expect(workflowResult.report).toContain("Current unresolved evidence gap");
		expect(workflowResult.report).not.toContain("Initial pre-research gap");
		expect(workflowResult.report).not.toContain("Gap after initial findings");
		expect(workflowResult.report).toContain("No findings were returned for failed research task: Task beta");
	});

	it("validates follow-up rounds and disables follow-up when set to zero", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		for (const followUpRounds of [-1, 6, 1.5, null]) {
			const invalid = fakeBackend();
			await expect(runExample({ question: "Invalid rounds", followUpRounds }, invalid.backend, projectDirectory, approvalDirectory)).rejects.toThrow(/followUpRounds must be an integer from 0 to 5/);
			expect(invalid.calls).toEqual([]);
		}

		const defaultRounds = fakeBackend({ planReports: [
			JSON.stringify({ coverageSufficient: false, tasks: ["Initial task"], evidenceGaps: [] }),
			JSON.stringify({ coverageSufficient: false, tasks: ["First follow-up task"], evidenceGaps: [] }),
			JSON.stringify({ coverageSufficient: false, tasks: ["Second follow-up task"], evidenceGaps: [] }),
		] });

		const defaultRoundsResult = await runExample({ question: "Omitted follow-up count", investigators: 1 }, defaultRounds.backend, projectDirectory, approvalDirectory);
		const defaultRoundsUserResult = Value.Parse(WebResearchResponseSchema, defaultRoundsResult.result);
		const defaultRoundsWorkflowResult = await readSavedResult(defaultRoundsUserResult.metadata.savedTo);
		expect(defaultRoundsWorkflowResult.stopReason).toContain("followUpRounds limit (2)");
		expect(await readFile(defaultRoundsWorkflowResult.metadata.markdownSavedTo, "utf8")).toContain("## Research stopped at configured limit");
		expect(defaultRounds.calls.filter(({ options }) => options.label?.startsWith("follow-up planning"))).toHaveLength(2);
		expect(defaultRoundsWorkflowResult.agentCalls.filter(({ stage }) => stage === "research")).toHaveLength(3);
		expect(defaultRoundsWorkflowResult.agentCalls.filter(({ stage, round }) => stage === "planning" && (round ?? 0) > 0)).toHaveLength(2);
		expect(defaultRounds.calls.filter(({ options }) => options.label?.includes("investigator"))).toHaveLength(3);

		const disabled = fakeBackend();
		await runExample({ question: "No follow-up", investigators: 2, followUpRounds: 0 }, disabled.backend, projectDirectory, approvalDirectory);
		expect(disabled.calls.filter(({ options }) => options.label?.includes("follow-up planning"))).toEqual([]);
		expect(disabled.calls.filter(({ options }) => options.label?.includes("investigator"))).toHaveLength(2);

		const noNewTasks = fakeBackend({ planReports: [
			JSON.stringify({ coverageSufficient: false, tasks: ["Task 1"], evidenceGaps: [] }),
			JSON.stringify({ coverageSufficient: false, tasks: ["task 1"], evidenceGaps: [] }),
		] });

		const noNewTasksResult = await runExample({ question: "No new task remains", investigators: 1, followUpRounds: 3 }, noNewTasks.backend, projectDirectory, approvalDirectory);
		const noNewTasksUserResult = Value.Parse(WebResearchResponseSchema, noNewTasksResult.result);
		const noNewTasksWorkflowResult = await readSavedResult(noNewTasksUserResult.metadata.savedTo);
		const noNewTasksSavedResult = await readSavedResult(noNewTasksWorkflowResult.metadata.savedTo);
		expect(noNewTasksSavedResult.agentCalls.filter(({ stage }) => stage === "research")).toHaveLength(1);
		expect(noNewTasksSavedResult.agentCalls.filter(({ stage, round }) => stage === "planning" && (round ?? 0) > 0)).toHaveLength(1);
		expect(noNewTasks.calls.filter(({ options }) => options.label?.startsWith("follow-up planning"))).toHaveLength(1);
		expect(noNewTasks.calls.filter(({ options }) => options.label?.includes("investigator"))).toHaveLength(1);

		const maximumRounds = fakeBackend({ planReports: Array.from({ length: 6 }, (_unused, index) => JSON.stringify({
			coverageSufficient: false,
			tasks: [`Task ${index + 1}`],
			evidenceGaps: [],
		})) });

		const maximumRoundsResult = await runExample({ question: "Five follow-up rounds", investigators: 1, followUpRounds: 5 }, maximumRounds.backend, projectDirectory, approvalDirectory);
		const maximumRoundsUserResult = Value.Parse(WebResearchResponseSchema, maximumRoundsResult.result);
		const maximumRoundsWorkflowResult = await readSavedResult(maximumRoundsUserResult.metadata.savedTo);
		const maximumRoundsSavedResult = await readSavedResult(maximumRoundsWorkflowResult.metadata.savedTo);

		expect(maximumRounds.calls.filter(({ options }) => options.label?.startsWith("follow-up planning"))).toHaveLength(5);
		expect(maximumRounds.calls.filter(({ options }) => options.label?.includes("investigator"))).toHaveLength(6);
		expect(maximumRoundsSavedResult.agentCalls.filter(({ stage }) => stage === "research")).toHaveLength(6);
		expect(maximumRoundsSavedResult.agentCalls.filter(({ stage, round }) => stage === "planning" && (round ?? 0) > 0)).toHaveLength(5);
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
		const userResult = Value.Parse(WebResearchResponseSchema, result.result);
		const workflowResult = await readSavedResult(userResult.metadata.savedTo);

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
				sourceBlock("Rate limited", "https://research.example/rate-limited"),
			].join("\n")}\n${SOURCE_END}`],
		});

		const fetcher = vi.fn<typeof fetch>(async (input) => {
			const url = String(input);

			if (url.endsWith("/down")) {return new Response("response body", { status: 503 });}

			if (url.endsWith("/slow")) {throw new DOMException("request deadline", "TimeoutError");}

			if (url.endsWith("/rate-limited")) {return new Response("rate limited", { status: 429 });}

			throw new TypeError("connection refused");
		});

		vi.stubGlobal("fetch", fetcher);

		const result = await runExample({ question: "No evidence", investigators: 1 }, fake.backend, projectDirectory, approvalDirectory);
		const userResult = Value.Parse(WebResearchResponseSchema, result.result);
		const workflowResult = await readSavedResult(userResult.metadata.savedTo);

		expect(fake.calls).toHaveLength(4);
		expect(fake.calls[2]?.options.label).toBe("investigator 1");
		expect(workflowResult.agentCalls.filter(({ stage }) => stage === "research")).toHaveLength(1);
		expect(workflowResult.sources).toEqual([]);
		expect(workflowResult.unavailableSources).toEqual([
			expect.objectContaining({ title: "Unavailable", reason: "HTTP 503" }),
			expect.objectContaining({ title: "Timed out", reason: "request timed out" }),
			expect.objectContaining({ title: "Network error", reason: "network error" }),
			expect.objectContaining({ title: "Rate limited", reason: "HTTP 429 (rate-limited; reachability unconfirmed)" }),
		]);
		expect(workflowResult.report).toContain("No reported sources were reachable; synthesis was skipped.");
		expect(workflowResult.report).toContain("Sources not verified by automated check");
		expect(workflowResult.report).toContain("HTTP 503");
		expect(workflowResult.report).toContain("request timed out");
		expect(workflowResult.report).toContain("network error");
		expect(workflowResult.report).toContain("HTTP 429 (rate-limited; reachability unconfirmed)");
	});

	it("checks and includes every valid URL while keeping request concurrency at five", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		const sourceEntries = Array.from({ length: 36 }, (_unused, index) => sourceBlock(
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

		const result = await runExample({ question: "No URL cap", investigators: 1 }, fake.backend, projectDirectory, approvalDirectory);
		const userResult = Value.Parse(WebResearchResponseSchema, result.result);
		const workflowResult = await readSavedResult(userResult.metadata.savedTo);

		expect(fetcher).toHaveBeenCalledTimes(36);
		expect(maximum).toBeLessThanOrEqual(5);
		expect(maximum).toBeGreaterThan(1);
		expect(workflowResult.sources).toHaveLength(36);
		expect(workflowResult.unavailableSources).toEqual([]);
		expect(workflowResult.excludedSources).toEqual([]);
	});

	it("continues checking after unavailable sources so later reachable URLs can be included", async () => {
		const { projectDirectory, approvalDirectory } = await approvedExample();

		const sourceEntries = Array.from({ length: 16 }, (_unused, index) => sourceBlock(
			`Source ${index + 1}`,
			`https://research.example/${index + 1}`,
		));

		const fake = fakeBackend({ sourceReports: [`Research report.\n${SOURCE_START}\n${sourceEntries.join("\n")}\n${SOURCE_END}`], synthesis: "Evidence." });

		const fetcher = vi.fn<typeof fetch>(async (input) => String(input).endsWith("/16")
			? new Response("response body", { status: 200 })
			: new Response("unavailable", { status: 503 }));

		vi.stubGlobal("fetch", fetcher);

		const result = await runExample({ question: "Prioritize reachable sources", investigators: 1 }, fake.backend, projectDirectory, approvalDirectory);
		const userResult = Value.Parse(WebResearchResponseSchema, result.result);
		const workflowResult = await readSavedResult(userResult.metadata.savedTo);

		expect(fetcher).toHaveBeenCalledTimes(16);
		expect(workflowResult.sources).toEqual([{ title: "Source 16", url: "https://research.example/16", relevance: "Supports the finding." }]);
		expect(workflowResult.unavailableSources).toHaveLength(15);
		expect(workflowResult.unavailableSources.every(({ reason }) => reason === "HTTP 503")).toBe(true);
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
		const userResult = Value.Parse(WebResearchResponseSchema, result.result);
		const workflowResult = await readSavedResult(userResult.metadata.savedTo);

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
		const userResult = Value.Parse(WebResearchResponseSchema, result.result);
		const workflowResult = await readSavedResult(userResult.metadata.savedTo);

		expect(fake.calls.filter(({ options }) => options.label?.startsWith("investigator "))).toHaveLength(1);
		expect(workflowResult.sources).toEqual([]);
		expect(workflowResult.unavailableSources).toEqual([]);
		expect(workflowResult.report).toContain("No reported sources were reachable; synthesis was skipped.");
		expect(workflowResult.report).toContain("Sources not verified by automated check\n- None.");
		expect(workflowResult.report).toContain("Reachable sources excluded from citations\n- None.");
	});
});
