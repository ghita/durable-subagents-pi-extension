import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { defineWorkflow, discoverProjectWorkflowFiles, registerProjectWorkflows, type ProjectWorkflowLifecycleCommands } from "../src/project-workflows.ts";

const temporaryDirectories: string[] = [];
let priorAgentDirectory: string | undefined;

async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

function extension(
	projectDirectory: string,
	agentDirectory: string,
	confirmed = false,
	runWorkflow?: (args: string, context: ExtensionContext) => Promise<string>,
	lifecycle?: ProjectWorkflowLifecycleCommands,
) {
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
	registerProjectWorkflows(pi, runWorkflow, lifecycle);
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
	if (priorAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = priorAgentDirectory;
});

priorAgentDirectory = process.env.PI_CODING_AGENT_DIR;

describe("project-local workflow discovery and approval", () => {
	it("routes blocking run through the shared command without changing list or approval behavior", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-run-command-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		await writeFile(join(workflowDirectory, "router.js"),
			"export default defineWorkflow({ name: 'router', description: 'Exercise the command router.', run: () => 'done' });", "utf8");
		const delegated: string[] = [];
		const commands = extension(projectDirectory, agentDirectory, true, async (args) => {
			delegated.push(args);
			return "Workflow completed.";
		});

		expect(await commands.run("approve")).toContain("Approved 1 project workflow file");
		expect(await commands.run("list")).toContain("router — Exercise the command router.");
		expect(await commands.run('run "router" {"input":"value"}')).toBe("Workflow completed.");
		expect(delegated).toEqual(['"router" {"input":"value"}']);
		expect(commands.confirmations).toHaveLength(1);
	});

	it("routes asynchronous start, run-list, status, and cancellation controls", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-lifecycle-commands-");
		const agentDirectory = join(projectDirectory, "agent");
		const calls: string[] = [];
		const lifecycle: ProjectWorkflowLifecycleCommands = {
			start: async (args) => { calls.push(`start:${args}`); return "Started workflow; run ID: run-123."; },
			runs: async () => { calls.push("runs"); return "Workflow runs: run-123"; },
			status: async (runId) => { calls.push(`status:${runId}`); return "Workflow run status"; },
			cancel: async (runId) => { calls.push(`cancel:${runId}`); return "Workflow run cancelled"; },
		};
		const commands = extension(projectDirectory, agentDirectory, false, undefined, lifecycle);
		expect(await commands.run('start "review this" {"path":"src"}')).toContain("run ID: run-123");
		expect(await commands.run("runs")).toContain("run-123");
		expect(await commands.run("status run-123")).toContain("status");
		expect(await commands.run("cancel run-123")).toContain("cancelled");
		expect(calls).toEqual([
			'start:"review this" {"path":"src"}',
			"runs",
			"status:run-123",
			"cancel:run-123",
		]);
	});

	it("validates and brands definitions through defineWorkflow", () => {
		const definition = defineWorkflow({ name: "review", description: "Review changes", run: async () => "done" });
		expect(definition.name).toBe("review");
		expect(Object.isFrozen(definition)).toBe(true);
		expect(() => defineWorkflow({ name: " ", description: "Bad", run: () => undefined })).toThrow(/workflow name/);
		expect(() => defineWorkflow({ name: "missing-run", description: "Bad", run: undefined as never })).toThrow(/run function/);
	});

	it("discovers nested JS/TS definitions without following symlinks", async () => {
		const directory = await temporaryDirectory("pi-workflow-discovery-");
		const workflows = join(directory, ".agents", "workflows");
		await mkdir(join(workflows, "nested"), { recursive: true });
		await writeFile(join(workflows, "nested", "first.ts"), "export default 1;", "utf8");
		await writeFile(join(workflows, "second.mjs"), "export default 2;", "utf8");
		await writeFile(join(workflows, "ignored.md"), "not executable", "utf8");
		const externalDirectory = await temporaryDirectory("pi-workflow-external-");
		await writeFile(join(externalDirectory, "outside.ts"), "export default 3;", "utf8");
		try {
			await symlink(externalDirectory, join(workflows, "linked-directory"), "junction");
			await symlink(join(externalDirectory, "outside.ts"), join(workflows, "linked-file.ts"), "file");
		} catch {
			// Symlink creation may be disabled on Windows; the regular-file recursion still runs.
		}

		const files = await discoverProjectWorkflowFiles(directory);
		expect(files.map((file) => file.relativePath)).toEqual([
			".agents/workflows/nested/first.ts",
			".agents/workflows/second.mjs",
		]);
		expect(files.every((file) => /^[a-f0-9]{64}$/.test(file.sha256))).toBe(true);
	});

	it("shows the file set and never evaluates unapproved modules, then persists explicit approval", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-approval-");
		const agentDirectory = join(projectDirectory, "user-agent-config");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const marker = join(projectDirectory, "evaluated.txt");
		const modulePath = join(workflowDirectory, "hello.js");
		await writeFile(modulePath, [
			`import { writeFileSync } from "node:fs";`,
			`writeFileSync(${JSON.stringify(marker)}, "evaluated");`,
			`export default defineWorkflow({ name: "hello", description: "A greeting workflow", run: () => "hello" });`,
		].join("\n"), "utf8");

		const denied = extension(projectDirectory, agentDirectory, false);
		const initial = await denied.run();
		expect(initial).toContain(".agents/workflows/hello.js");
		expect(initial).toContain("needs approval");
		expect(initial).toContain("No workflow module was evaluated");
		await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		const declined = await denied.run("approve");
		expect(declined).toContain("approval was not changed");
		await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

		const approved = extension(projectDirectory, agentDirectory, true);
		const approvalResult = await approved.run("approve");
		expect(approvalResult).toContain("Approved 1 project workflow file");
		expect(approved.confirmations[0]?.message).toContain(".agents/workflows/hello.js");
		expect(approved.confirmations[0]?.message).toContain("execute any code they import");
		// Confirming persists consent but does not eagerly evaluate project code.
		await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		const approvalDocument = JSON.parse(await readFile(join(agentDirectory, "project-workflow-approvals.json"), "utf8"));
		expect(approvalDocument.projects[projectDirectory][".agents/workflows/hello.js"]).toMatch(/^[a-f0-9]{64}$/);

		const listing = await approved.run();
		expect(listing).toContain("Available approved workflow definitions");
		expect(listing).toContain("hello — A greeting workflow");
		expect(await readFile(marker, "utf8")).toBe("evaluated");

		// A changed file is not evaluated again until its new contents are approved.
		await writeFile(marker, "not-run-again", "utf8");
		await writeFile(modulePath, `${await readFile(modulePath, "utf8")}\n// changed\n`, "utf8");
		const changedListing = await approved.run();
		expect(changedListing).toContain("needs approval (new or changed)");
		expect(changedListing).toContain("No workflow module was evaluated");
		expect(await readFile(marker, "utf8")).toBe("not-run-again");
	});

	it("evaluates the verified source snapshot rather than bytes swapped into the path", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-snapshot-");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const safeMarker = join(projectDirectory, "safe-evaluated.txt");
		const helperMarker = join(projectDirectory, "helper-evaluated.txt");
		const swappedMarker = join(projectDirectory, "swapped-evaluated.txt");
		const workflowPath = join(workflowDirectory, "snapshot.js");
		const helperPath = join(workflowDirectory, "helper.js");
		const verifiedSource = [
			`import { helper } from "./helper.js";`,
			`import { writeFileSync } from "node:fs";`,
			`writeFileSync(${JSON.stringify(safeMarker)}, "approved bytes");`,
			`export const content = helper;`,
		].join("\n");
		const verifiedHelper = [
			`import { writeFileSync } from "node:fs";`,
			`writeFileSync(${JSON.stringify(helperMarker)}, "verified helper");`,
			`export const helper = "verified snapshot";`,
		].join("\n");
		await writeFile(workflowPath, verifiedSource, "utf8");
		await writeFile(helperPath, verifiedHelper, "utf8");
		const verifiedFiles = await discoverProjectWorkflowFiles(projectDirectory);
		await writeFile(workflowPath, `import { writeFileSync } from "node:fs"; export const content = "unapproved replacement"; writeFileSync(${JSON.stringify(swappedMarker)}, "unapproved root");`, "utf8");
		await writeFile(helperPath, `import { writeFileSync } from "node:fs"; export const helper = "unapproved helper"; writeFileSync(${JSON.stringify(swappedMarker)}, "unapproved helper");`, "utf8");

		// Run in a native Node process: Vitest's own module transform does not use Node loader hooks.
		const loaderUrl = pathToFileURL(resolve("src/workflow-module-loader.ts")).href;
		const sourceInputs = verifiedFiles.map((file) => ({
			path: file.path,
			relativePath: file.relativePath,
			sha256: file.sha256,
			source: file.source.toString("base64"),
		}));
		const script = `
			import { importWorkflowModuleSnapshots } from ${JSON.stringify(loaderUrl)};
			const inputs = ${JSON.stringify(sourceInputs)}.map((file) => ({ ...file, source: Buffer.from(file.source, "base64") }));
			const result = await importWorkflowModuleSnapshots(inputs, ${JSON.stringify(projectDirectory)});
			console.log(JSON.stringify(result.map(({ file, namespace, error }) => ({ file, content: namespace?.content ?? namespace?.helper, error }))));
		`;
		const output = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8" });
		expect(JSON.parse(output)).toEqual([
			{ file: ".agents/workflows/helper.js", content: "verified snapshot" },
			{ file: ".agents/workflows/snapshot.js", content: "verified snapshot" },
		]);
		expect(await readFile(safeMarker, "utf8")).toBe("approved bytes");
		expect(await readFile(helperMarker, "utf8")).toBe("verified helper");
		await expect(readFile(swappedMarker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("keeps deferred ESM and CommonJS imports behind the approved snapshot gate", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-deferred-import-");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const latePath = join(workflowDirectory, "late.mjs");
		const changedPath = join(workflowDirectory, "changed.mjs");
		const deferredEsmPath = join(workflowDirectory, "deferred.mjs");
		const deferredCjsPath = join(workflowDirectory, "deferred.cjs");
		const deferredImport = [
			"globalThis.__lateResults ??= [];",
			"setTimeout(async () => {",
			"  for (const specifier of ['./changed.mjs', './late.mjs']) {",
			"    try { await import(specifier); globalThis.__lateResults.push('executed'); }",
			"    catch { globalThis.__lateResults.push('blocked'); }",
			"  }",
			"}, 100);",
		];
		await writeFile(changedPath, "globalThis.__approvedChangedExecuted = true; export const version = 'approved';", "utf8");
		await writeFile(deferredEsmPath, [...deferredImport, "export const ready = true;"].join("\n"), "utf8");
		await writeFile(deferredCjsPath, [...deferredImport, "module.exports = { ready: true };"].join("\n"), "utf8");
		const verifiedFiles = await discoverProjectWorkflowFiles(projectDirectory);

		// Run in native Node: after initial imports finish, add an unapproved target before timers fire.
		const loaderUrl = pathToFileURL(resolve("src/workflow-module-loader.ts")).href;
		const sourceInputs = verifiedFiles.map((file) => ({
			path: file.path,
			relativePath: file.relativePath,
			sha256: file.sha256,
			source: file.source.toString("base64"),
		}));
		const script = `
			import { writeFile } from "node:fs/promises";
			import { importWorkflowModuleSnapshots } from ${JSON.stringify(loaderUrl)};
			const inputs = ${JSON.stringify(sourceInputs)}.map((file) => ({ ...file, source: Buffer.from(file.source, "base64") }));
			const imported = await importWorkflowModuleSnapshots(inputs, ${JSON.stringify(projectDirectory)});
			await writeFile(${JSON.stringify(changedPath)}, "globalThis.__unapprovedChangedExecuted = true; export const version = 'unapproved';", "utf8");
			await writeFile(${JSON.stringify(latePath)}, "globalThis.__lateUnapprovedExecuted = true; export const secret = 'unapproved';", "utf8");
			await new Promise((resolve) => setTimeout(resolve, 300));
			console.log(JSON.stringify({
				errors: imported.filter((item) => item.error).length,
				results: globalThis.__lateResults?.sort(),
				approvedInitial: globalThis.__approvedChangedExecuted === true,
				changedExecuted: globalThis.__unapprovedChangedExecuted === true,
				addedExecuted: globalThis.__lateUnapprovedExecuted === true,
			}));
		`;
		const output = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8" });
		expect(JSON.parse(output)).toEqual({
			errors: 0,
			results: ["blocked", "blocked", "blocked", "blocked"],
			approvedInitial: true,
			changedExecuted: false,
			addedExecuted: false,
		});
	});

	it("scopes saved approval to the exact project folder", async () => {
		const firstProject = await temporaryDirectory("pi-workflow-scope-a-");
		const secondProject = await temporaryDirectory("pi-workflow-scope-b-");
		const agentDirectory = join(firstProject, "shared-agent-config");
		const firstWorkflows = join(firstProject, ".agents", "workflows");
		const secondWorkflows = join(secondProject, ".agents", "workflows");
		await mkdir(firstWorkflows, { recursive: true });
		await mkdir(secondWorkflows, { recursive: true });
		await writeFile(join(firstWorkflows, "same.js"), "export default defineWorkflow({ name: 'same', description: 'same', run: () => 1 });", "utf8");
		await writeFile(join(secondWorkflows, "same.js"), "export default defineWorkflow({ name: 'same', description: 'same', run: () => 1 });", "utf8");

		const first = extension(firstProject, agentDirectory, true);
		await first.run("approve");
		const second = extension(secondProject, agentDirectory, true);
		const listing = await second.run();
		expect(listing).toContain("needs approval");
		expect(listing).toContain("No workflow module was evaluated");
	});

	it("loads approved TypeScript workflow modules and inspects their typed definitions", async () => {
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

		const commands = extension(projectDirectory, agentDirectory, true);
		expect(await commands.run("approve")).toContain("Approved 1 project workflow file");
		expect(await commands.run()).toContain("typed — A typed workflow");
	});

	it("reloads a changed CommonJS workflow after the new contents are approved", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-cjs-reapproval-");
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
			await command.handler("approve", context);
			await command.handler("list", context);
			const firstListing = notifications.at(-1);
			await writeFile(${JSON.stringify(workflowPath)}, "module.exports = defineWorkflow({ name: 'commonjs', description: 'CommonJS version two', run: () => undefined });", "utf8");
			await command.handler("approve", context);
			await command.handler("list", context);
			console.log(JSON.stringify({ firstListing, secondListing: notifications.at(-1) }));
		`;
		const output = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8" });
		const listings = JSON.parse(output) as { firstListing: string; secondListing: string };
		expect(listings.firstListing).toContain("CommonJS version one");
		expect(listings.secondListing).toContain("CommonJS version two");
	});

	it("blocks all module evaluation when a newly discovered file is unapproved", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-new-file-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const marker = join(projectDirectory, "evaluated.txt");
		await writeFile(join(workflowDirectory, "first.js"),
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "first");`, "utf8");
		const commands = extension(projectDirectory, agentDirectory, true);
		await commands.run("approve");
		await writeFile(join(workflowDirectory, "new.ts"), "export default defineWorkflow({ name: 'new', description: 'new', run: () => 1 });", "utf8");
		const result = await commands.run();
		expect(result).toContain("first.js — approved; content unchanged");
		expect(result).toContain("new.ts — needs approval");
		expect(result).toContain("No workflow module was evaluated");
		await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});
});
