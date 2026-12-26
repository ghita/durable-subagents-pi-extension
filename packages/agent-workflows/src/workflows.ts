import { Type } from "typebox";
import type { Static, TObject, TSchema } from "typebox";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { importWorkflowModuleSnapshots, runInWorkflowSnapshot } from "./module-loader.ts";
import { runWorkflowDefinition } from "./execution.ts";
import type { WorkflowJsonObject, WorkflowRunOutcome } from "./execution.ts";

const WORKFLOW_TRUST_FILENAME = "project-workflow-trust.json";
const WORKFLOW_TRUST_SCHEMA_VERSION = 1;
const WORKFLOW_BRAND = Symbol.for("pi-durable-subagents.workflow-definition");
const WORKFLOW_FILE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);

export interface WorkflowAgentOptions {
	presetId?: string;
	label?: string;
}

export type WorkflowStructuredOutcome<T> =
	| { kind: "submitted"; value: T }
	| { kind: "no_submission"; diagnostic?: { code: string; message: string } };

export type WorkflowStructuredAgentCall<TOutput extends TObject, TInput extends TSchema = TSchema> = WorkflowAgentOptions & {
	outputSchema: TOutput;
} & (
	| { prompt: string; inputSchema?: never; input?: never }
	| { inputSchema: TInput; input: unknown; prompt: (input: Static<NoInfer<TInput>>) => string }
);

export const WORKFLOW_PROGRESS_TEXT_MAX_LENGTH = 500;

export interface WorkflowContext {
	/** The signal for the current workflow invocation. */
	signal: AbortSignal;
	/** Replace the run's current flat phase. Prefer workflow-level transitions; concurrent calls race. */
	phase(title: string): void;
	/** Emit informational progress without changing the current phase. */
	log(message: string): void;
	/** Start a text-report call, or a schema-validated submission call when given a structured call object. */
	agent(prompt: string, options?: WorkflowAgentOptions): Promise<string | null>;
	agent<TOutput extends TObject, TInput extends TSchema = TSchema>(
		call: WorkflowStructuredAgentCall<TOutput, TInput>,
	): Promise<WorkflowStructuredOutcome<Static<TOutput>>>;
	/** Run calls concurrently; ordinary per-call failures are returned as null. */
	parallel<T>(calls: ReadonlyArray<() => T | Promise<T>>): Promise<Array<T | null>>;
}

export interface WorkflowRunEventBase {
	/** Unique to this workflow invocation. */
	runId: string;
	/** Per-run observed delivery order, starting at 1. */
	seq: number;
}

export type WorkflowRunEvent = WorkflowRunEventBase & (
	| { type: "run.started"; workflowName: string }
	| { type: "phase"; title: string }
	| { type: "log"; message: string }
	| {
		type: "agent.status";
		agentId: string;
		label?: string;
		presetId?: string;
		status: "starting" | "running" | "completed" | "no_report" | "failed" | "cancelled";
	}
	| { type: "agent.activity"; agentId: string; message: string }
	| { type: "run.settled"; status: "completed" | "failed" | "cancelled" }
);

/** Synchronous, best-effort callback. The observer should return quickly. */
export type WorkflowRunObserver = (event: WorkflowRunEvent) => void;

export interface WorkflowDefinition<TInput = unknown, TResult = unknown, TArgsSchema extends TSchema = TSchema> {
	name: string;
	description: string;
	/** Optional TypeBox schema used to validate invocation arguments before the workflow runs. */
	argsSchema?: TArgsSchema;
	run: (input: TInput, context: WorkflowContext) => TResult | Promise<TResult>;
}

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

	return brand?.value === true && "name" in value && isString(value.name) && "description" in value && isString(value.description) &&
		"run" in value && isFunction(value.run);
}

/** Schema-backed definitions receive only values validated against their declared schema. */
type SchemaWorkflowDefinition<TArgsSchema extends TSchema, TResult> = Omit<WorkflowDefinition<Static<TArgsSchema>, TResult, TArgsSchema>, "run"> & {
	argsSchema: TArgsSchema;
	run: (input: Static<TArgsSchema>, context: WorkflowContext) => TResult | Promise<TResult>;
};

