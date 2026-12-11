import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { importWorkflowModuleSnapshots } from './module-loader.ts';
import type { WorkflowSourceFile } from './module-loader.ts';
import { getAgentDir } from '@earendil-works/pi-coding-agent';

const WORKFLOW_TRUST_FILENAME = "project-workflow-trust.json";
const WORKFLOW_TRUST_SCHEMA_VERSION = 1;
const WORKFLOW_BRAND = Symbol.for("pi-durable-subagents.workflow-definition");
const WORKFLOW_FILE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);

interface ProjectWorkflowContext {
	cwd: string;
	hasUI: boolean;
	ui: {
		notify(message: string, level?: "info" | "warning" | "error"): void;
		confirm?(title: string, message: string): Promise<boolean>;
	};
}

export interface WorkflowAgentOptions {
	presetId: string;
	label?: string;
}

export interface WorkflowContext {
	/** The signal for the current workflow invocation. */
	signal: AbortSignal;
	/** Run one private preset-backed subagent and return its request-scoped report. */
	agent(prompt: string, options: WorkflowAgentOptions): Promise<string | null>;
	/** Run calls concurrently; ordinary per-call failures are returned as null. */
	parallel<T>(calls: ReadonlyArray<() => T | Promise<T>>): Promise<Array<T | null>>;
}

export interface WorkflowDefinition<TInput = unknown, TResult = unknown> {
	name: string;
	description: string;
	run: (input: TInput | undefined, context: WorkflowContext) => TResult | Promise<TResult>;
}

/** Define a named project-local workflow. Definitions are inspected, not run, by this extension. */
function isObject<T>(value: T): value is T & object {
	return value !== null && typeof value === "object";
}

function isString<T>(value: T): value is T & string {
	return typeof value === "string";
}

function isFunction<T>(value: T): boolean {
	const tag = Object.prototype.toString.call(value);

	return tag === "[object Function]" || tag === "[object AsyncFunction]" || tag === "[object GeneratorFunction]" || tag === "[object AsyncGeneratorFunction]";
}

function isWorkflowDefinition(value: unknown): value is WorkflowDefinition {
	if (!isObject(value)) {return false;}

	const brand = Object.getOwnPropertyDescriptor(value, WORKFLOW_BRAND);

	if (brand?.value !== true) {return false;}

	if (!("name" in value) || !isString(value.name)) {return false;}

	if (!("description" in value) || !isString(value.description)) {return false;}

	if (!("run" in value) || !isFunction(value.run)) {return false;}

	return true;
}

/**
 * Validate and freeze a project-local workflow definition.
 *
 * The branding added here lets the extension distinguish definitions created through this API from arbitrary exports.
 * The workflow's `run` function is stored but not invoked.
 *
 * @param definition Workflow name, description, and implementation.
 * @returns The validated, immutable workflow definition.
 * @throws {TypeError} If the definition is missing a non-empty name or description, or a run function.
 */
export function defineWorkflow<TInput = unknown, TResult = unknown>(
	definition: WorkflowDefinition<TInput, TResult>,
): WorkflowDefinition<TInput, TResult> {
	if (!isObject(definition)) {
		throw new TypeError("defineWorkflow expects an object.");
	}

	if (!("name" in definition) || !isString(definition.name) || definition.name.trim() === "") {
		throw new TypeError("A workflow name is required.");
	}

	if (!("description" in definition) || !isString(definition.description) || definition.description.trim() === "") {
		throw new TypeError("A workflow description is required.");
	}

	if (!("run" in definition) || !isFunction(definition.run)) {
		throw new TypeError("A workflow run function is required.");
	}

	// SAFETY: The object is validated above and only branded metadata is added.
	return Object.freeze({ ...definition, [WORKFLOW_BRAND]: true }) as WorkflowDefinition<TInput, TResult>;
}

type DefineWorkflow = typeof defineWorkflow;

declare global {
	// Pi installs this function before loading trusted project workflow modules.
	var defineWorkflow: DefineWorkflow;
}

