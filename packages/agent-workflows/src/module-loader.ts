import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const WORKFLOW_FILE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);
const SNAPSHOT_QUERY = "pi-workflow-snapshot";
const CONTENT_QUERY = "pi-workflow-sha256";
let persistentLoaderState: WorkflowLoaderState | undefined;

export interface WorkflowSourceFile {
	path: string;
	relativePath: string;
	sha256: string;
	source: Uint8Array;
}

export interface ImportedWorkflowModule {
	file: string;
	snapshotId: string;
	namespace?: object;
	error?: string;
}

interface WorkflowSnapshot {
	id: string;
	workflowDirectory: string;
	/** Root used for containment and symlink checks; may be the project root or workflow root. */
	pathBoundary: string;
	byPath: Map<string, WorkflowSourceFile>;
	initialImporting: boolean;
}

interface WorkflowLoaderState {
	hooksRegistered: boolean;
	snapshots: Map<string, WorkflowSnapshot>;
	snapshotContext: AsyncLocalStorage<string>;
}

function isObject(value: unknown): value is object {
	return value !== null && typeof value === "object";
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
	return isObject(error) && "code" in error && typeof error.code === "string";
}

function loaderState(): WorkflowLoaderState {
	if (persistentLoaderState === undefined) {
		persistentLoaderState = { hooksRegistered: false, snapshots: new Map(), snapshotContext: new AsyncLocalStorage<string>() };
	}

	return persistentLoaderState;
}

/** Run workflow code with an async context that pins CJS deferred imports to its source snapshot. */
export function runInWorkflowSnapshot<T>(snapshotId: string, operation: () => T): T {
	return loaderState().snapshotContext.run(snapshotId, operation);
}

