/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-readable-spacing, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, quality/no-unsafe-dictionary-type */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, stat, rename, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { importWorkflowModules } from "./workflow-module-loader.ts";
import type { WorkflowSourceFile } from "./workflow-module-loader.ts";

const PERMISSIONS_FILENAME = "project-workflow-permissions.json";
const PERMISSIONS_SCHEMA_VERSION = 1;
const WORKFLOW_BRAND = Symbol.for("pi-durable-subagents.workflow-definition");
const WORKFLOW_FILE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);

interface ProjectWorkflowsPi {
	registerCommand(name: string, options: {
		description?: string;
		handler(args: string, context: ExtensionContext): Promise<void>;
	}): void;
}

export interface WorkflowDefinition<TInput = unknown, TResult = unknown> {
	name: string;
	description: string;
	run: (input?: TInput) => TResult | Promise<TResult>;
}

/**
 * Validate, brand, and freeze a workflow definition for discovery.
 *
 * The returned object is recognized by `listDefinitions`; its `run` function is
 * retained for a future executor but is not called while listing workflows.
 */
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
	return Object.freeze({ ...definition, [WORKFLOW_BRAND]: true });
}

declare global {
	// Pi installs this function before loading project workflow modules.
	var defineWorkflow: <TInput = unknown, TResult = unknown>(definition: WorkflowDefinition<TInput, TResult>) => WorkflowDefinition<TInput, TResult>;
}

export type DiscoveredWorkflowFile = WorkflowSourceFile;

interface PermissionStore {
	version: typeof PERMISSIONS_SCHEMA_VERSION;
	projects: Record<string, "allow" | "deny">;
}

interface WorkflowListEntry {
	file: string;
	name: string;
	description: string;
}

/** Narrow an unknown parsed value to a non-array object with string keys. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate and normalize the persisted workspace permission document. */
function parsePermissionStore(value: unknown): PermissionStore {
	if (!isRecord(value)) {
		throw new Error("Project workflow permission file has an invalid format.");
	}
	if (value.version !== PERMISSIONS_SCHEMA_VERSION || !isRecord(value.projects)) {
		throw new Error("Project workflow permission file has an unsupported format.");
	}
	const projects: PermissionStore["projects"] = {};
	for (const [projectPath, permission] of Object.entries(value.projects)) {
		if (permission !== "allow" && permission !== "deny") {
			throw new Error("Project workflow permission file has an invalid project entry.");
		}
		projects[projectPath] = permission;
	}
	return { version: PERMISSIONS_SCHEMA_VERSION, projects };
}

/** Read workspace permissions from the Pi agent directory, defaulting to an empty store. */
async function readPermissionStore(agentDirectory: string): Promise<PermissionStore> {
	try {
		const value: unknown = JSON.parse(await readFile(join(agentDirectory, PERMISSIONS_FILENAME), "utf8"));
		return parsePermissionStore(value);
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") {
			return { version: PERMISSIONS_SCHEMA_VERSION, projects: {} };
		}
		throw error;
	}
}

/** Persist workspace permissions atomically with restrictive file permissions. */
async function writePermissionStore(agentDirectory: string, store: PermissionStore): Promise<void> {
	await mkdir(agentDirectory, { recursive: true, mode: 0o700 });
	const destination = join(agentDirectory, PERMISSIONS_FILENAME);
	const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
		await rename(temporary, destination);
	} finally {
		await unlink(temporary).catch(() => undefined);
	}
}

/** Return a lowercase file extension, including its leading dot. */
function extension(path: string): string {
	const dot = path.lastIndexOf(".");
	return dot < 0 ? "" : path.slice(dot).toLowerCase();
}