type DiscoveredWorkflowFile = WorkflowSourceFile;

type ProjectWorkflowTrustState = "trusted" | "blocked";

interface WorkflowTrustStore {
	version: typeof WORKFLOW_TRUST_SCHEMA_VERSION;
	projects: Record<string, ProjectWorkflowTrustState>;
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
		current = join(current, components[index]);
		const stat = await lstat(current);

		if (stat.isSymbolicLink()) {throw new Error(`Refusing symlinked workflow path: ${current}`);}

		const isLast = index === components.length - 1;

		if (isLast && expected === "file" && !stat.isFile()) {throw new Error(`Workflow path is no longer a regular file: ${current}`);}

		if ((isLast && expected === "directory") || !isLast) {
			if (!stat.isDirectory()) {throw new Error(`Workflow path is no longer a directory: ${current}`);}
		}
	}
}

function sameFile(left: Awaited<ReturnType<typeof lstat>>, right: Awaited<ReturnType<typeof lstat>>): boolean {
	return BigInt(left.dev) === BigInt(right.dev) && BigInt(left.ino) === BigInt(right.ino) &&
		(BigInt(left.mode) & 0o17_0000n) === (BigInt(right.mode) & 0o17_0000n);
}

async function readWorkflowSource(path: string, projectDirectory: string, realWorkflowDirectory: string): Promise<Buffer> {
	await assertWorkflowPath(path, projectDirectory, "file");
	const before = await lstat(path);
	const noFollow = constants.O_NOFOLLOW ?? 0;
	const handle = await open(path, constants.O_RDONLY | noFollow);

	try {
		const opened = await handle.stat();

		if (!opened.isFile() || !sameFile(before, opened)) {throw new Error(`Workflow file changed while opening: ${path}`);}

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

/**
 * Discover regular JavaScript and TypeScript workflow files beneath `<cwd>/.agents/workflows`.
 *
 * Declaration files and unsupported extensions are skipped. Symlinked roots, directories, and files are not followed.
 * A missing workflow directory produces an empty list.
 *
 * @param cwd Project directory to search.
 * @returns Discovered source files with project-relative paths and content hashes.
 */
export async function discoverProjectWorkflowFiles(cwd: string): Promise<Array<DiscoveredWorkflowFile>> {
	const projectDirectory = resolve(cwd);
	const agentsDirectory = join(projectDirectory, ".agents");
	const workflowDirectory = join(agentsDirectory, "workflows");
	let agentsStat;

	try {
		agentsStat = await lstat(agentsDirectory);
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") {return [];}

		throw error;
	}

	if (!agentsStat.isDirectory() || agentsStat.isSymbolicLink()) {return [];}

	let workflowStat;

	try {
		workflowStat = await lstat(workflowDirectory);
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") {return [];}

		throw error;
	}

	if (!workflowStat.isDirectory() || workflowStat.isSymbolicLink()) {return [];}

	const realWorkflowDirectory = await realpath(workflowDirectory);
	const files: Array<DiscoveredWorkflowFile> = [];

	async function visit(directory: string): Promise<void> {
		await assertWorkflowPath(directory, projectDirectory, "directory");
		const currentRealDirectory = await realpath(directory);

		if (!isInside(realWorkflowDirectory, currentRealDirectory)) {return;}

		const entries = await readdir(directory, { withFileTypes: true });
		entries.sort((left, right) => left.name.localeCompare(right.name));

		for (const entry of entries) {
			const absolutePath = join(directory, entry.name);
			const stat = await lstat(absolutePath);

			if (stat.isSymbolicLink()) {continue;}

			if (stat.isDirectory()) {
				const realDirectory = await realpath(absolutePath);

				if (isInside(realWorkflowDirectory, realDirectory)) {await visit(absolutePath);}

				continue;
			}

			const fileExtension = extension(absolutePath);

			if (!stat.isFile() || !WORKFLOW_FILE_EXTENSIONS.has(fileExtension) || /\.d\.(?:ts|mts|cts)$/i.test(absolutePath)) {continue;}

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

function objectEntries<T extends object>(value: T): Array<[string, unknown]> {
	return Object.entries(value).map((entry) => {
		const entryValue: unknown = entry[1];

		return [entry[0], entryValue];
	});
}

function parseWorkflowTrustStore<T>(value: T): WorkflowTrustStore {
	if (!isObject(value) || Array.isArray(value)) {
		throw new Error("Project workflow trust file has an invalid format.");
	}

	const topEntries = objectEntries(value);
	const versionEntry = topEntries.find(([key]) => key === "version");
	const projectsEntry = topEntries.find(([key]) => key === "projects");

	if (versionEntry?.[1] !== WORKFLOW_TRUST_SCHEMA_VERSION || projectsEntry === undefined ||
		!isObject(projectsEntry[1]) || Array.isArray(projectsEntry[1])) {
		throw new Error("Project workflow trust file has an unsupported format.");
	}

	const projects: WorkflowTrustStore["projects"] = {};

	for (const [projectPath, state] of objectEntries(projectsEntry[1])) {
		if (state !== "trusted" && state !== "blocked") {
			throw new Error("Project workflow trust file has an invalid project state.");
		}

		projects[projectPath] = state;
	}

	return { version: WORKFLOW_TRUST_SCHEMA_VERSION, projects };
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
	return isObject(error) && "code" in error && isString(error.code);
}

async function readWorkflowTrustStore(agentDirectory: string): Promise<WorkflowTrustStore> {
	try {
		const text = await readFile(join(agentDirectory, WORKFLOW_TRUST_FILENAME), "utf8");
		const parsed: unknown = JSON.parse(text);

		return parseWorkflowTrustStore(parsed);
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") {
			return { version: WORKFLOW_TRUST_SCHEMA_VERSION, projects: {} };
		}

		throw error;
	}
}

async function writeWorkflowTrustStore(agentDirectory: string, store: WorkflowTrustStore): Promise<void> {
	await mkdir(agentDirectory, { recursive: true, mode: 0o700 });
	const destination = join(agentDirectory, WORKFLOW_TRUST_FILENAME);
	const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;

	try {
		await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
		await rename(temporary, destination);
	} finally {
		await unlink(temporary).catch(() => undefined);
	}
}

function formatFileSet(files: ReadonlyArray<DiscoveredWorkflowFile>): Array<string> {
	return files.map((file) => `  ${file.relativePath}`);
}

function listDefinitions(values: ReadonlyArray<unknown>, file: string): Array<WorkflowListEntry> {
	const definitions: Array<WorkflowListEntry> = [];

	for (const value of values) {
		if (!isWorkflowDefinition(value)) {continue;}

		definitions.push({ file, name: value.name, description: value.description.trim() });
	}

	return definitions;
}

async function loadTrustedDefinitions(
	files: ReadonlyArray<DiscoveredWorkflowFile>,
	projectDirectory: string,
): Promise<{ definitions: Array<WorkflowListEntry>; errors: Array<string> }> {
	const definitions: Array<WorkflowListEntry> = [];
	const errors: Array<string> = [];
	const names = new Set<string>();
	globalThis.defineWorkflow = defineWorkflow;
	const imported = await importWorkflowModuleSnapshots(files, projectDirectory);

	for (const module of imported) {
		if (module.error !== undefined) {
			errors.push(`${module.file}: ${module.error}`);
			continue;
		}

		for (const definition of listDefinitions(module.namespace === undefined ? [] : Object.values(module.namespace), module.file)) {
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

/**
 * Import and return workflow definitions only when the project's workflow folder is trusted.
 *
 * Folder trust applies to current and future supported files; a blocked or untrusted project cannot evaluate modules.
 * Per-run source snapshots and path checks remain enforced by discovery and the module loader.
 *
 * @param cwd Project directory whose workflows should be loaded.
 * @param agentDirectory User agent directory containing workflow trust state.
 * @returns The validated workflow definitions exported by the trusted modules.
 * @throws {Error} If the folder is blocked or untrusted, or workflow modules cannot be loaded.
 */
export async function loadTrustedProjectWorkflowDefinitions(
	cwd: string,
	agentDirectory: string,
): Promise<Array<WorkflowDefinition>> {
	const directory = projectPath(cwd);
	const trustState = (await readWorkflowTrustStore(agentDirectory)).projects[directory];

	if (trustState === "blocked") {throw new Error(`Project workflows are blocked for ${directory}. Run /agents workflows approve to trust this folder again.`);}

	if (trustState !== "trusted") {throw new Error(`Project workflow folder is not trusted for ${directory}. Run /agents workflows approve to confirm trust.`);}

	const files = await discoverProjectWorkflowFiles(directory);

	if (files.length === 0) {return [];}

	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- Workflow modules receive this runtime global during import.
	(globalThis as typeof globalThis & { defineWorkflow?: typeof defineWorkflow }).defineWorkflow = defineWorkflow;
	const imported = await importWorkflowModuleSnapshots(files, directory);
	const definitions: Array<WorkflowDefinition> = [];
	const errors: Array<string> = [];
	const names = new Set<string>();

	for (const module of imported) {
		if (module.error !== undefined) {
			errors.push(`${module.file}: ${module.error}`);
			continue;
		}

		for (const value of Object.values(module.namespace ?? {})) {
			if (!isWorkflowDefinition(value)) {continue;}

			const definition = value;

			if (names.has(definition.name)) {
				errors.push(`${module.file}: duplicate workflow name "${definition.name}"`);
				continue;
			}

			names.add(definition.name);
			definitions.push(definition);
		}
	}

	if (errors.length > 0) {throw new Error(`Could not load trusted project workflows:\n${errors.join("\n")}`);}

	return definitions.sort((left, right) => left.name.localeCompare(right.name));
}

async function inspectWorkflows(cwd: string, agentDirectory: string): Promise<string> {
	const directory = projectPath(cwd);
	const files = await discoverProjectWorkflowFiles(directory);
	const trustState = (await readWorkflowTrustStore(agentDirectory)).projects[directory] ?? "untrusted";
	const workflowDirectory = join(directory, ".agents", "workflows");

	const lines = [
		`Project workflow folder: ${workflowDirectory}`,
		`Trust state: ${trustState}`,
		"Supported workflow files:",
		...(files.length === 0 ? ["  (none found)"] : formatFileSet(files)),
	];

	if (trustState === "blocked") {
		lines.push("", "No workflow module was evaluated. This folder is blocked; run /agents workflows approve to trust it again.");

		return lines.join("\n");
	}

	if (trustState !== "trusted") {
		lines.push("", "No workflow module was evaluated. Run /agents workflows approve to trust this folder, including future additions and changes.");

		return lines.join("\n");
	}

	if (files.length === 0) {return lines.join("\n");}

	// Trust applies to the folder; discovery and the module loader still enforce per-run source and path integrity.
	globalThis.defineWorkflow = defineWorkflow;
	const loaded = await loadTrustedDefinitions(files, directory);
	lines.push("", "Available trusted workflow definitions:");

	if (loaded.definitions.length === 0) {lines.push("  (no defineWorkflow definitions found)");}
	else {
		for (const definition of loaded.definitions) {
			lines.push(`  ${definition.name} — ${definition.description} (${definition.file})`);
		}
	}

	for (const error of loaded.errors) {lines.push(`  Error: ${error}`);}

	return lines.join("\n");
}

async function approveWorkflows(context: ProjectWorkflowContext, agentDirectory: string): Promise<string> {
	const directory = projectPath(context.cwd);
	const files = await discoverProjectWorkflowFiles(directory);

	if (!context.hasUI) {return "Workflow folder trust requires an interactive confirmation. Run /agents workflows approve in Pi with UI enabled.";}

	const workflowDirectory = join(directory, ".agents", "workflows");

	const message = [
		`Trust the workflow folder for this project: ${workflowDirectory}`,
		"",
		"Current supported files:",
		...(files.length === 0 ? ["  (none found; future files will be trusted)"] : formatFileSet(files)),
		"",
		"Trust allows all current and future supported scripts in this folder to be evaluated and run without approval prompts when their contents change or new files are added.",
		"Scripts can execute arbitrary code, including code they import. This code is not sandboxed.",
		"Only trust this folder if you trust its current and future contents and dependencies.",
	].join("\n");

	if (context.ui.confirm === undefined) {return "Workflow folder trust requires an interactive confirmation. Run /agents workflows approve in Pi with UI enabled.";}

	const confirmed = await context.ui.confirm("Trust project workflow folder?", message);

	if (!confirmed) {return "Project workflow folder trust was not changed.";}

	const store = await readWorkflowTrustStore(agentDirectory);
	store.projects[directory] = "trusted";
	await writeWorkflowTrustStore(agentDirectory, store);

	return `Trusted project workflow folder ${workflowDirectory}, including future changes. Use /agents workflows block to disable it or reset to clear its trust state.`;
}

async function blockWorkflows(cwd: string, agentDirectory: string): Promise<string> {
	const directory = projectPath(cwd);
	const store = await readWorkflowTrustStore(agentDirectory);
	store.projects[directory] = "blocked";
	await writeWorkflowTrustStore(agentDirectory, store);

	return `Blocked project workflow folder ${join(directory, ".agents", "workflows")}. No workflow modules will be evaluated or run until you approve the folder again or reset its state.`;
}

async function resetWorkflowTrust(cwd: string, agentDirectory: string): Promise<string> {
	const directory = projectPath(cwd);
	const store = await readWorkflowTrustStore(agentDirectory);
	delete store.projects[directory];
	await writeWorkflowTrustStore(agentDirectory, store);

	return `Reset project workflow trust for ${join(directory, ".agents", "workflows")}. Approval is required before any workflow module can be evaluated or run.`;
}

/**
 * Return completion candidates for the `/agents workflows` subcommand's `list`, `approve`, `block`, `reset`, and `run` actions.
 *
 * @param prefix Current command argument prefix, including the `workflows` command name.
 * @returns Matching completion items, or `null` when the prefix has no matches.
 */
export function getProjectWorkflowCompletions(prefix: string): Array<{ value: string; label: string }> | null {
	const tail = prefix.slice("workflows".length).trimStart();
	const options = ["list", "approve", "block", "reset", "run"];
	const matches = options.filter((option) => option.startsWith(tail));

	return matches.length === 0 ? null : matches.map((option) => ({ value: `workflows ${option}`, label: option }));
}

/**
 * Handle workflow trust management and listing through `/agents workflows`.
 *
 * Empty arguments default to `list`. `approve` trusts the project workflow folder, `block` denies it, and `reset` clears its trust state.
 *
 * @param args Subcommand arguments following `workflows`.
 * @param context Project directory and UI capabilities for workflow folder approval.
 * @returns A user-facing description of the folder trust state or available workflow definitions.
 * @throws {Error} If the requested action is unsupported or trust management fails.
 */
export async function handleProjectWorkflows(args: string, context: ProjectWorkflowContext): Promise<string> {
	const action = args.trim() || "list";

	if (action !== "list" && action !== "approve" && action !== "block" && action !== "reset") {
		throw new Error("Usage: /agents workflows [list|approve|block|reset]");
	}

	const agentDirectory = getAgentDir();

	if (action === "approve") {return approveWorkflows(context, agentDirectory);}

	if (action === "block") {return blockWorkflows(context.cwd, agentDirectory);}

	if (action === "reset") {return resetWorkflowTrust(context.cwd, agentDirectory);}

	return inspectWorkflows(context.cwd, agentDirectory);
}
