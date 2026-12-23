import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkflowManager } from "@ghita-m/agent-workflows";
import type { WorkflowBackend, WorkflowBackendRun, WorkflowAgentOptions } from "../packages/agent-workflows/src/workflows.ts";

const directories: Array<string> = [];

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "repo-tour-workflow-"));
	directories.push(directory);

	return directory;
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("repo-tour workflow", () => {
	it("maps project and contributor information in parallel using the default no-preset agent configuration", async () => {
		const projectDirectory = await temporaryDirectory();
		const approvalDirectory = join(projectDirectory, "pi-agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		await mkdir(approvalDirectory, { recursive: true });
		const source = await readFile(new URL("../examples/workflows/repo-tour.ts", import.meta.url), "utf8");
		await writeFile(join(workflowDirectory, "repo-tour.ts"), source, "utf8");
		await writeFile(join(approvalDirectory, "project-workflow-trust.json"), JSON.stringify({
			version: 1,
			projects: { [projectDirectory]: "trusted" },
		}), "utf8");

		const calls: Array<{ prompt: string; options: WorkflowAgentOptions }> = [];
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

							if (prompt.includes("PROJECT MAP REPORT")) {return "Tour with evidence from README.md and src/index.ts.";}

							if (prompt.startsWith("Create a concise map")) {return "Project map citing README.md and src/index.ts.";}

							if (prompt.startsWith("Prepare the practical getting-started notes")) {return "Use npm test; command is defined in package.json.";}

							return null;
						} finally {activeReports--;}
					},
					async cancel() {},
				};
			},
		};

		const manager = createWorkflowManager({ projectDirectory, approvalDirectory, backend, confirm: async () => false });

		const outcome = await manager.run("repo-tour");

		expect(outcome.result).toEqual({
			tour: "Tour with evidence from README.md and src/index.ts.",
			projectMap: "Project map citing README.md and src/index.ts.",
			contributorGuide: "Use npm test; command is defined in package.json.",
		});
		expect(calls).toHaveLength(3);
		expect(maximumConcurrentReports).toBe(2);
		expect(calls.every(({ options }) => options.presetId === undefined && options.label === undefined)).toBe(true);
		expect(calls[2]?.prompt).toContain("PROJECT MAP REPORT");
		expect(calls[2]?.prompt).toContain("CONTRIBUTOR GUIDE REPORT");
	});
});