/** Discover JS/TS workflow files recursively. Symlinks receive no special handling. */
/** Recursively discover supported workflow files under `.agents/workflows`. */
export async function discoverProjectWorkflowFiles(cwd: string): Promise<Array<DiscoveredWorkflowFile>> {
	const projectDirectory = resolve(cwd);
	const workflowDirectory = join(projectDirectory, ".agents", "workflows");
	const files: Array<DiscoveredWorkflowFile> = [];

	/** Visit one directory and append supported workflow files to the discovery result. */
	async function visit(directory: string): Promise<void> {
		let entries;
		try {
			entries = await readdir(directory, { withFileTypes: true });
		} catch (error) {
			if (isRecord(error) && error.code === "ENOENT") {
				return;
			}
			throw error;
		}
		entries.sort((left, right) => left.name.localeCompare(right.name));
		for (const entry of entries) {
			const absolutePath = join(directory, entry.name);
			const fileStat = await stat(absolutePath);
			if (fileStat.isDirectory()) {
				await visit(absolutePath);
				continue;
			}
			if (!fileStat.isFile()) {
				continue;
			}
			if (!WORKFLOW_FILE_EXTENSIONS.has(extension(absolutePath)) || /\.d\.(?:ts|mts|cts)$/i.test(absolutePath)) {
				continue;
			}
			files.push({
				path: absolutePath,
				relativePath: relative(projectDirectory, absolutePath).split(sep).join("/"),
			});
		}
	}

	await visit(workflowDirectory);
	return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

/** Extract branded workflow definitions from one imported module namespace. */
function listDefinitions(namespace: Record<string, unknown>, file: string): Array<WorkflowListEntry> {
	const definitions: Array<WorkflowListEntry> = [];
	for (const value of Object.values(namespace)) {
		if (!isRecord(value) || !Object.getOwnPropertySymbols(value).includes(WORKFLOW_BRAND)) {
			continue;
		}
		const name = value.name;
		const description = value.description;
		if (typeof name !== "string" || typeof description !== "string") {
			continue;
		}
		definitions.push({ file, name, description: description.trim() });
	}
	return definitions;
}

/** Import workflow modules, collect branded definitions, and report import/name errors. */
async function loadDefinitions(
	files: ReadonlyArray<DiscoveredWorkflowFile>,
	projectDirectory: string,
): Promise<{ definitions: Array<WorkflowListEntry>; errors: Array<string> }> {
	const definitions: Array<WorkflowListEntry> = [];
	const errors: Array<string> = [];
	const names = new Set<string>();
	const global = globalThis as typeof globalThis & { defineWorkflow?: typeof defineWorkflow };
	global.defineWorkflow = defineWorkflow;
	const imported = await importWorkflowModules(files, projectDirectory);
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

/** Load and format the current workflow definitions for an allowed workspace. */
async function inspectAllowedWorkspace(directory: string, files: ReadonlyArray<DiscoveredWorkflowFile>): Promise<string> {
	if (files.length === 0) {
		return `No JavaScript or TypeScript workflow files found under ${join(directory, ".agents", "workflows")}.`;
	}
	const loaded = await loadDefinitions(files, directory);
	const lines = [`Available workflow definitions in ${directory}:`];
	if (loaded.definitions.length === 0) {
		lines.push("  (no defineWorkflow definitions found)");
	} else {
		for (const definition of loaded.definitions) {
			lines.push(`  ${definition.name} — ${definition.description} (${definition.file})`);
		}
	}
	for (const error of loaded.errors) {
		lines.push(`  Error: ${error}`);
	}
	return lines.join("\n");
}

/** Resolve the workspace permission and either prompt, deny, or inspect its workflows. */
async function inspectWorkflows(context: ExtensionContext, agentDirectory: string): Promise<string> {
	const directory = resolve(context.cwd);
	const files = await discoverProjectWorkflowFiles(directory);
	if (files.length === 0) {
		return `No JavaScript or TypeScript workflow files found under ${join(directory, ".agents", "workflows")}.`;
	}

	const store = await readPermissionStore(agentDirectory);
	const permission = store.projects[directory];
	if (permission === "allow") {
		return inspectAllowedWorkspace(directory, files);
	}
	if (permission === "deny") {
		return `Project workflow scripts are denied for ${directory}. Use /workflows allow to enable them.`;
	}

	if (!context.hasUI) {
		return "Workspace workflow permission is not set. Run /workflows in an interactive Pi session to choose allow or deny.";
	}

	const message = [
		`Allow project workflow scripts to run for this workspace: ${directory}`,
		"",
		"Discovered workflow files:",
		...files.map((file) => `  ${file.relativePath}`),
		"",
		"Allowed workspaces may evaluate workflow modules and execute code imported from anywhere inside the workspace tree.",
		"This is not a sandbox, and symlinks receive no special handling.",
		"Your choice is retained for this workspace without per-file approval or change checks.",
	].join("\n");
	const allowed = await context.ui.confirm("Allow project workflows?", message);
	store.projects[directory] = allowed ? "allow" : "deny";
	await writePermissionStore(agentDirectory, store);
	if (!allowed) {
		return `Denied project workflow scripts for ${directory}. Use /workflows allow to change this choice.`;
	}
	return inspectAllowedWorkspace(directory, files);
}

/** Save an explicit allow/deny choice and inspect immediately when allowing. */
async function setWorkspacePermission(
	context: ExtensionContext,
	agentDirectory: string,
	permission: "allow" | "deny",
): Promise<string> {
	const directory = resolve(context.cwd);
	const store = await readPermissionStore(agentDirectory);
	store.projects[directory] = permission;
	await writePermissionStore(agentDirectory, store);
	if (permission === "deny") {
		return `Denied project workflow scripts for ${directory}.`;
	}
	const files = await discoverProjectWorkflowFiles(directory);
	if (files.length === 0) {
		return `Allowed project workflow scripts for ${directory}, but no workflow files were found.`;
	}
	return inspectAllowedWorkspace(directory, files);
}

/** Remove the saved permission so the next inspection prompts again. */
async function resetWorkspacePermission(agentDirectory: string, cwd: string): Promise<string> {
	const directory = resolve(cwd);
	const store = await readPermissionStore(agentDirectory);
	delete store.projects[directory];
	await writePermissionStore(agentDirectory, store);
	return `Reset project workflow permission for ${directory}. The next /workflows list will ask again.`;
}

/** Register project-local workflow discovery and workspace permission commands. */
/** Register `/workflows` and its workspace permission actions with Pi. */
export function registerProjectWorkflows(pi: ProjectWorkflowsPi): void {
	const global = globalThis as typeof globalThis & { defineWorkflow?: typeof defineWorkflow };
	global.defineWorkflow = defineWorkflow;
	pi.registerCommand("workflows", {
		description: "Discover project-local JavaScript/TypeScript workflows and manage workspace permission.",
		handler: async (args, context) => {
			try {
				const action = args.trim() || "list";
				const agentDirectory = getAgentDir();
				let message: string;
				if (action === "allow" || action === "approve") {
					message = await setWorkspacePermission(context, agentDirectory, "allow");
				} else if (action === "deny") {
					message = await setWorkspacePermission(context, agentDirectory, "deny");
				} else if (action === "reset") {
					message = await resetWorkspacePermission(agentDirectory, context.cwd);
				} else if (action === "list") {
					message = await inspectWorkflows(context, agentDirectory);
				} else {
					context.ui.notify("Usage: /workflows [list|allow|deny|reset]", "error");
					return;
				}
				context.ui.notify(message, "info");
			} catch (error) {
				context.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
