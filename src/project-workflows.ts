import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { importWorkflowModuleSnapshots, type WorkflowSourceFile } from "./workflow-module-loader.ts";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const APPROVALS_FILENAME = "project-workflow-approvals.json";
const APPROVALS_SCHEMA_VERSION = 1;
const WORKFLOW_BRAND = Symbol.for("pi-durable-subagents.workflow-definition");
const WORKFLOW_FILE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);

export interface WorkflowAgentOptions {
	name: string;
	presetId: string;
}

export interface WorkflowContext {
	/** The signal for this workflow invocation. */
	signal: AbortSignal;
	/** Show a transient phase update in Pi's UI; this is not added to session history or model context. */
	phase(message: string): void;
	/** Show a transient log update in Pi's UI; this is not added to session history or model context. */
	log(message: string): void;
	/** Run a named managed agent and return the report produced by this request. */
	agent(prompt: string, options: WorkflowAgentOptions): Promise<string>;
	/** Run calls concurrently; ordinary per-call failures are returned as null. */
	parallel<T>(calls: readonly (() => T | Promise<T>)[]): Promise<Array<T | null>>;
}

export interface WorkflowDefinition<TInput = unknown, TResult = unknown> {
	name: string;
	description: string;
	run: (input: TInput | undefined, context: WorkflowContext) => TResult | Promise<TResult>;
}

export type ProjectWorkflowRunHandler = (args: string, context: ExtensionContext) => Promise<string>;

/** Define a named project-local workflow. Definitions are inspected before an explicit run. */
export function defineWorkflow<TInput = unknown, TResult = unknown>(
	definition: WorkflowDefinition<TInput, TResult>,
): WorkflowDefinition<TInput, TResult> {
	if (definition === null || typeof definition !== "object") {
		throw new TypeError("defineWorkflow expects an object.");
	}
	if (typeof definition.name !== "string" || definition.name.trim() === "") {
		throw new TypeError("A workflow name is required.");
	}
	if (typeof definition.description !== "string" || definition.description.trim() === "") {
		throw new TypeError("A workflow description is required.");
	}
	if (typeof definition.run !== "function") {
		throw new TypeError("A workflow run function is required.");
	}
	return Object.freeze({ ...definition, [WORKFLOW_BRAND]: true }) as WorkflowDefinition<TInput, TResult>;
}

declare global {
	// Pi installs this function before loading approved project workflow modules.
	// eslint-disable-next-line no-var
	var defineWorkflow: typeof import("./project-workflows.ts").defineWorkflow;
}

interface DiscoveredWorkflowFile extends WorkflowSourceFile {}

interface ApprovalStore {
	version: typeof APPROVALS_SCHEMA_VERSION;
	projects: Record<string, Record<string, string>>;
}

interface WorkflowListEntry {
	file: string;
	name: string;
	description: string;
}

function hash(content: Uint8Array): string {
	return createHash("sha256").update(content).digest("hex");
}

async function assertWorkflowPath(path: string, projectDirectory: string, expected: "directory" | "file"): Promise<void> {
	const workflowDirectory = join(projectDirectory, ".agents", "workflows");
	const absolutePath = resolve(path);
	const relativePath = relative(projectDirectory, absolutePath);
	if (!isInside(workflowDirectory, absolutePath) || relativePath === "") {
		throw new Error(`Workflow path escaped its project directory: ${path}`);
	}
	const components = relativePath.split(sep).filter(Boolean);
	let current = projectDirectory;
	for (let index = 0; index < components.length; index++) {
		current = join(current, components[index]!);
		const stat = await lstat(current);
		if (stat.isSymbolicLink()) throw new Error(`Refusing symlinked workflow path: ${current}`);
		const isLast = index === components.length - 1;
		if (isLast && expected === "file" && !stat.isFile()) throw new Error(`Workflow path is no longer a regular file: ${current}`);
		if ((isLast && expected === "directory") || !isLast) {
			if (!stat.isDirectory()) throw new Error(`Workflow path is no longer a directory: ${current}`);
		}
	}
}

