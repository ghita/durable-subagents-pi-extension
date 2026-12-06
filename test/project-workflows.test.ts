/* oxlint-disable anti-slop/require-readable-spacing, anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, typescript/no-unsafe-type-assertion, typescript/array-type */
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { defineWorkflow, discoverProjectWorkflowFiles, registerProjectWorkflows } from "../src/project-workflows.ts";

const temporaryDirectories: Array<string> = [];
const priorAgentDirectory = process.env.PI_CODING_AGENT_DIR;

async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

function extension(projectDirectory: string, agentDirectory: string, confirmed = false) {
	process.env.PI_CODING_AGENT_DIR = agentDirectory;
	const commands = new Map<string, { handler(args: string, context: ExtensionContext): Promise<void> }>();
	const notifications: string[] = [];
	const confirmations: Array<{ title: string; message: string }> = [];
	const context = {
		cwd: projectDirectory,
		hasUI: true,
		ui: {
			notify: (message: string) => notifications.push(message),
			confirm: async (title: string, message: string) => {
				confirmations.push({ title, message });
				return confirmed;
			},
		},
	} as unknown as ExtensionContext;
	const pi = {
		registerCommand: (name: string, command: { handler(args: string, context: ExtensionContext): Promise<void> }) => commands.set(name, command),
	} as unknown as ExtensionAPI;
	registerProjectWorkflows(pi);
	return {
		async run(args = "list") {
			await commands.get("workflows")!.handler(args, context);
			return notifications.at(-1)!;
		},
		confirmations,
	};
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
	if (priorAgentDirectory === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = priorAgentDirectory;
	}
});

