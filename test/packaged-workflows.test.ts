import { mkdir, mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installPackagedWorkflows, loadPackagedWorkflows } from "../src/workflows/packaged.ts";

const directories: Array<string> = [];

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "durable-subagent-workflows-"));
	directories.push(directory);

	return directory;
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("packaged workflow installation", () => {
	it("installs the packaged workflows into the namespaced global library", async () => {
		const agentDirectory = await temporaryDirectory();
		const packaged = await loadPackagedWorkflows();
		const result = await installPackagedWorkflows(agentDirectory, packaged);
		const installDirectory = join(agentDirectory, "workflows", "durable-subagents-pi-extension");

		expect(packaged.map(({ name }) => name)).toEqual(["repo-tour", "web-research"]);
		expect(result).toEqual({ installed: ["repo-tour", "web-research"], updated: [], skipped: [] });

		for (const workflow of packaged) {
			expect(await readFile(join(installDirectory, workflow.filename), "utf8")).toBe(workflow.source);
		}

		expect(await installPackagedWorkflows(agentDirectory, packaged)).toEqual({ installed: [], updated: ["repo-tour", "web-research"], skipped: [] });
	});

	it("refreshes the existing packaged workflow file and restores it after deletion", async () => {
		const agentDirectory = await temporaryDirectory();
		const original = { name: "web-research", filename: "web-research.ts", source: "export const version = 'installed';" };
		const updated = { ...original, source: "export const version = 'updated';" };
		const path = join(agentDirectory, "workflows", "durable-subagents-pi-extension", original.filename);

		expect(await installPackagedWorkflows(agentDirectory, [original])).toEqual({ installed: ["web-research"], updated: [], skipped: [] });
		expect(await installPackagedWorkflows(agentDirectory, [updated])).toEqual({ installed: [], updated: ["web-research"], skipped: [] });
		expect(await readFile(path, "utf8")).toBe(updated.source);

		await unlink(path);
		expect(await installPackagedWorkflows(agentDirectory, [updated])).toEqual({ installed: ["web-research"], updated: [], skipped: [] });
		expect(await readFile(path, "utf8")).toBe(updated.source);
	});

	it("does not replace a non-directory namespace path", async () => {
		const agentDirectory = await temporaryDirectory();
		const workflowDirectory = join(agentDirectory, "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const namespace = join(workflowDirectory, "durable-subagents-pi-extension");
		const { writeFile } = await import("node:fs/promises");
		await writeFile(namespace, "user data", "utf8");

		await expect(installPackagedWorkflows(agentDirectory, [])).rejects.toMatchObject({ code: "EEXIST" });
	});
});
