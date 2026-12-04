import { lstatSync, realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const WORKFLOW_FILE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);
const SNAPSHOT_QUERY = "pi-workflow-snapshot";
const CONTENT_QUERY = "pi-workflow-sha256";

export interface WorkflowSourceFile {
	path: string;
	relativePath: string;
	sha256: string;
	source: Buffer;
}

export interface ImportedWorkflowModule {
	file: string;
	namespace?: Record<string, unknown>;
	error?: string;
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

/** Fail closed if a path in the discovered workflow tree is now a symlink or is no longer a file. */
function assertWorkflowPath(path: string, projectDirectory: string, requireFile: boolean): void {
	const workflowDirectory = join(projectDirectory, ".agents", "workflows");
	if (!isInside(workflowDirectory, resolve(path))) throw new Error(`Workflow path escaped its project directory: ${path}`);
	const components = relative(projectDirectory, resolve(path)).split(sep).filter(Boolean);
	let current = projectDirectory;
	for (let index = 0; index < components.length; index++) {
		current = join(current, components[index]!);
		const stat = lstatSync(current);
		if (stat.isSymbolicLink()) throw new Error(`Refusing symlinked workflow path: ${current}`);
		const isLast = index === components.length - 1;
		if (isLast && requireFile && !stat.isFile()) throw new Error(`Workflow path is no longer a regular file: ${current}`);
		if (!isLast && !stat.isDirectory()) throw new Error(`Workflow path is no longer a directory: ${current}`);
	}
}

function assertNoSymlinkAncestors(path: string, projectDirectory: string): void {
	const components = relative(projectDirectory, resolve(path)).split(sep).filter(Boolean);
	let current = projectDirectory;
	for (const component of components) {
		current = join(current, component);
		let stat;
		try {
			stat = lstatSync(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		if (stat.isSymbolicLink()) throw new Error(`Refusing symlinked workflow path: ${current}`);
	}
}

function workflowCandidate(specifier: string, parentURL: string | undefined): string | undefined {
	try {
		if (specifier.startsWith("file:")) return fileURLToPath(new URL(specifier));
		if (specifier.startsWith("./") || specifier.startsWith("../")) {
			if (parentURL === undefined || !parentURL.startsWith("file:")) return undefined;
			return fileURLToPath(new URL(specifier, parentURL));
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function contentAddressedUrl(path: string, search: string, snapshot: string, sha256: string): string {
	const url = new URL(search || pathToFileURL(path).href);
	url.searchParams.set(SNAPSHOT_QUERY, snapshot);
	url.searchParams.set(CONTENT_QUERY, sha256);
	return url.href;
}

/**
 * Import the exact source buffers returned by workflow discovery. A synchronous Node loader hook
 * preserves file URLs (and therefore relative/bare import semantics) while supplying those buffers
 * instead of reopening the workflow paths for evaluation.
 */
export async function importWorkflowModuleSnapshots(
	files: readonly WorkflowSourceFile[],
	projectDirectory: string,
): Promise<ImportedWorkflowModule[]> {
	if (files.length === 0) return [];
	const directory = resolve(projectDirectory);
	const workflowDirectory = join(directory, ".agents", "workflows");
	const byPath = new Map(files.map((file) => [normalizedPath(file.path), file]));
	const snapshot = files
		.map((file) => `${file.relativePath}\0${file.sha256}`)
		.sort()
		.join("\n");
	// The snapshot ID invalidates all module identities when any approved workflow file changes.
	const snapshotId = await import("node:crypto").then(({ createHash }) => createHash("sha256").update(snapshot).digest("hex"));

	// Node's CommonJS cache keys by resolved filename, not the content-addressed file URL query.
	const workflowRequire = createRequire(join(directory, "package.json"));
	for (const file of files) {
		assertWorkflowPath(file.path, directory, true);
		delete workflowRequire.cache[resolve(file.path)];
		delete workflowRequire.cache[realpathSync(file.path)];
	}

	const hooks = registerHooks({
		resolve(specifier, context, nextResolve) {
			const candidate = workflowCandidate(specifier, context.parentURL);
			if (candidate !== undefined && isInside(workflowDirectory, resolve(candidate))) {
				assertNoSymlinkAncestors(candidate, directory);
				const source = byPath.get(normalizedPath(candidate));
				if (source !== undefined) {
					assertWorkflowPath(candidate, directory, true);
					return {
						url: contentAddressedUrl(candidate, specifier.startsWith("file:") ? specifier : pathToFileURL(candidate).href, snapshotId, source.sha256),
						shortCircuit: true,
					};
				}
				if (isWorkflowScript(candidate)) {
					throw new Error(`Workflow module is not part of the approved file set: ${candidate}`);
				}
			}

			const resolved = nextResolve(specifier, context);
			if (!resolved.url.startsWith("file:")) return resolved;
			const resolvedPath = fileURLToPath(new URL(resolved.url));
			if (!isInside(workflowDirectory, resolve(resolvedPath))) return resolved;
			assertWorkflowPath(resolvedPath, directory, true);
			const source = byPath.get(normalizedPath(resolvedPath));
			if (source === undefined) {
				if (isWorkflowScript(resolvedPath)) {
					throw new Error(`Workflow module is not part of the approved file set: ${resolvedPath}`);
				}
				return resolved;
			}
			return {
				...resolved,
				url: contentAddressedUrl(resolvedPath, resolved.url, snapshotId, source.sha256),
			};
		},
		load(url, context, nextLoad) {
			let path: string;
			try {
				const parsed = new URL(url);
				if (parsed.protocol !== "file:") return nextLoad(url, context);
				path = fileURLToPath(parsed);
			} catch {
				return nextLoad(url, context);
			}
			if (!isInside(workflowDirectory, resolve(path))) return nextLoad(url, context);
			const source = byPath.get(normalizedPath(path));
			if (source === undefined) {
				if (isWorkflowScript(path)) throw new Error(`Workflow module is not part of the approved file set: ${path}`);
				return nextLoad(url, context);
			}
			assertWorkflowPath(path, directory, true);
			const parsed = new URL(url);
			if (parsed.searchParams.get(SNAPSHOT_QUERY) !== snapshotId || parsed.searchParams.get(CONTENT_QUERY) !== source.sha256) {
				throw new Error(`Workflow module URL does not match the approved source snapshot: ${path}`);
			}
			// Use Node's format determination, but never its source bytes for a workflow module.
			const loaded = nextLoad(url, context);
			return { ...loaded, source: source.source, shortCircuit: true };
		},
	});

	try {
		const imported: ImportedWorkflowModule[] = [];
		for (const file of files) {
			try {
				assertWorkflowPath(file.path, directory, true);
				const url = contentAddressedUrl(file.path, pathToFileURL(file.path).href, snapshotId, file.sha256);
				imported.push({ file: file.relativePath, namespace: await import(url) as Record<string, unknown> });
			} catch (error) {
				imported.push({ file: file.relativePath, error: error instanceof Error ? error.message : String(error) });
			}
		}
		return imported;
	} finally {
		hooks.deregister();
	}
}