function sameFile(left: Awaited<ReturnType<typeof lstat>>, right: Awaited<ReturnType<typeof lstat>>): boolean {
	return BigInt(left.dev) === BigInt(right.dev) && BigInt(left.ino) === BigInt(right.ino) &&
		(BigInt(left.mode) & 0o170000n) === (BigInt(right.mode) & 0o170000n);
}

async function readWorkflowSource(path: string, projectDirectory: string, realWorkflowDirectory: string): Promise<Buffer> {
	await assertWorkflowPath(path, projectDirectory, "file");
	const before = await lstat(path);
	const noFollow = constants.O_NOFOLLOW ?? 0;
	const handle = await open(path, constants.O_RDONLY | noFollow);
	try {
		const opened = await handle.stat();
		if (!opened.isFile() || !sameFile(before, opened)) throw new Error(`Workflow file changed while opening: ${path}`);
		const source = await handle.readFile();
		const after = await lstat(path);
		const realPath = await realpath(path);
		if (!sameFile(opened, after) || after.isSymbolicLink() || !isInside(realWorkflowDirectory, realPath)) {
			throw new Error(`Workflow file changed while reading: ${path}`);
		}
		await assertWorkflowPath(path, projectDirectory, "file");
		return source;
	} finally {
		await handle.close();
	}
}

