import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const APPROVALS_FILENAME = "project-workflow-approvals.json";
const APPROVALS_SCHEMA_VERSION = 1;
const WORKFLOW_BRAND = Symbol.for("pi-durable-subagents.workflow-definition");
const WORKFLOW_FILE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);

export interface WorkflowDefinition<TInput = unknown, TResult = unknown> {
	name: string;
	description: string;
	run: (input?: TInput) => TResult | Promise<TResult>;
}

/** Define a named project-local workflow. Definitions are inspected, not run, by this extension. */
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

interface DiscoveredWorkflowFile {
	path: string;
	relativePath: string;
	sha256: string;
}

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
			const realFile = await realpath(absolutePath);
			if (!isInside(realWorkflowDirectory, realFile)) continue;
			const content = await readFile(absolutePath);
			files.push({
				path: absolutePath,
				relativePath: relative(projectDirectory, absolutePath).split(sep).join("/"),
				sha256: hash(content),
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
	const currentFiles = await discoverProjectWorkflowFiles(projectDirectory);
	const sameFileSet = JSON.stringify(currentFiles.map(({ relativePath, sha256 }) => [relativePath, sha256])) ===
		JSON.stringify(files.map(({ relativePath, sha256 }) => [relativePath, sha256]));
	if (!sameFileSet) {
		return {
			definitions,
			errors: ["workflow files changed after the approval check; no workflow module was evaluated"],
		};
	}
	// Verify the entire set before evaluating any module, so a change discovered during preflight fails closed.
	for (const file of files) {
		const stat = await lstat(file.path);
		if (!stat.isFile() || stat.isSymbolicLink() || hash(await readFile(file.path)) !== file.sha256) {
			return {
				definitions,
				errors: [`${file.relativePath}: contents or file type changed after approval; no workflow module was evaluated`],
			};
		}
	}
	for (const file of files) {
		// Recheck immediately before the import. The module is never imported when its approved bytes changed.
		const stat = await lstat(file.path);
		if (!stat.isFile() || stat.isSymbolicLink()) {
			errors.push(`${file.relativePath}: file is no longer a regular, non-symlink file`);
			continue;
		}
		const bytes = await readFile(file.path);
		if (hash(bytes) !== file.sha256) {
			errors.push(`${file.relativePath}: contents changed after approval; approve the new file set first`);
			continue;
		}
		try {
			// Use a content-addressed URL so a changed module cannot be hidden by ESM's import cache.
			const url = `${pathToFileURL(file.path).href}?pi-workflow-sha256=${file.sha256}`;
			(globalThis as typeof globalThis & { defineWorkflow?: typeof defineWorkflow }).defineWorkflow = defineWorkflow;
			const namespace = await import(url) as Record<string, unknown>;
			for (const definition of listDefinitions(namespace, file.relativePath)) {
				if (names.has(definition.name)) {
					errors.push(`${file.relativePath}: duplicate workflow name "${definition.name}"`);
					continue;
				}
				names.add(definition.name);
				definitions.push(definition);
			}
		} catch (error) {
			errors.push(`${file.relativePath}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { definitions: definitions.sort((left, right) => left.name.localeCompare(right.name)), errors };
}

function projectPath(cwd: string): string {
	return resolve(cwd);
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

/** Register the isolated project-local workflow discovery/approval command. */
export function registerProjectWorkflows(pi: ExtensionAPI): void {
	(globalThis as typeof globalThis & { defineWorkflow?: typeof defineWorkflow }).defineWorkflow = defineWorkflow;
	pi.registerCommand("workflows", {
		description: "Discover, approve, and inspect project-local JavaScript/TypeScript workflows.",
		handler: async (args, context) => {
			try {
				const action = args.trim() || "list";
				if (action !== "list" && action !== "approve") {
					context.ui.notify("Usage: /workflows [list|approve]", "error");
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