/** Validate and freeze a workflow definition for a project-local workflow module. */
function makeWorkflow<TArgsSchema extends TSchema, TResult = unknown>(
	definition: SchemaWorkflowDefinition<TArgsSchema, TResult>,
): SchemaWorkflowDefinition<TArgsSchema, TResult>;
function makeWorkflow<TInput = unknown, TResult = unknown>(
	definition: WorkflowDefinition<TInput | undefined, TResult> & { argsSchema?: never },
): WorkflowDefinition<TInput | undefined, TResult>;
function makeWorkflow<TInput = unknown, TResult = unknown>(
	definition: WorkflowDefinition<TInput, TResult>,
): WorkflowDefinition<TInput, TResult> {
	if (!isObject(definition)) {throw new TypeError("defineWorkflow expects an object.");}

	if (!("name" in definition) || !isString(definition.name) || definition.name.trim() === "") {throw new TypeError("A workflow name is required.");}

	if (!("description" in definition) || !isString(definition.description) || definition.description.trim() === "") {throw new TypeError("A workflow description is required.");}

	if (!("run" in definition) || !isFunction(definition.run)) {throw new TypeError("A workflow run function is required.");}

	// SAFETY: The object is validated above and only branded metadata is added.
	return Object.freeze({ ...definition, [WORKFLOW_BRAND]: true }) as WorkflowDefinition<TInput, TResult>;
}

/** Define a workflow; the schema builders are also available to scripts loaded outside node_modules. */
export const defineWorkflow: typeof makeWorkflow & { readonly schema: typeof Type } = Object.assign(makeWorkflow, { schema: Type });

type DefineWorkflow = typeof defineWorkflow;

declare global {
	var defineWorkflow: DefineWorkflow;
}

export interface WorkflowFileInfo {
	path: string;
	relativePath: string;
	sha256: string;
	source: Uint8Array;
}

export interface WorkflowListEntry {
	file: string;
	name: string;
	description: string;
}

export type WorkflowTrustState = "untrusted" | "trusted" | "blocked";

interface WorkflowTrustStore {
	version: typeof WORKFLOW_TRUST_SCHEMA_VERSION;
	projects: Record<string, Exclude<WorkflowTrustState, "untrusted">>;
}

function hash(content: Uint8Array): string {
	return createHash("sha256").update(content).digest("hex");
}

function isInside(parent: string, child: string): boolean {
	const path = relative(parent, child);

	return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
	return isObject(error) && "code" in error && typeof error.code === "string";
}

async function assertWorkflowPath(
	path: string,
	workflowDirectory: string,
	expected: "directory" | "file",
	pathBoundary = workflowDirectory,
): Promise<void> {
	const absoluteDirectory = resolve(workflowDirectory);
	const absoluteBoundary = resolve(pathBoundary);
	const absolutePath = resolve(path);
	const relativePath = relative(absoluteBoundary, absolutePath);

	if (!isInside(absoluteDirectory, absolutePath) || !isInside(absoluteBoundary, absolutePath) || (relativePath === "" && expected === "file")) {throw new Error(`Workflow path escaped its workflow directory: ${path}`);}

	if (relativePath === "") {
		const stat = await lstat(absolutePath);

		if (stat.isSymbolicLink() || !stat.isDirectory()) {throw new Error(`Workflow path is no longer a regular directory: ${absolutePath}`);}

		return;
	}

	const components = relativePath.split(sep).filter(Boolean);
	let current = absoluteBoundary;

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

async function readWorkflowSource(
	path: string,
	workflowDirectory: string,
	realWorkflowDirectory: string,
	pathBoundary = workflowDirectory,
): Promise<Buffer> {
	await assertWorkflowPath(path, workflowDirectory, "file", pathBoundary);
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

		await assertWorkflowPath(path, workflowDirectory, "file", pathBoundary);

		return source;
	} finally {await handle.close();}
}