function isInside(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

/** Discover only regular JS/TS files, explicitly refusing symlinked roots, directories and files. */
export async function discoverProjectWorkflowFiles(cwd: string): Promise<DiscoveredWorkflowFile[]> {
	const projectDirectory = resolve(cwd);
	const agentsDirectory = join(projectDirectory, ".agents");
	const workflowDirectory = join(agentsDirectory, "workflows");
	let agentsStat;
	try {
		agentsStat = await lstat(agentsDirectory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	if (!agentsStat.isDirectory() || agentsStat.isSymbolicLink()) return [];

	let workflowStat;
	try {
		workflowStat = await lstat(workflowDirectory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	if (!workflowStat.isDirectory() || workflowStat.isSymbolicLink()) return [];

	const realWorkflowDirectory = await realpath(workflowDirectory);
	const files: DiscoveredWorkflowFile[] = [];
	async function visit(directory: string): Promise<void> {
		await assertWorkflowPath(directory, projectDirectory, "directory");
		const currentRealDirectory = await realpath(directory);
		if (!isInside(realWorkflowDirectory, currentRealDirectory)) return;
		const entries = await readdir(directory, { withFileTypes: true });
		entries.sort((left, right) => left.name.localeCompare(right.name));
		for (const entry of entries) {
			const absolutePath = join(directory, entry.name);
			const stat = await lstat(absolutePath);
			if (stat.isSymbolicLink()) continue;
			if (stat.isDirectory()) {
				const realDirectory = await realpath(absolutePath);
				if (isInside(realWorkflowDirectory, realDirectory)) await visit(absolutePath);
				continue;
			}
			const fileExtension = extension(absolutePath);
			if (!stat.isFile() || !WORKFLOW_FILE_EXTENSIONS.has(fileExtension) || /\.d\.(?:ts|mts|cts)$/i.test(absolutePath)) continue;
			const content = await readWorkflowSource(absolutePath, projectDirectory, realWorkflowDirectory);
			files.push({
				path: absolutePath,
				relativePath: relative(projectDirectory, absolutePath).split(sep).join("/"),
				sha256: hash(content),
				source: content,
			});
		}
	}
	await visit(workflowDirectory);
	return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

function extension(path: string): string {
	const dot = path.lastIndexOf(".");
	return dot < 0 ? "" : path.slice(dot).toLowerCase();
}

function parseApprovalStore(value: unknown): ApprovalStore {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Project workflow approval file has an invalid format.");
	}
	const record = value as Record<string, unknown>;
	if (record.version !== APPROVALS_SCHEMA_VERSION || record.projects === null || typeof record.projects !== "object" || Array.isArray(record.projects)) {
		throw new Error("Project workflow approval file has an unsupported format.");
	}
	const projects: ApprovalStore["projects"] = {};
	for (const [projectPath, rawFiles] of Object.entries(record.projects as Record<string, unknown>)) {
		if (rawFiles === null || typeof rawFiles !== "object" || Array.isArray(rawFiles)) {
			throw new Error("Project workflow approval file has an invalid project entry.");
		}
		const files: Record<string, string> = {};
		for (const [file, digest] of Object.entries(rawFiles as Record<string, unknown>)) {
			if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
				throw new Error("Project workflow approval file has an invalid content hash.");
			}
			files[file] = digest;
		}
		projects[projectPath] = files;
	}
	return { version: APPROVALS_SCHEMA_VERSION, projects };
}

async function readApprovalStore(agentDirectory: string): Promise<ApprovalStore> {
	try {
		return parseApprovalStore(JSON.parse(await readFile(join(agentDirectory, APPROVALS_FILENAME), "utf8")) as unknown);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { version: APPROVALS_SCHEMA_VERSION, projects: {} };
		}
		throw error;
	}
}

async function writeApprovalStore(agentDirectory: string, store: ApprovalStore): Promise<void> {
	await mkdir(agentDirectory, { recursive: true, mode: 0o700 });
	const destination = join(agentDirectory, APPROVALS_FILENAME);
	const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
		await rename(temporary, destination);
	} finally {
		await unlink(temporary).catch(() => undefined);
	}
}

function isApproved(file: DiscoveredWorkflowFile, approvals: Record<string, string>): boolean {
	return approvals[file.relativePath] === file.sha256;
}

function formatFileSet(files: readonly DiscoveredWorkflowFile[], approvals: Record<string, string>): string[] {
	return files.map((file) => {
		const state = isApproved(file, approvals) ? "approved; content unchanged" : "needs approval (new or changed)";
		return `  ${file.relativePath} — ${state} [sha256:${file.sha256.slice(0, 12)}]`;
	});
}

function listDefinitions(namespace: Record<string, unknown>, file: string): WorkflowListEntry[] {
	const definitions: WorkflowListEntry[] = [];
	for (const value of Object.values(namespace)) {
		if (value === null || typeof value !== "object" || (value as Record<PropertyKey, unknown>)[WORKFLOW_BRAND] !== true) continue;
		const definition = value as WorkflowDefinition;
		definitions.push({ file, name: definition.name, description: definition.description.trim() });
	}
	return definitions;
}

async function loadApprovedDefinitions(
	files: readonly DiscoveredWorkflowFile[],
	projectDirectory: string,
): Promise<{ definitions: WorkflowListEntry[]; errors: string[] }> {
	const definitions: WorkflowListEntry[] = [];
	const errors: string[] = [];
	const names = new Set<string>();
	(globalThis as typeof globalThis & { defineWorkflow?: typeof defineWorkflow }).defineWorkflow = defineWorkflow;
	const imported = await importWorkflowModuleSnapshots(files, projectDirectory);
	for (const module of imported) {
		if (module.error !== undefined) {
			errors.push(`${module.file}: ${module.error}`);
			continue;
		}
		for (const definition of listDefinitions(module.namespace ?? {}, module.file)) {
			if (names.has(definition.name)) {
				errors.push(`${module.file}: duplicate workflow name "${definition.name}"`);
				continue;
			}
			names.add(definition.name);
			definitions.push(definition);
		}
	}
	return { definitions: definitions.sort((left, right) => left.name.localeCompare(right.name)), errors };
}

function projectPath(cwd: string): string {
	return resolve(cwd);
}

export interface LoadedProjectWorkflow {
	definition: WorkflowDefinition;
	workflowHash: string;
}

/** Load definitions for execution only after every current workflow file has exact-content approval. */
export async function loadApprovedProjectWorkflowEntries(
	cwd: string,
	agentDirectory: string,
): Promise<LoadedProjectWorkflow[]> {
	const directory = projectPath(cwd);
	const files = await discoverProjectWorkflowFiles(directory);
	if (files.length === 0) return [];

	const approvals = (await readApprovalStore(agentDirectory)).projects[directory] ?? {};
	const unapproved = files.filter((file) => !isApproved(file, approvals));
	if (unapproved.length > 0) {
		throw new Error(`Project workflow files need approval: ${unapproved.map((file) => file.relativePath).join(", ")}. Run /workflows approve to review the complete file set.`);
	}

	(globalThis as typeof globalThis & { defineWorkflow?: typeof defineWorkflow }).defineWorkflow = defineWorkflow;
	const imported = await importWorkflowModuleSnapshots(files, directory);
	const fileHashes = new Map(files.map((file) => [file.relativePath, file.sha256]));
	const definitions: LoadedProjectWorkflow[] = [];
	const errors: string[] = [];
	const names = new Set<string>();
	for (const module of imported) {
		if (module.error !== undefined) {
			errors.push(`${module.file}: ${module.error}`);
			continue;
		}
		for (const value of Object.values(module.namespace ?? {})) {
			if (value === null || typeof value !== "object" || (value as Record<PropertyKey, unknown>)[WORKFLOW_BRAND] !== true) continue;
			const definition = value as WorkflowDefinition;
			if (names.has(definition.name)) {
				errors.push(`${module.file}: duplicate workflow name "${definition.name}"`);
				continue;
			}
			names.add(definition.name);
			const workflowHash = fileHashes.get(module.file);
			if (workflowHash === undefined) {
				errors.push(`${module.file}: no approved content hash was found`);
				continue;
			}
			definitions.push({ definition, workflowHash });
		}
	}
	if (errors.length > 0) throw new Error(`Could not load approved project workflows:\n${errors.join("\n")}`);
	return definitions.sort((left, right) => left.definition.name.localeCompare(right.definition.name));
}

export async function loadApprovedProjectWorkflowDefinitions(
	cwd: string,
	agentDirectory: string,
): Promise<WorkflowDefinition[]> {
	return (await loadApprovedProjectWorkflowEntries(cwd, agentDirectory)).map(({ definition }) => definition);
}

export async function loadApprovedProjectWorkflow(
	cwd: string,
	agentDirectory: string,
	workflowName: string,
): Promise<LoadedProjectWorkflow> {
	const workflow = (await loadApprovedProjectWorkflowEntries(cwd, agentDirectory))
		.find(({ definition }) => definition.name === workflowName);
	if (workflow === undefined) {
		throw new Error(`No approved project workflow named "${workflowName}" was found. Run /workflows list to inspect available workflows.`);
	}
	return workflow;
}

async function inspectWorkflows(cwd: string, agentDirectory: string): Promise<string> {
	const directory = projectPath(cwd);
	const files = await discoverProjectWorkflowFiles(directory);
	if (files.length === 0) return `No JavaScript or TypeScript workflow files found under ${join(directory, ".agents", "workflows")}.`;

	const store = await readApprovalStore(agentDirectory);
	const approvals = store.projects[directory] ?? {};
	const allApproved = files.every((file) => isApproved(file, approvals));
	const lines = [
		`Project workflow files in ${directory}:`,
		...formatFileSet(files, approvals),
	];
	if (!allApproved) {
		lines.push(
			"",
			"No workflow module was evaluated. Run /workflows approve to review and approve this complete file set.",
			"Approval permits evaluation of each listed module and execution of code it imports; project workflow code is not sandboxed.",
		);
		return lines.join("\n");
	}

	// The full current file set has an exact-content approval before any module is evaluated.
	(globalThis as typeof globalThis & { defineWorkflow?: typeof defineWorkflow }).defineWorkflow = defineWorkflow;
	const loaded = await loadApprovedDefinitions(files, directory);
	lines.push("", "Available approved workflow definitions:");
	if (loaded.definitions.length === 0) lines.push("  (no defineWorkflow definitions found)");
	else {
		for (const definition of loaded.definitions) {
			lines.push(`  ${definition.name} — ${definition.description} (${definition.file})`);
		}
	}
	for (const error of loaded.errors) lines.push(`  Error: ${error}`);
	return lines.join("\n");
}

async function approveWorkflows(context: ExtensionContext, agentDirectory: string): Promise<string> {
	const directory = projectPath(context.cwd);
	const files = await discoverProjectWorkflowFiles(directory);
	if (files.length === 0) return `No JavaScript or TypeScript workflow files found under ${join(directory, ".agents", "workflows")}.`;
	if (!context.hasUI) return "Workflow approval requires an interactive confirmation. Run /workflows approve in Pi with UI enabled.";

	const store = await readApprovalStore(agentDirectory);
	const previous = store.projects[directory] ?? {};
	const message = [
		`Review the complete workflow file set in ${directory}:`,
		...formatFileSet(files, previous),
		"",
		"Approving permits the extension to evaluate these modules and execute any code they import. This code is not sandboxed.",
		"Only approve files and imports you trust.",
	].join("\n");
	const confirmed = await context.ui.confirm("Approve project workflows?", message);
	if (!confirmed) return "Project workflow approval was not changed.";

	// Do not persist consent for bytes or paths other than the exact set shown in the confirmation.
	const latest = await discoverProjectWorkflowFiles(directory);
	if (JSON.stringify(latest.map(({ relativePath, sha256 }) => [relativePath, sha256])) !==
		JSON.stringify(files.map(({ relativePath, sha256 }) => [relativePath, sha256]))) {
		return "Workflow files changed while confirmation was open. Nothing was approved; run /workflows to review the current file set.";
	}
	const approvals: Record<string, string> = {};
	for (const file of latest) approvals[file.relativePath] = file.sha256;
	store.projects[directory] = approvals;
	await writeApprovalStore(agentDirectory, store);
	return `Approved ${latest.length} project workflow file${latest.length === 1 ? "" : "s"} for ${directory}. Use /workflows to inspect approved definitions.`;
}

export interface ProjectWorkflowLifecycleCommands {
	start(args: string, context: ExtensionContext): Promise<string>;
	runs(context: ExtensionContext): Promise<string>;
	status(runId: string, context: ExtensionContext): Promise<string>;
	cancel(runId: string, context: ExtensionContext): Promise<string>;
}

/** Register the isolated project-local workflow discovery/approval command. */
export function registerProjectWorkflows(
	pi: ExtensionAPI,
	runWorkflow?: ProjectWorkflowRunHandler,
	lifecycle?: ProjectWorkflowLifecycleCommands,
): void {
	(globalThis as typeof globalThis & { defineWorkflow?: typeof defineWorkflow }).defineWorkflow = defineWorkflow;
	pi.registerCommand("workflows", {
		description: "Discover, approve, inspect, and run project-local JavaScript/TypeScript workflows.",
		handler: async (args, context) => {
			try {
				const input = args.trim();
				const action = input === "" ? "list" : input.match(/^\S+/)?.[0] ?? "list";
				const tail = input.slice(action.length).trim();
				if (action === "run") {
					if (runWorkflow === undefined) throw new Error("Project workflow execution is unavailable.");
					context.ui.notify(await runWorkflow(tail, context), "info");
					return;
				}
				if (action === "start") {
					if (lifecycle === undefined) throw new Error("Asynchronous project workflow execution is unavailable.");
					context.ui.notify(await lifecycle.start(tail, context), "info");
					return;
				}
				if (action === "runs") {
					if (tail !== "") throw new Error("Usage: /workflows runs");
					if (lifecycle === undefined) throw new Error("Workflow run status is unavailable.");
					context.ui.notify(await lifecycle.runs(context), "info");
					return;
				}
				if (action === "status" || action === "cancel") {
					if (tail === "" || /\s/.test(tail)) throw new Error(`Usage: /workflows ${action} <run-id>`);
					if (lifecycle === undefined) throw new Error("Workflow run status is unavailable.");
					const message = action === "status"
						? await lifecycle.status(tail, context)
						: await lifecycle.cancel(tail, context);
					context.ui.notify(message, "info");
					return;
				}
				if ((action !== "list" && action !== "approve") || input !== action) {
					context.ui.notify("Usage: /workflows [list|approve|run <name> [JSON arguments]|start <name> [JSON arguments]|runs|status <run-id>|cancel <run-id>]", "error");
					return;
				}
				const agentDirectory = getAgentDir();
				const message = action === "approve"
					? await approveWorkflows(context, agentDirectory)
					: await inspectWorkflows(context.cwd, agentDirectory);
				context.ui.notify(message, "info");
			} catch (error) {
				context.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