describe("project-local workflow workspace permissions", () => {
	it("validates and brands workflow definitions", () => {
		const definition = defineWorkflow({ name: "review", description: "Review changes", run: async () => "done" });
		expect(definition.name).toBe("review");
		expect(Object.isFrozen(definition)).toBe(true);
		expect(() => defineWorkflow({ name: " ", description: "Bad", run: () => undefined })).toThrow(/workflow name/);
		expect(() => defineWorkflow({ name: "missing-run", description: "Bad", run: undefined as never })).toThrow(/run function/);
	});

	it("discovers nested JavaScript and TypeScript workflow files", async () => {
		const directory = await temporaryDirectory("pi-workflow-discovery-");
		const workflows = join(directory, ".agents", "workflows");
		await mkdir(join(workflows, "nested"), { recursive: true });
		await writeFile(join(workflows, "nested", "first.ts"), "export default 1;", "utf8");
		await writeFile(join(workflows, "second.mjs"), "export default 2;", "utf8");
		await writeFile(join(workflows, "ignored.md"), "not executable", "utf8");
		await writeFile(join(workflows, "types.d.ts"), "declare const value: 1;", "utf8");

		const files = await discoverProjectWorkflowFiles(directory);
		expect(files.map((file) => file.relativePath)).toEqual([
			".agents/workflows/nested/first.ts",
			".agents/workflows/second.mjs",
		]);
	});

	it("prompts once, persists deny, and never evaluates denied workflows", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-deny-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const marker = join(projectDirectory, "evaluated.txt");
		await writeFile(join(workflowDirectory, "hello.js"), [
			"import { writeFileSync } from \"node:fs\";",
			`writeFileSync(${JSON.stringify(marker)}, "evaluated");`,
			"export default defineWorkflow({ name: \"hello\", description: \"A greeting workflow\", run: () => \"hello\" });",
		].join("\n"), "utf8");

		const denied = extension(projectDirectory, agentDirectory, false);
		const initial = await denied.run();
		expect(initial).toContain("Denied project workflow scripts");
		expect(denied.confirmations).toHaveLength(1);
		await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

		const persisted = extension(projectDirectory, agentDirectory, true);
		expect(await persisted.run()).toContain("Project workflow scripts are denied");
		expect(persisted.confirmations).toHaveLength(0);
		await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("prompts once, persists allow, and ignores later file edits and additions", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-allow-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const workflowPath = join(workflowDirectory, "hello.js");
		await writeFile(workflowPath, "export default defineWorkflow({ name: 'hello', description: 'Version one', run: () => 1 });", "utf8");

		const allowed = extension(projectDirectory, agentDirectory, true);
		const initial = await allowed.run();
		expect(initial).toContain("hello — Version one");
		expect(allowed.confirmations).toHaveLength(1);

		const permissionDocument = JSON.parse(await readFile(join(agentDirectory, "project-workflow-permissions.json"), "utf8"));
		expect(permissionDocument.projects[projectDirectory]).toBe("allow");

		await writeFile(workflowPath, "export default defineWorkflow({ name: 'hello', description: 'Version two', run: () => 2 });", "utf8");
		await writeFile(join(workflowDirectory, "added.js"), "export default defineWorkflow({ name: 'added', description: 'Added later', run: () => 3 });", "utf8");
		const persisted = await allowed.run();
		expect(persisted).toContain("hello — Version two");
		expect(persisted).toContain("added — Added later");
		expect(allowed.confirmations).toHaveLength(1);
	});

	it("allows workflow imports from anywhere under the workspace", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-import-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		const srcDirectory = join(projectDirectory, "src");
		await mkdir(workflowDirectory, { recursive: true });
		await mkdir(srcDirectory, { recursive: true });
		await writeFile(join(srcDirectory, "helper.js"), "export const helper = 'workspace import';", "utf8");
		await writeFile(join(workflowDirectory, "hello.js"), [
			"import { helper } from '../../src/helper.js';",
			"export default defineWorkflow({ name: 'hello', description: helper, run: () => helper });",
		].join("\n"), "utf8");

		const allowed = extension(projectDirectory, agentDirectory, true);
		expect(await allowed.run()).toContain("hello — workspace import");
	});

	it("keeps permission scoped to the resolved workspace", async () => {
		const firstProject = await temporaryDirectory("pi-workflow-scope-a-");
		const secondProject = await temporaryDirectory("pi-workflow-scope-b-");
		const agentDirectory = join(firstProject, "shared-agent-config");
		for (const project of [firstProject, secondProject]) {
			const workflows = join(project, ".agents", "workflows");
			await mkdir(workflows, { recursive: true });
			await writeFile(join(workflows, "same.js"), "export default defineWorkflow({ name: 'same', description: 'same', run: () => 1 });", "utf8");
		}

		const first = extension(firstProject, agentDirectory, true);
		await first.run();
		const second = extension(secondProject, agentDirectory, true);
		const result = await second.run();
		expect(result).toContain("same — same");
		expect(second.confirmations).toHaveLength(1);
		expect(second.confirmations[0]?.title).toBe("Allow project workflows?");
	});

	it("loads TypeScript workflow definitions", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-typescript-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows", "nested");
		await mkdir(workflowDirectory, { recursive: true });
		await writeFile(join(workflowDirectory, "typed.ts"), [
			"interface Input { count: number }",
			"export default defineWorkflow<Input, number>({",
			"  name: 'typed',",
			"  description: 'A typed workflow',",
			"  run: (input) => input?.count ?? 0,",
			"});",
		].join("\n"), "utf8");

		const extensionUrl = pathToFileURL(resolve("src/project-workflows.ts")).href;
		const script = `
			import { registerProjectWorkflows } from ${JSON.stringify(extensionUrl)};
			process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(agentDirectory)};
			const notifications = [];
			let command;
			registerProjectWorkflows({ registerCommand: (_name, options) => { command = options; } });
			const context = {
				cwd: ${JSON.stringify(projectDirectory)},
				hasUI: true,
				ui: { confirm: async () => true, notify: (message) => notifications.push(message) },
			};
			await command.handler("allow", context);
			console.log(JSON.stringify(notifications.at(-1)));
		`;
		const output = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8" });
		expect(JSON.parse(output)).toContain("typed — A typed workflow");
	});

	it("reloads changed CommonJS workflows without reapproval", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-cjs-reload-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const workflowPath = join(workflowDirectory, "commonjs.cjs");
		await writeFile(workflowPath, "module.exports = defineWorkflow({ name: 'commonjs', description: 'CommonJS version one', run: () => undefined });", "utf8");

		const extensionUrl = pathToFileURL(resolve("src/project-workflows.ts")).href;
		const script = `
			import { writeFile } from "node:fs/promises";
			import { registerProjectWorkflows } from ${JSON.stringify(extensionUrl)};
			process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(agentDirectory)};
			const notifications = [];
			let command;
			registerProjectWorkflows({ registerCommand: (_name, options) => { command = options; } });
			const context = {
				cwd: ${JSON.stringify(projectDirectory)},
				hasUI: true,
				ui: { confirm: async () => true, notify: (message) => notifications.push(message) },
			};
			await command.handler("allow", context);
			const firstListing = notifications.at(-1);
			await writeFile(${JSON.stringify(workflowPath)}, "module.exports = defineWorkflow({ name: 'commonjs', description: 'CommonJS version two', run: () => undefined });", "utf8");
			await command.handler("list", context);
			console.log(JSON.stringify({ firstListing, secondListing: notifications.at(-1) }));
		`;
		const output = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8" });
		const listings = JSON.parse(output) as { firstListing: string; secondListing: string };
		expect(listings.firstListing).toContain("CommonJS version one");
		expect(listings.secondListing).toContain("CommonJS version two");
	});
});
