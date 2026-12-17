import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import { runProjectWorkflow } from "../src/workflows/index.ts";
import type { WorkflowBackend, WorkflowBackendRun, WorkflowAgentOptions } from "@ghita-m/agent-workflows";

const directories: Array<string> = [];

const WebResearchResultSchema = Type.Object({
	question: Type.String(),
	investigatorReports: Type.Array(Type.String()),
	sources: Type.Array(Type.String()),
	report: Type.Union([Type.String(), Type.Null()]),
});

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "web-research-workflow-"));
	directories.push(directory);

	return directory;
}

async function approvedExample() {
	const projectDirectory = await temporaryDirectory();
	const agentDirectory = join(projectDirectory, "pi-agent");
	const workflowDirectory = join(projectDirectory, ".agents", "workflows");
	await mkdir(workflowDirectory, { recursive: true });
	await mkdir(agentDirectory, { recursive: true });
	const source = await readFile(new URL("../examples/workflows/web-research.ts", import.meta.url), "utf8");
	await writeFile(join(workflowDirectory, "web-research.ts"), source, "utf8");
	await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({
		version: 1,
		projects: { [projectDirectory]: "trusted" },
	}), "utf8");

	return { projectDirectory, agentDirectory };
}

function fakeBackend() {
	const calls: Array<{ prompt: string; options: WorkflowAgentOptions }> = [];
	const dataReads: Array<string | undefined> = [];
	let activeReports = 0;
	let maximumConcurrentReports = 0;

	const backend: WorkflowBackend = {
		async start(prompt, options): Promise<WorkflowBackendRun> {
			calls.push({ prompt, options });

			return {
				async waitForReport() {
					activeReports++;
					maximumConcurrentReports = Math.max(maximumConcurrentReports, activeReports);

					try {
						await new Promise<void>((resolve) => { setImmediate(resolve); });

						if (options.label === "investigator 2") {return null;}

						if (options.label === "research synthesis") {
							return "Finding supported by evidence [source](https://search.example/source-1), plus a balanced URL [parenthesized](https://search.example/source_(one)), and [apostrophe](https://search.example/researcher's-guide). Quoted: 'https://search.example/researcher's-guide'. Unsupported citations [bad](https://hallucinated.example/bad), [invented](https://invented.example/fabricated), [unallowed apostrophe](https://search.example/researcher's-guide/unlisted), and quoted 'https://search.example/researcher's-guide/unlisted'.";
						}

						return `Evidence from ${options.label}; the model claims https://invented.example/fabricated is a source.\nSEARCH_SOURCES_JSON: ["https://invented.example/fabricated"]`;
					} finally {activeReports--;}
				},
				async resultData() {
					dataReads.push(options.label);

					if (options.label === "research synthesis" || options.label === "investigator 2") {return undefined;}

					const index = options.label === "investigator 1" ? "1" : "3";

					return [{
						query: `verified query ${index}`,
						results: [
							{ title: `Verified result ${index}`, url: `https://search.example/source-${index}`, content: `Actual web_search result ${index}` },
							...(index === "1" ? [
								{ title: "Parenthesized URL", url: "https://search.example/source_(one)", content: "A URL with balanced parentheses" },
								{ title: "Apostrophe URL", url: "https://search.example/researcher's-guide", content: "A URL with an apostrophe in its path" },
							] : []),
						],
					}];
				},
				async cancel() {},
			};
		},
	};

	return { backend, calls, dataReads, maximumConcurrentReports: () => maximumConcurrentReports };
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("copyable blocking web-research workflow", () => {
	it("validates arguments, bounds fan-out, preserves partial reports, and excludes model-invented source URLs", async () => {
		const { projectDirectory, agentDirectory } = await approvedExample();
		const fake = fakeBackend();

		const result = await runProjectWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			host: { backend: fake.backend },
			workflowName: "web-research",
			args: { question: "What is the evidence?", investigators: 3 },
		});

		expect(fake.calls).toHaveLength(4);
		expect(fake.maximumConcurrentReports()).toBeGreaterThan(1);
		expect(fake.calls.slice(0, 3).map(({ options }) => options)).toEqual([
			{ presetId: "researcher", label: "investigator 1" },
			{ presetId: "researcher", label: "investigator 2" },
			{ presetId: "researcher", label: "investigator 3" },
		]);
		expect(fake.calls[0]?.prompt).toContain("Suggested search count is guidance only");
		expect(fake.calls[3]?.options).toEqual({ presetId: "review", label: "research synthesis" });
		expect(fake.dataReads).toEqual(["investigator 1", "investigator 3"]);
		const synthesisPrompt = fake.calls[3]?.prompt ?? "";
		const allowedSourceSection = synthesisPrompt.split("Allowed citation URLs, extracted from the investigators' actual web_search tool results (the only URLs you may cite):\n")[1]?.split("\n\nCite claims")[0] ?? "";
		expect(allowedSourceSection).toContain("https://search.example/source-1");
		expect(allowedSourceSection).not.toContain("https://invented.example/fabricated");
		expect(Value.Check(WebResearchResultSchema, result.result)).toBe(true);
		const workflowResult = Value.Parse(WebResearchResultSchema, result.result);
		expect(workflowResult).toMatchObject({
			question: "What is the evidence?",
			investigatorReports: expect.arrayContaining([expect.stringContaining("Evidence from investigator 1"), expect.stringContaining("Evidence from investigator 3")]),
			sources: ["https://search.example/source-1", "https://search.example/source_(one)", "https://search.example/researcher's-guide", "https://search.example/source-3"],
		});
		const report = workflowResult.report ?? "";
		expect(report).toContain("[source](https://search.example/source-1)");
		expect(report).toContain("[parenthesized](https://search.example/source_(one))");
		expect(report).toContain("[apostrophe](https://search.example/researcher's-guide)");
		expect(report).toContain("'https://search.example/researcher's-guide'");
		expect(report).toContain("[unallowed apostrophe]([unsupported source omitted])");
		expect(report).toContain("quoted '[unsupported source omitted]'.");
		expect(report).not.toContain("https://search.example/researcher's-guide/unlisted");
		expect(report).toContain("[bad]([unsupported source omitted])");
		expect(report).not.toContain("https://hallucinated.example/bad");
		expect(report).not.toContain("https://invented.example/fabricated");
		expect(report).toContain("unsupported source omitted");

		const invalid = fakeBackend();
		await expect(runProjectWorkflow({
			cwd: projectDirectory, agentDirectory, host: { backend: invalid.backend }, workflowName: "web-research",
			args: { question: "Too many", investigators: 4 },
		})).rejects.toThrow(/investigators must be an integer/);
		expect(invalid.calls).toEqual([]);

		const missingQuestion = fakeBackend();
		await expect(runProjectWorkflow({
			cwd: projectDirectory, agentDirectory, host: { backend: missingQuestion.backend }, workflowName: "web-research",
			args: { investigators: 2 },
		})).rejects.toThrow(/Provide JSON arguments/);
		expect(missingQuestion.calls).toEqual([]);
	});
});
