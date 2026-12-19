import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { defineWorkflow, getProjectWorkflowCompletions, getWorkflowGuidePath, handleProjectWorkflows } from "../src/workflows/index.ts";
import { discoverProjectWorkflowFiles } from "../packages/agent-workflows/src/project-workflows.ts";
import type { WorkflowBackend } from "@ghita-m/agent-workflows";
import { runAvailableWorkflow } from "../src/workflows/execution.ts";

/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion, typescript/no-unsafe-type-assertion */
const temporaryDirectories: Array<string> = [];
const priorAgentDirectory = process.env.PI_CODING_AGENT_DIR;

async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);

	return directory;
}

function extension(projectDirectory: string, agentDirectory: string, confirmed = false) {
	process.env.PI_CODING_AGENT_DIR = agentDirectory;
	const notifications: Array<string> = [];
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

	return {
		async run(args = "list") {
			const result = await handleProjectWorkflows(args, context);
			notifications.push(result);

			return result;
		},
		confirmations,
	};
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));

	if (priorAgentDirectory === undefined) {delete process.env.PI_CODING_AGENT_DIR;}
	else {process.env.PI_CODING_AGENT_DIR = priorAgentDirectory;}
});


describe("project-local workflow discovery and approval", () => {
	it("completes workflow subcommands under /agents", () => {
		expect(getProjectWorkflowCompletions("workflows ")?.map((item) => item.label)).toEqual(["list", "approve", "block", "reset", "run", "help"]);
		expect(getProjectWorkflowCompletions("workflows app")?.map((item) => item.value)).toEqual(["workflows approve"]);
	});

	it("points workflow help at the extension authoring guide", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-help-");
		const agentDirectory = join(projectDirectory, "agent");
		const commands = extension(projectDirectory, agentDirectory);
		const result = await commands.run("help");

		expect(result).toContain(getWorkflowGuidePath());
		expect(await readFile(getWorkflowGuidePath(), "utf8")).toContain("`args` is passed as the `input` parameter");
	});

	it("lists installed global workflows without requiring project approval", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-global-list-");
		const agentDirectory = await temporaryDirectory("pi-workflow-global-agent-");
		const globalDirectory = join(agentDirectory, "workflows", "durable-subagents-pi-extension");
		await mkdir(globalDirectory, { recursive: true });
		await writeFile(join(globalDirectory, "available.js"), "export default defineWorkflow({ name: 'available', description: 'A global workflow', run: () => 'available' });", "utf8");

		const commands = extension(projectDirectory, agentDirectory);
		const listing = await commands.run();
		expect(listing).toContain("Trust state: untrusted");
		expect(listing).toContain("Available user-global workflows:");
		expect(listing).toContain("available — A global workflow");
	});

	it("uses approved local definitions first and falls back to global definitions without changing trust", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-global-precedence-");
		const agentDirectory = await temporaryDirectory("pi-workflow-global-agent-");
		const globalDirectory = join(agentDirectory, "workflows");
		const localDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(join(globalDirectory, "durable-subagents-pi-extension"), { recursive: true });
		await mkdir(localDirectory, { recursive: true });
		await writeFile(join(globalDirectory, "durable-subagents-pi-extension", "shared.js"), "export default defineWorkflow({ name: 'shared', description: 'Global version', run: () => 'global' });", "utf8");
		await writeFile(join(localDirectory, "shared.js"), "export default defineWorkflow({ name: 'shared', description: 'Local version', run: () => 'local' });", "utf8");
		const backend: WorkflowBackend = { async start() {return { async waitForReport() {return null;}, async cancel() {} };} };

		const run = () => runAvailableWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			globalWorkflowDirectory: globalDirectory,
			host: { backend },
			workflowName: "shared",
		});

		const untrusted = await run();
		expect(untrusted.result).toBe("global");
		await expect(readFile(join(agentDirectory, "project-workflow-trust.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

		await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({ version: 1, projects: { [projectDirectory]: "trusted" } }), "utf8");
		expect((await run()).result).toBe("local");

		await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({ version: 1, projects: { [projectDirectory]: "blocked" } }), "utf8");
		expect((await run()).result).toBe("global");
		const trust = JSON.parse(await readFile(join(agentDirectory, "project-workflow-trust.json"), "utf8"));
		expect(trust.projects[projectDirectory]).toBe("blocked");
	});

	it("falls back to a global workflow when unrelated trusted local modules fail and rejects ambiguous local names", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-global-load-errors-");
		const agentDirectory = await temporaryDirectory("pi-workflow-global-agent-");
		const globalDirectory = join(agentDirectory, "workflows", "durable-subagents-pi-extension");
		const localDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(globalDirectory, { recursive: true });
		await mkdir(localDirectory, { recursive: true });
		await writeFile(join(globalDirectory, "shared.js"), "export default defineWorkflow({ name: 'shared', description: 'Global version', run: () => 'global' });", "utf8");
		await writeFile(join(localDirectory, "unrelated-broken.js"), "export default defineWorkflow({ name: 'broken',", "utf8");
		await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({ version: 1, projects: { [projectDirectory]: "trusted" } }), "utf8");
		const backend: WorkflowBackend = { async start() {return { async waitForReport() {return null;}, async cancel() {} };} };

		const run = () => runAvailableWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			globalWorkflowDirectory: join(agentDirectory, "workflows"),
			host: { backend },
			workflowName: "shared",
		});

		expect((await run()).result).toBe("global");

		await writeFile(join(localDirectory, "shared.js"), "export default defineWorkflow({ name: 'shared', description: 'Local version', run: () => 'local' });", "utf8");
		expect((await run()).result).toBe("local");

		await writeFile(join(localDirectory, "duplicate.js"), "export default defineWorkflow({ name: 'shared', description: 'Duplicate local version', run: () => 'ambiguous' });", "utf8");
		expect((await run()).result).toBe("global");
	});

	it("rejects pre-aborted runs before loading local or user-global modules", async () => {
		const localProject = await temporaryDirectory("pi-workflow-abort-local-");
		const globalProject = await temporaryDirectory("pi-workflow-abort-global-");
		const agentDirectory = await temporaryDirectory("pi-workflow-abort-agent-");
		const globalDirectory = join(agentDirectory, "workflows", "durable-subagents-pi-extension");
		const localDirectory = join(localProject, ".agents", "workflows");
		const localMarker = join(localProject, "local-imported.txt");
		const globalMarker = join(globalProject, "global-imported.txt");
		await mkdir(globalDirectory, { recursive: true });
		await mkdir(localDirectory, { recursive: true });
		await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({ version: 1, projects: { [localProject]: "trusted" } }), "utf8");
		await writeFile(join(localDirectory, "local.js"), [
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(localMarker)}, "loaded");`,
			"export default defineWorkflow({ name: 'local-abort', description: 'Local workflow', run: () => 'local' });",
		].join("\n"), "utf8");
		await writeFile(join(globalDirectory, "global.js"), [
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(globalMarker)}, "loaded");`,
			"export default defineWorkflow({ name: 'global-abort', description: 'Global workflow', run: () => 'global' });",
		].join("\n"), "utf8");
		const backend: WorkflowBackend = { async start() {return { async waitForReport() {return null;}, async cancel() {} };} };
		const controller = new AbortController();
		controller.abort(new Error("cancel before workflow discovery"));

		const run = (cwd: string, workflowName: string) => runAvailableWorkflow({
			cwd,
			agentDirectory,
			globalWorkflowDirectory: join(agentDirectory, "workflows"),
			host: { backend },
			workflowName,
			signal: controller.signal,
		});

		await expect(run(localProject, "local-abort")).rejects.toMatchObject({ name: "AbortError", message: "cancel before workflow discovery" });
		await expect(readFile(localMarker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

		await expect(run(globalProject, "global-abort")).rejects.toMatchObject({ name: "AbortError", message: "cancel before workflow discovery" });
		await expect(readFile(globalMarker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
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

	it("requires folder trust, explains its scope, and persists trust without evaluating files", async () => {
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
		expect(initial).toContain("Trust state: untrusted");
		expect(initial).toContain("No workflow module was evaluated");
		await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		const declined = await denied.run("approve");
		expect(declined).toContain("trust was not changed");
		await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

		const approved = extension(projectDirectory, agentDirectory, true);
		const approvalResult = await approved.run("approve");
		expect(approvalResult).toContain("Trusted project workflow folder");
		expect(approved.confirmations[0]?.message).toContain(".agents/workflows/hello.js");
		expect(approved.confirmations[0]?.message).toContain("future supported scripts");
		expect(approved.confirmations[0]?.message).toContain("code they import");
		// Confirming persists folder trust but does not eagerly evaluate project code.
		await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		const approvalDocument = JSON.parse(await readFile(join(agentDirectory, "project-workflow-trust.json"), "utf8"));
		expect(approvalDocument.version).toBe(1);
		expect(approvalDocument.projects[projectDirectory]).toBe("trusted");

		const listing = await approved.run();
		expect(listing).toContain("Trust state: trusted");
		expect(listing).toContain("Available trusted workflow definitions");
		expect(listing).toContain("hello — A greeting workflow");
		expect(await readFile(marker, "utf8")).toBe("evaluated");

		// Changed contents remain trusted; listing loads the new bytes without another confirmation.
		await writeFile(marker, "before-change", "utf8");
		await writeFile(modulePath, `${await readFile(modulePath, "utf8")}\n// changed\n`, "utf8");
		const changedListing = await approved.run();
		expect(changedListing).toContain("Available trusted workflow definitions");
		expect(await readFile(marker, "utf8")).toBe("evaluated");
	});

	it("blocks trusted workflow folders and resets them to untrusted", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-block-reset-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const marker = join(projectDirectory, "evaluated.txt");
		await writeFile(join(workflowDirectory, "hello.js"), [
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "evaluated");`,
			"export default defineWorkflow({ name: 'hello', description: 'hello', run: () => 'hello' });",
		].join("\n"), "utf8");

		const commands = extension(projectDirectory, agentDirectory, true);
		expect(await commands.run("approve")).toContain("Trusted project workflow folder");
		expect(await commands.run("block")).toContain("Blocked project workflow folder");

		const blockedListing = await commands.run();
		expect(blockedListing).toContain("Trust state: blocked");
		expect(blockedListing).toContain("No workflow module was evaluated");
		await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

		expect(await commands.run("reset")).toContain("Reset project workflow trust");
		const resetListing = await commands.run();
		expect(resetListing).toContain("Trust state: untrusted");
		expect(resetListing).toContain("No workflow module was evaluated");
		await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

		await commands.run("approve");
		const trustedListing = await commands.run();
		expect(trustedListing).toContain("Trust state: trusted");
		expect(await readFile(marker, "utf8")).toBe("evaluated");
	});

	it("can trust an empty workflow folder for future scripts", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-empty-folder-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const commands = extension(projectDirectory, agentDirectory, true);

		expect(await commands.run("approve")).toContain("Trusted project workflow folder");
		expect(await commands.run()).toContain("Trust state: trusted");
		await writeFile(join(workflowDirectory, "later.js"), "export default defineWorkflow({ name: 'later', description: 'later', run: () => 1 });", "utf8");
		expect(await commands.run()).toContain("later — later");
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
		const loaderUrl = pathToFileURL(resolve("packages/agent-workflows/src/module-loader.ts")).href;

		const sourceInputs = verifiedFiles.map((file) => ({
			path: file.path,
			relativePath: file.relativePath,
			sha256: file.sha256,
			source: Buffer.from(file.source).toString("base64"),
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

	it("keeps deferred ESM and CommonJS imports behind the per-run snapshot gate", async () => {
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
		const loaderUrl = pathToFileURL(resolve("packages/agent-workflows/src/module-loader.ts")).href;

		const sourceInputs = verifiedFiles.map((file) => ({
			path: file.path,
			relativePath: file.relativePath,
			sha256: file.sha256,
			source: Buffer.from(file.source).toString("base64"),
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

	it("keeps deferred CJS imports in the old run snapshot and binds a fresh run to updated helpers", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-commonjs-snapshot-race-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		await mkdir(agentDirectory, { recursive: true });
		const helperPath = join(workflowDirectory, "helper.cjs");
		await writeFile(join(workflowDirectory, "deferred.cjs"), [
			"const { createRequire } = require('node:module');",
			"const requireWorkflow = createRequire(__filename);",
			"let releaseTopLevel;",
			"const topLevelGate = new Promise((resolve) => { releaseTopLevel = resolve; });",
			"globalThis.__releaseTopLevelCjs = () => releaseTopLevel();",
			"globalThis.__topLevelCjsResult = topLevelGate.then(() => {",
			"  try { return { status: 'loaded', value: requireWorkflow('./helper.cjs') }; }",
			"  catch { return { status: 'blocked' }; }",
			"});",
			"exports.workflow = defineWorkflow({",
			"  name: 'snapshot-race',",
			"  description: 'Pin deferred CJS imports to this run.',",
			"  async run(input) {",
			"    if (!input?.defer) { return requireWorkflow('./helper.cjs'); }",
			"    let release;",
			"    const gate = new Promise((resolve) => { release = resolve; });",
			"    globalThis.__releaseDeferredCjs = () => release();",
			"    globalThis.__deferredCjsResult = gate.then(() => {",
			"      try { return { status: 'loaded', value: requireWorkflow('./helper.cjs') }; }",
			"      catch { return { status: 'blocked' }; }",
			"    });",
			"    return 'run-started';",
			"  },",
			"});",
		].join(String.fromCharCode(10)), "utf8");
		await writeFile(helperPath, "globalThis.__workflowHelperVersions ??= []; globalThis.__workflowHelperVersions.push('old'); module.exports = 'old';", "utf8");
		await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({
			version: 1,
			projects: { [projectDirectory]: "trusted" },
		}), "utf8");

		const script = `
			import { writeFile } from "node:fs/promises";
			import { createWorkflowManager } from "@ghita-m/agent-workflows";
			const manager = createWorkflowManager({
				projectDirectory: ${JSON.stringify(projectDirectory)},
				approvalDirectory: ${JSON.stringify(agentDirectory)},
				confirm: async () => true,
				backend: { async start() { throw new Error('Unexpected backend call.'); } },
			});
			const oldRun = await manager.run("snapshot-race", { defer: true });
			const releaseOldImport = globalThis.__releaseDeferredCjs;
			const oldDeferredResult = globalThis.__deferredCjsResult;
			const releaseOldTopLevelImport = globalThis.__releaseTopLevelCjs;
			const oldTopLevelResult = globalThis.__topLevelCjsResult;
			await writeFile(${JSON.stringify(helperPath)}, "globalThis.__workflowHelperVersions.push('new'); module.exports = 'new';", "utf8");
			const newerListing = await manager.list();
			releaseOldImport();
			releaseOldTopLevelImport();
			const oldImportResult = await oldDeferredResult;
			const oldTopLevelImportResult = await oldTopLevelResult;
			const freshRun = await manager.run("snapshot-race");
			console.log(JSON.stringify({
				oldRun: oldRun.result,
				newerListing: newerListing.workflows.map(({ name }) => name),
				oldImportResult,
				oldTopLevelImportResult,
				freshRun: freshRun.result,
				helperVersions: globalThis.__workflowHelperVersions,
			}));
		`;

		const output = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8" });
		expect(JSON.parse(output)).toEqual({
			oldRun: "run-started",
			newerListing: ["snapshot-race"],
			oldImportResult: { status: "blocked" },
			oldTopLevelImportResult: { status: "blocked" },
			freshRun: "new",
			helperVersions: ["old", "new", "new"],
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
		expect(listing).toContain("Trust state: untrusted");
		expect(listing).toContain("No workflow module was evaluated");
	});

	it("loads trusted TypeScript workflow modules and inspects their typed definitions", async () => {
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
		expect(await commands.run("approve")).toContain("Trusted project workflow folder");
		expect(await commands.run()).toContain("typed — A typed workflow");
	});

	it("reloads changed CommonJS workflow contents without asking for approval again", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-cjs-reapproval-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const workflowPath = join(workflowDirectory, "commonjs.cjs");
		await writeFile(workflowPath, "module.exports = defineWorkflow({ name: 'commonjs', description: 'CommonJS version one', run: () => undefined });", "utf8");

		const extensionUrl = pathToFileURL(resolve("src/workflows/project-workflows.ts")).href;

		const script = `
			import { writeFile } from "node:fs/promises";
			import { handleProjectWorkflows } from ${JSON.stringify(extensionUrl)};
			process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(agentDirectory)};
			const notifications = [];
			const context = {
				cwd: ${JSON.stringify(projectDirectory)},
				hasUI: true,
				ui: { confirm: async () => true, notify: (message) => notifications.push(message) },
			};
			notifications.push(await handleProjectWorkflows("approve", context));
			notifications.push(await handleProjectWorkflows("list", context));
			const firstListing = notifications.at(-1);
			await writeFile(${JSON.stringify(workflowPath)}, "module.exports = defineWorkflow({ name: 'commonjs', description: 'CommonJS version two', run: () => undefined });", "utf8");
			notifications.push(await handleProjectWorkflows("list", context));
			console.log(JSON.stringify({ firstListing, secondListing: notifications.at(-1) }));
		`;

		const output = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8" });
		const listings = JSON.parse(output) as { firstListing: string; secondListing: string };
		expect(listings.firstListing).toContain("CommonJS version one");
		expect(listings.secondListing).toContain("CommonJS version two");
	});

	it("loads newly added workflow files under persistent folder trust", async () => {
		const projectDirectory = await temporaryDirectory("pi-workflow-new-file-");
		const agentDirectory = join(projectDirectory, "agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		const firstMarker = join(projectDirectory, "first-evaluated.txt");
		const newMarker = join(projectDirectory, "new-evaluated.txt");
		await writeFile(join(workflowDirectory, "first.js"),
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(firstMarker)}, "first");`, "utf8");
		const commands = extension(projectDirectory, agentDirectory, true);
		await commands.run("approve");
		await writeFile(join(workflowDirectory, "new.js"), [
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(newMarker)}, "new");`,
			"export default defineWorkflow({ name: 'new', description: 'new', run: () => 1 });",
		].join("\n"), "utf8");

		const result = await commands.run();
		expect(result).toContain("Trust state: trusted");
		expect(result).toContain("new — new");
		expect(await readFile(firstMarker, "utf8")).toBe("first");
		expect(await readFile(newMarker, "utf8")).toBe("new");
	});
});