/** Discover workflow snapshots under one root while preserving caller-specific trust boundaries and display paths. */
async function discoverWorkflowFilesInDirectory(
	workflowDirectoryInput: string,
	pathBoundaryInput: string,
	relativePathRootInput: string,
): Promise<Array<WorkflowFileInfo>> {
	const workflowDirectory = resolve(workflowDirectoryInput);
	const pathBoundary = resolve(pathBoundaryInput);
	const relativePathRoot = resolve(relativePathRootInput);
	let stat;

	try {stat = await lstat(workflowDirectory);}
	catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") {return [];}

		throw error;
	}

	if (!stat.isDirectory() || stat.isSymbolicLink()) {return [];}

	const realWorkflowDirectory = await realpath(workflowDirectory);
	const files: Array<WorkflowFileInfo> = [];

	async function visit(directory: string): Promise<void> {
		await assertWorkflowPath(directory, workflowDirectory, "directory", pathBoundary);
		const currentRealDirectory = await realpath(directory);

		if (!isInside(realWorkflowDirectory, currentRealDirectory)) {return;}

		const entries = await readdir(directory, { withFileTypes: true });
		entries.sort((left, right) => left.name.localeCompare(right.name));

		for (const entry of entries) {
			const absolutePath = join(directory, entry.name);
			const childStat = await lstat(absolutePath);

			if (childStat.isSymbolicLink()) {continue;}

			if (childStat.isDirectory()) {
				const realDirectory = await realpath(absolutePath);

				if (isInside(realWorkflowDirectory, realDirectory)) {await visit(absolutePath);}

				continue;
			}

			const fileExtension = extname(absolutePath).toLowerCase();

			if (!childStat.isFile() || !WORKFLOW_FILE_EXTENSIONS.has(fileExtension) || /\.d\.(?:ts|mts|cts)$/i.test(absolutePath)) {continue;}

			const source = await readWorkflowSource(absolutePath, workflowDirectory, realWorkflowDirectory, pathBoundary);
			files.push({
				path: absolutePath,
				relativePath: relative(relativePathRoot, absolutePath).split(sep).join("/"),
				sha256: hash(source),
				source,
			});
		}
	}

	await visit(workflowDirectory);

	return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

/** Discover supported project workflow source snapshots without evaluating any modules. */
export async function discoverProjectWorkflowFiles(cwd: string): Promise<Array<WorkflowFileInfo>> {
	const projectDirectory = resolve(cwd);
	const agentsDirectory = join(projectDirectory, ".agents");
	let agentsStat;

	try {agentsStat = await lstat(agentsDirectory);}
	catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") {return [];}

		throw error;
	}

	if (!agentsStat.isDirectory() || agentsStat.isSymbolicLink()) {return [];}

	const workflowDirectory = join(agentsDirectory, "workflows");

	return discoverWorkflowFilesInDirectory(workflowDirectory, projectDirectory, projectDirectory);
}

/** Discover supported workflow source snapshots recursively from any workflow library directory. */
export async function discoverWorkflowFiles(workflowDirectoryInput: string): Promise<Array<WorkflowFileInfo>> {
	const workflowDirectory = resolve(workflowDirectoryInput);

	return discoverWorkflowFilesInDirectory(workflowDirectory, workflowDirectory, workflowDirectory);
}

function objectEntries<T extends object>(value: T): Array<[string, unknown]> {
	return Object.entries(value).map(([key, entry]) => [key, entry]);
}

/**
 * Bind workflow execution to the source snapshot used to load its module.
 *
 * AsyncLocalStorage carries the snapshot context through asynchronous work started by `run`,
 * so deferred workflow imports resolve against the same captured sources. The wrapper also
 * preserves the original receiver and freezes a copy of the definition with the wrapped `run`.
 */