function isInside(parent: string, child: string): boolean {
	const path = relative(parent, child);

	return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function normalizedPath(path: string): string {
	const absolutePath = resolve(path);

	return process.platform === "win32" ? absolutePath.toLowerCase() : absolutePath;
}

function isWorkflowScript(path: string): boolean {
	return WORKFLOW_FILE_EXTENSIONS.has(extname(path).toLowerCase()) && !/\.d\.(?:ts|mts|cts)$/i.test(path);
}

/**
 * Validate a workflow path against its source root and filesystem boundary.
 *
 * The resolved path must be inside both `workflowDirectory` and `pathBoundary`. Every component
 * from the boundary to the target is checked with `lstatSync` so symlinks are rejected; intermediate
 * components must be directories. When `requireFile` is true, the target must be a regular file. When
 * false, the boundary itself may be the target if it is a regular directory. Callers should pass an
 * ancestor as `pathBoundary` (it defaults to `workflowDirectory`).
 *
 * @param path Candidate workflow file or directory to validate.
 * @param workflowDirectory Root of the allowed workflow source tree.
 * @param requireFile Whether the target must be a regular file rather than the boundary directory.
 * @param pathBoundary Ancestor from which to walk and check path components; defaults to the workflow root.
 * @throws {Error} If the path escapes either root, traverses a symlink, or has an unexpected file type.
 */
function assertWorkflowPath(path: string, workflowDirectory: string, requireFile: boolean, pathBoundary = workflowDirectory): void {
	const absolutePath = resolve(path);
	const relativePath = relative(pathBoundary, absolutePath);

	if (!isInside(workflowDirectory, absolutePath) || !isInside(pathBoundary, absolutePath) || (relativePath === "" && requireFile)) {throw new Error(`Workflow path escaped its workflow directory: ${path}`);}

	if (relativePath === "") {
		const stat = lstatSync(absolutePath);

		if (stat.isSymbolicLink() || !stat.isDirectory()) {throw new Error(`Workflow path is no longer a regular directory: ${absolutePath}`);}

		return;
	}

	const components = relativePath.split(sep).filter(Boolean);
	let current = pathBoundary;

	for (let index = 0; index < components.length; index++) {
		current = join(current, components[index]);
		const stat = lstatSync(current);

		if (stat.isSymbolicLink()) {throw new Error(`Refusing symlinked workflow path: ${current}`);}

		const isLast = index === components.length - 1;

		if (isLast && requireFile && !stat.isFile()) {throw new Error(`Workflow path is no longer a regular file: ${current}`);}

		if (!isLast && !stat.isDirectory()) {throw new Error(`Workflow path is no longer a directory: ${current}`);}
	}
}

function assertNoSymlinkAncestors(path: string, pathBoundary: string): void {
	const components = relative(pathBoundary, resolve(path)).split(sep).filter(Boolean);
	let current = pathBoundary;

	for (const component of components) {
		current = join(current, component);
		let stat;

		try {
			stat = lstatSync(current);
		} catch (error) {
			if (isNodeError(error) && error.code === "ENOENT") {return;}

			throw error;
		}

		if (stat.isSymbolicLink()) {throw new Error(`Refusing symlinked workflow path: ${current}`);}
	}
}

function workflowCandidate(specifier: string, parentURL: string | undefined): string | undefined {
	try {
		if (specifier.startsWith("file:")) {return fileURLToPath(new URL(specifier));}

		if (specifier.startsWith("./") || specifier.startsWith("../")) {
			if (parentURL === undefined || !parentURL.startsWith("file:")) {return undefined;}

			return fileURLToPath(new URL(specifier, parentURL));
		}
	} catch {
		return undefined;
	}

	return undefined;
}

function snapshotIdFromUrl(url: string | undefined): string | undefined {
	if (url === undefined || !url.startsWith("file:")) {return undefined;}

	try { return new URL(url).searchParams.get(SNAPSHOT_QUERY) ?? undefined; }
	catch { return undefined; }
}

function knownWorkflowPath(state: WorkflowLoaderState, path: string): boolean {
	const absolutePath = resolve(path);
	const pathRoot = parse(absolutePath).root;
	const components = relative(pathRoot, absolutePath).split(sep).filter(Boolean);

	for (let index = 0; index + 1 < components.length; index++) {
		const agentsName = process.platform === "win32" ? components[index].toLowerCase() : components[index];
		const workflowsName = process.platform === "win32" ? components[index + 1].toLowerCase() : components[index + 1];

		if (agentsName === ".agents" && workflowsName === "workflows") {return true;}
	}

	for (const snapshot of state.snapshots.values()) {
		if (isInside(snapshot.workflowDirectory, absolutePath)) {return true;}
	}

	return false;
}

function snapshotForParent(state: WorkflowLoaderState, parentURL: string | undefined): WorkflowSnapshot | undefined {
	if (parentURL === undefined || !parentURL.startsWith("file:")) {return undefined;}

	const id = snapshotIdFromUrl(parentURL);

	if (id !== undefined) {return state.snapshots.get(id);}

	const inheritedId = state.snapshotContext.getStore();
	const inheritedSnapshot = inheritedId === undefined ? undefined : state.snapshots.get(inheritedId);

	if (inheritedSnapshot !== undefined) {
		try {
			const parentPath = normalizedPath(fileURLToPath(new URL(parentURL)));

			if (inheritedSnapshot.byPath.has(parentPath)) {return inheritedSnapshot;}
		} catch {return undefined;}
	}

	try {
		const parentPath = normalizedPath(fileURLToPath(new URL(parentURL)));
		const snapshots = [...state.snapshots.values()].filter((snapshot) => snapshot.byPath.has(parentPath));
		const importing = snapshots.filter((snapshot) => snapshot.initialImporting);

		// CommonJS parent URLs omit the query that identifies their source snapshot. Prefer the
		// snapshot currently being imported, otherwise bind only a uniquely owned parent path.
		if (importing.length === 1) {return importing[0];}

		if (importing.length > 1) {return undefined;}

		return snapshots.length === 1 ? snapshots[0] : undefined;
	} catch {return undefined;}
}

function contentAddressedUrl(path: string, baseUrl: string, snapshot: WorkflowSnapshot, source: WorkflowSourceFile): string {
	const url = new URL(baseUrl || pathToFileURL(path).href);
	url.searchParams.set(SNAPSHOT_QUERY, snapshot.id);
	url.searchParams.set(CONTENT_QUERY, source.sha256);

	return url.href;
}

/** Validate that a deferred import still points to the exact bytes captured for this run. */
function assertCurrentSnapshotSource(path: string, snapshot: WorkflowSnapshot, source: WorkflowSourceFile): void {
	assertWorkflowPath(path, snapshot.workflowDirectory, true, snapshot.pathBoundary);

	if (snapshot.initialImporting) {return;}

	const current = readFileSync(path);

	if (createHash("sha256").update(current).digest("hex") !== source.sha256) {
		throw new Error(`Workflow contents changed after this run's source snapshot was captured; start a new run to load the updated file: ${path}`);
	}

	assertWorkflowPath(path, snapshot.workflowDirectory, true, snapshot.pathBoundary);
}

function snapshotSourceUrl(path: string, baseUrl: string, snapshot: WorkflowSnapshot, source: WorkflowSourceFile): string {
	assertCurrentSnapshotSource(path, snapshot, source);

	return contentAddressedUrl(path, baseUrl, snapshot, source);
}

function registerPersistentHooks(state: WorkflowLoaderState): void {
	if (state.hooksRegistered) {return;}

	// Keep the hook and per-run source snapshots for the process lifetime: workflow code may
	// schedule dynamic imports that run after the initial module import has completed.
	state.hooksRegistered = true;

	try {
		registerHooks({
			resolve(specifier, context, nextResolve) {
				const explicitId = snapshotIdFromUrl(specifier);
				const parentSnapshot = snapshotForParent(state, context.parentURL);
				const snapshot = explicitId === undefined ? parentSnapshot : state.snapshots.get(explicitId);
				const candidate = workflowCandidate(specifier, context.parentURL);

				if (candidate !== undefined) {
					const candidatePath = resolve(candidate);
					const relevantSnapshot = snapshot;

					if (relevantSnapshot !== undefined && isInside(relevantSnapshot.workflowDirectory, candidatePath)) {
						assertNoSymlinkAncestors(candidatePath, relevantSnapshot.pathBoundary);
						const source = relevantSnapshot.byPath.get(normalizedPath(candidatePath));

						if (source !== undefined) {
							return {
								url: snapshotSourceUrl(candidatePath, specifier.startsWith("file:") ? specifier : pathToFileURL(candidatePath).href, relevantSnapshot, source),
								shortCircuit: true,
							};
						}

						if (isWorkflowScript(candidatePath)) {
							throw new Error(`Workflow module is not part of this run's source snapshot: ${candidatePath}`);
						}
					}

					if (knownWorkflowPath(state, candidatePath) && isWorkflowScript(candidatePath)) {
						throw new Error(`Workflow import has no matching run snapshot: ${candidatePath}`);
					}
				}

				const resolved = nextResolve(specifier, context);

				if (!resolved.url.startsWith("file:")) {return resolved;}

				const resolvedPath = fileURLToPath(new URL(resolved.url));
				const relevantSnapshot = snapshot;

				if (relevantSnapshot !== undefined && isInside(relevantSnapshot.workflowDirectory, resolve(resolvedPath))) {
					const source = relevantSnapshot.byPath.get(normalizedPath(resolvedPath));

					if (source !== undefined) {
						return {
							...resolved,
							url: snapshotSourceUrl(resolvedPath, resolved.url, relevantSnapshot, source),
						};
					}

					if (isWorkflowScript(resolvedPath)) {
						throw new Error(`Workflow module is not part of this run's source snapshot: ${resolvedPath}`);
					}
				}

				if (knownWorkflowPath(state, resolvedPath) && isWorkflowScript(resolvedPath)) {
					throw new Error(`Workflow import has no matching run snapshot: ${resolvedPath}`);
				}

				return resolved;
			},
			load(url, context, nextLoad) {
				let path: string;

				try {
					const parsed = new URL(url);

					if (parsed.protocol !== "file:") {return nextLoad(url, context);}

					path = fileURLToPath(parsed);
				} catch {
					return nextLoad(url, context);
				}

				const explicitId = snapshotIdFromUrl(url);
				const snapshot = explicitId === undefined ? undefined : state.snapshots.get(explicitId);

				if (snapshot !== undefined && isInside(snapshot.workflowDirectory, resolve(path))) {
					const source = snapshot.byPath.get(normalizedPath(path));

					if (source === undefined) {
						if (isWorkflowScript(path)) {throw new Error(`Workflow module is not part of this run's source snapshot: ${path}`);}

						return nextLoad(url, context);
					}

					assertCurrentSnapshotSource(path, snapshot, source);
					const parsed = new URL(url);

					if (parsed.searchParams.get(CONTENT_QUERY) !== source.sha256) {
						throw new Error(`Workflow module URL does not match its captured source: ${path}`);
					}

					// Use Node's format determination, but never its source bytes for a workflow module.
					const loaded = nextLoad(url, context);

					return { ...loaded, source: source.source, shortCircuit: true };
				}

				if (knownWorkflowPath(state, path) && isWorkflowScript(path)) {
					throw new Error(`Workflow import has no matching run snapshot: ${path}`);
				}

				return nextLoad(url, context);
			},
		});
	} catch (error) {
		state.hooksRegistered = false;
		throw error;
	}
}

/**
 * Import the exact source buffers returned by workflow discovery under a content-addressed per-run snapshot.
 *
 * A persistent synchronous Node loader hook preserves file URLs and relative imports while keeping deferred imports inside
 * that run's discovered source set. Individual module import failures are returned on their corresponding result entries;
 * failure to register the loader hook rejects the operation.
 *
 * @param files Discovered workflow source files whose bytes and hashes have already been captured.
 * @param workflowDirectory Root directory that owns the workflow source tree; imported files must be inside it.
 * @param pathBoundary Optional ancestor used as the containment and symlink-check root. Paths must also remain inside this directory; for project workflows this is typically the project root, so ancestors such as `.agents/` are checked. Defaults to `workflowDirectory` for standalone workflow directories.
 * @returns One imported-module result per input file, including its namespace or import error.
 * @throws {Error} If the persistent Node loader hook cannot be registered.
 */
export async function importWorkflowModuleSnapshots(
	files: ReadonlyArray<WorkflowSourceFile>,
	workflowDirectoryInput: string,
	pathBoundaryInput?: string,
): Promise<Array<ImportedWorkflowModule>> {
	if (files.length === 0) {return [];}

	const workflowDirectory = resolve(workflowDirectoryInput);
	const pathBoundary = resolve(pathBoundaryInput ?? workflowDirectory);
	const byPath = new Map(files.map((file) => [normalizedPath(file.path), file]));

	const fileSet = files
		.map((file) => `${file.relativePath}\0${file.sha256}`)
		.sort()
		.join("\n");

	const id = createHash("sha256").update(workflowDirectory).update("\0").update(fileSet).digest("hex");
	const snapshot: WorkflowSnapshot = { id, workflowDirectory, pathBoundary, byPath, initialImporting: true };
	const state = loaderState();
	state.snapshots.set(id, snapshot);
	registerPersistentHooks(state);

	const imported: Array<ImportedWorkflowModule> = [];

	try {
		// Node's CommonJS cache keys by resolved filename, not the content-addressed file URL query.
		const workflowRequire = createRequire(join(workflowDirectory, "package.json"));

		for (const file of files) {
			assertWorkflowPath(file.path, workflowDirectory, true, pathBoundary);
			delete workflowRequire.cache[resolve(file.path)];
			delete workflowRequire.cache[realpathSync(file.path)];
		}

		for (const file of files) {
			try {
				assertWorkflowPath(file.path, workflowDirectory, true, pathBoundary);
				const url = contentAddressedUrl(file.path, pathToFileURL(file.path).href, snapshot, file);
				const namespaceValue: unknown = await state.snapshotContext.run(snapshot.id, () => import(url));

				if (!isObject(namespaceValue)) {throw new Error(`Workflow module returned an invalid namespace: ${file.relativePath}`);}

				imported.push({ file: file.relativePath, snapshotId: snapshot.id, namespace: namespaceValue });
			} catch (error) {
				imported.push({ file: file.relativePath, snapshotId: snapshot.id, error: error instanceof Error ? error.message : String(error) });
			}
		}

		return imported;
	} finally {
		snapshot.initialImporting = false;
	}
}