function bindDefinitionToSnapshot<TInput = unknown, TResult = unknown>(
	definition: WorkflowDefinition<TInput, TResult>,
	snapshotId: string,
): WorkflowDefinition<TInput, TResult> {
	const originalRun = definition.run;

	const run = function (
		this: WorkflowDefinition<TInput, TResult>,
		input: TInput,
		context: WorkflowContext,
	): TResult | Promise<TResult> {
		return runInWorkflowSnapshot(snapshotId, () => originalRun.call(this, input, context));
	};

	return Object.freeze({ ...definition, run });
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: JSON.parse output is untrusted persisted state validated by this parser.
function parseWorkflowTrustStore(value: unknown): WorkflowTrustStore {
	if (!isObject(value) || Array.isArray(value)) {throw new Error("Project workflow trust file has an invalid format.");}

	const topEntries = objectEntries(value);
	const version = topEntries.find(([key]) => key === "version")?.[1];
	const projects = topEntries.find(([key]) => key === "projects")?.[1];

	if (version !== WORKFLOW_TRUST_SCHEMA_VERSION || projects === undefined || !isObject(projects) || Array.isArray(projects)) {
		throw new Error("Project workflow trust file has an unsupported format.");
	}

	const normalized: WorkflowTrustStore["projects"] = {};

	for (const [projectPath, state] of objectEntries(projects)) {
		if (state !== "trusted" && state !== "blocked") {throw new Error("Project workflow trust file has an invalid project state.");}

		normalized[projectPath] = state;
	}

	return { version: WORKFLOW_TRUST_SCHEMA_VERSION, projects: normalized };
}

async function readWorkflowTrustStore(approvalDirectory: string): Promise<WorkflowTrustStore> {
	try {
		const parsed: unknown = JSON.parse(await readFile(join(approvalDirectory, WORKFLOW_TRUST_FILENAME), "utf8"));

		return parseWorkflowTrustStore(parsed);
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") {return { version: WORKFLOW_TRUST_SCHEMA_VERSION, projects: {} };}

		throw error;
	}
}

async function writeWorkflowTrustStore(approvalDirectory: string, store: WorkflowTrustStore): Promise<void> {
	await mkdir(approvalDirectory, { recursive: true, mode: 0o700 });
	const destination = join(approvalDirectory, WORKFLOW_TRUST_FILENAME);
	const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;

	try {
		await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
		await rename(temporary, destination);
	} finally {await unlink(temporary).catch(() => undefined);}
}

function workflowAbortError(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;
	const message = reason instanceof Error ? reason.message : "The workflow run was cancelled.";

	return new DOMException(message, "AbortError");
}

async function evaluateDefinitions(
	files: ReadonlyArray<WorkflowFileInfo>,
	workflowDirectory: string,
	pathBoundary = workflowDirectory,
): Promise<{
	definitions: Array<WorkflowDefinition>;
	entries: Array<WorkflowListEntry>;
	errors: Array<string>;
	ambiguousNames: Set<string>;
}> {
	// SAFETY: Install the validated constructor so trusted modules can register workflow definitions.
	Object.assign(globalThis, { defineWorkflow });
	const imported = await importWorkflowModuleSnapshots(files, workflowDirectory, pathBoundary);
	const definitions: Array<WorkflowDefinition> = [];
	const entries: Array<WorkflowListEntry> = [];
	const errors: Array<string> = [];
	const names = new Set<string>();
	const ambiguousNames = new Set<string>();

	for (const module of imported) {
		if (module.error !== undefined) {errors.push(`${module.file}: ${module.error}`); continue;}

		for (const value of Object.values(module.namespace ?? {})) {
			if (!isWorkflowDefinition(value)) {continue;}

			if (names.has(value.name)) {
				errors.push(`${module.file}: duplicate workflow name "${value.name}"`);
				ambiguousNames.add(value.name);
				continue;
			}

			names.add(value.name);
			definitions.push(bindDefinitionToSnapshot(value, module.snapshotId));
			entries.push({ file: module.file, name: value.name, description: value.description.trim() });
		}
	}

	definitions.sort((left, right) => left.name.localeCompare(right.name));
	entries.sort((left, right) => left.name.localeCompare(right.name));

	return { definitions, entries, errors, ambiguousNames };
}

export interface WorkflowApprovalPrompt {
	projectDirectory: string;
	workflowDirectory: string;
	files: ReadonlyArray<string>;
	title: string;
	message: string;
}

export interface WorkflowControlResult {
	state: WorkflowTrustState;
	projectDirectory: string;
	workflowDirectory: string;
	files: Array<string>;
	confirmed?: boolean;
}

export interface ProjectWorkflowListing extends WorkflowControlResult {
	workflows: Array<WorkflowListEntry>;
	evaluated: boolean;
	errors: Array<string>;
}

/** Public backend contract; each successful start creates a handle scoped to one subagent run. */
export interface WorkflowBackendActivity {
	/** Short, display-safe summary; never a prompt, hidden reasoning, secret, or raw tool input/output. */
	message: string;
}

export interface WorkflowBackendRun {
	/** Resolve to a text report, null when no usable report exists, or reject on failure. */
	waitForReport(): Promise<string | null>;
	/** Idempotently cancel only this handle's run. */
	cancel(): Promise<void>;
}

export interface WorkflowStructuredBackendRun {
	/** Resolve only after the request settles; never use assistant text as a submission. Reject cancellation with AbortError. */
	waitForSubmission(): Promise<WorkflowStructuredOutcome<WorkflowJsonObject>>;
	cancel(): Promise<void>;
}

/** The host supplies its agent implementation; the workflows package knows no Pi or Durable types. */
export interface WorkflowBackend {
	start(
		prompt: string,
		options: WorkflowAgentOptions,
		signal: AbortSignal,
		onActivity: (activity: WorkflowBackendActivity) => void,
	): Promise<WorkflowBackendRun>;
	/** Optional structured capability. Validate before acceptance using the immutable, request-specific schema. */
	startStructured?(
		prompt: string,
		options: WorkflowAgentOptions,
		outputSchema: WorkflowJsonObject & { readonly type: "object" },
		signal: AbortSignal,
		onActivity: (activity: WorkflowBackendActivity) => void,
	): Promise<WorkflowStructuredBackendRun>;
	/** Classify host-specific fatal failures; unclassified failures become null only when handled by `ctx.parallel()`. */
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Host-specific backend failures are untrusted values classified by the caller.
	isFatalError?(error: unknown): boolean;
}

export interface WorkflowManagerOptions {
	projectDirectory: string;
	approvalDirectory: string;
	backend?: WorkflowBackend;
	confirm: (prompt: WorkflowApprovalPrompt) => Promise<boolean>;
}

export interface WorkflowManager {
	list(): Promise<ProjectWorkflowListing>;
	approve(): Promise<WorkflowControlResult>;
	block(): Promise<WorkflowControlResult>;
	reset(): Promise<WorkflowControlResult>;
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Host-supplied workflow arguments are validated before execution.
	run(workflowName: string, args?: unknown, signal?: AbortSignal, observer?: WorkflowRunObserver): Promise<WorkflowRunOutcome>;
}

export async function getProjectWorkflowTrustState(approvalDirectory: string, projectDirectory: string): Promise<WorkflowTrustState> {
	return (await readWorkflowTrustStore(approvalDirectory)).projects[resolve(projectDirectory)] ?? "untrusted";
}

export async function setProjectWorkflowTrustState(
	approvalDirectory: string,
	projectDirectory: string,
	state: "trusted" | "blocked" | "untrusted",
): Promise<void> {
	const store = await readWorkflowTrustStore(approvalDirectory);

	if (state === "untrusted") {delete store.projects[resolve(projectDirectory)];}
	else {store.projects[resolve(projectDirectory)] = state;}

	await writeWorkflowTrustStore(approvalDirectory, store);
}

export async function listProjectWorkflows(
	projectDirectoryInput: string,
	approvalDirectory: string,
): Promise<ProjectWorkflowListing> {
	const projectDirectory = resolve(projectDirectoryInput);
	const workflowDirectory = join(projectDirectory, ".agents", "workflows");
	const files = await discoverProjectWorkflowFiles(projectDirectory);
	const state = await getProjectWorkflowTrustState(approvalDirectory, projectDirectory);

	const base: ProjectWorkflowListing = {
		state,
		projectDirectory,
		workflowDirectory,
		files: files.map((file) => file.relativePath),
		workflows: [],
		evaluated: false,
		errors: [],
	};

	if (state !== "trusted" || files.length === 0) {return base;}

	const loaded = await evaluateDefinitions(files, workflowDirectory, projectDirectory);

	return { ...base, workflows: loaded.entries, evaluated: true, errors: loaded.errors };
}

/** Find one unambiguous definition in an approved project folder, ignoring failures in unrelated modules. */
export async function findTrustedProjectWorkflowDefinition(
	projectDirectoryInput: string,
	approvalDirectory: string,
	workflowName: string,
): Promise<WorkflowDefinition | undefined> {
	const projectDirectory = resolve(projectDirectoryInput);
	const state = await getProjectWorkflowTrustState(approvalDirectory, projectDirectory);

	if (state === "blocked") {throw new Error(`Project workflows are blocked for ${projectDirectory}. Approve the folder to trust it again.`);}

	if (state !== "trusted") {throw new Error(`Project workflow folder is not trusted for ${projectDirectory}. Approve it before running workflows.`);}

	const files = await discoverProjectWorkflowFiles(projectDirectory);

	if (files.length === 0) {return undefined;}

	const loaded = await evaluateDefinitions(files, join(projectDirectory, ".agents", "workflows"), projectDirectory);

	if (loaded.ambiguousNames.has(workflowName)) {return undefined;}

	return loaded.definitions.find((definition) => definition.name === workflowName);
}

/** Load workflow definitions from an explicitly trusted library directory without project approval state. */
export async function loadWorkflowDefinitionsFromDirectory(workflowDirectoryInput: string): Promise<Array<WorkflowDefinition>> {
	const workflowDirectory = resolve(workflowDirectoryInput);
	const files = await discoverWorkflowFiles(workflowDirectory);

	if (files.length === 0) {return [];}

	const loaded = await evaluateDefinitions(files, workflowDirectory);

	if (loaded.errors.length > 0) {throw new Error(`Could not load workflows from ${workflowDirectory}:\n${loaded.errors.join("\n")}`);}

	return loaded.definitions;
}

export function createWorkflowManager(options: WorkflowManagerOptions): WorkflowManager {
	const projectDirectory = resolve(options.projectDirectory);
	const workflowDirectory = join(projectDirectory, ".agents", "workflows");

	return {
		list: () => listProjectWorkflows(projectDirectory, options.approvalDirectory),
		async approve() {
			const files = (await discoverProjectWorkflowFiles(projectDirectory)).map((file) => file.relativePath);

			const message = [
				`Trust the workflow folder for this project: ${workflowDirectory}`,
				"",
				"Current supported files:",
				...(files.length === 0 ? ["  (none found; future files will be trusted)"] : files.map((file) => `  ${file}`)),
				"",
				"Trust applies to this entire folder. Current and future supported scripts can be evaluated and run without approval prompts when their contents change or new files are added.",
				"Scripts can execute arbitrary code, including code they import. This code is not sandboxed.",
				"Only trust this folder if you trust its current and future contents and dependencies.",
			].join("\n");

			const confirmed = await options.confirm({
				projectDirectory,
				workflowDirectory,
				files,
				title: "Trust project workflow folder?",
				message,
			});

			if (confirmed) {await setProjectWorkflowTrustState(options.approvalDirectory, projectDirectory, "trusted");}

			return { state: confirmed ? "trusted" : await getProjectWorkflowTrustState(options.approvalDirectory, projectDirectory), projectDirectory, workflowDirectory, files, confirmed };
		},
		async block() {
			await setProjectWorkflowTrustState(options.approvalDirectory, projectDirectory, "blocked");

			return { state: "blocked", projectDirectory, workflowDirectory, files: (await discoverProjectWorkflowFiles(projectDirectory)).map((file) => file.relativePath) };
		},
		async reset() {
			await setProjectWorkflowTrustState(options.approvalDirectory, projectDirectory, "untrusted");

			return { state: "untrusted", projectDirectory, workflowDirectory, files: (await discoverProjectWorkflowFiles(projectDirectory)).map((file) => file.relativePath) };
		},
		async run(workflowName, args = {}, signal, observer) {
			if (options.backend === undefined) {throw new Error("A workflow backend is required to run project workflows.");}

			if (workflowName.trim() === "") {throw new Error("A workflow name is required.");}

			const runSignal = signal ?? new AbortController().signal;

			if (runSignal.aborted) {throw workflowAbortError(runSignal);}

			const definition = await findTrustedProjectWorkflowDefinition(projectDirectory, options.approvalDirectory, workflowName);

			if (runSignal.aborted) {throw workflowAbortError(runSignal);}

			if (definition === undefined) {
				throw new Error(`No trusted project workflow named "${workflowName}" was found. List the project workflows to inspect available workflows.`);
			}

			return runWorkflowDefinition({ backend: options.backend, workflowName, definition, args, signal: runSignal, observer });
		},
	};
}
