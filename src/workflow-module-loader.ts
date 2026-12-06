/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-readable-spacing, anti-slop/no-unsafe-dictionary-type, quality/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, quality/no-known-value-widening, anti-slop/no-unknown-parameters, typescript/no-unsafe-assignment */
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";

export interface WorkflowSourceFile {
	path: string;
	relativePath: string;
}

export interface ImportedWorkflowModule {
	file: string;
	namespace?: Record<string, unknown>;
	error?: string;
}

/** Identify workflow files that must be loaded through Node's CommonJS require cache. */
function isCommonJsWorkflow(path: string): boolean {
	const extension = extname(path).toLowerCase();
	return extension === ".cjs" || extension === ".cts";
}

/** Adapt a CommonJS export value to the namespace shape used by ESM imports. */
function commonJsNamespace(value: unknown): Record<string, unknown> {
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		const namespace: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			namespace[key] = entry;
		}
		namespace.default = value;
		return namespace;
	}
	return { default: value };
}

/**
 * Import every discovered workflow module and return either its exports or a per-file error.
 *
 * CommonJS modules are cache-invalidated before loading. ESM modules receive a unique
 * query string so edits are reloaded during the same process. This loader deliberately
 * does not perform approval, hashing, or symlink checks; the caller has already made the
 * workspace-level permission decision.
 */
export async function importWorkflowModules(
	files: ReadonlyArray<WorkflowSourceFile>,
	projectDirectory: string,
): Promise<Array<ImportedWorkflowModule>> {
	const reloadKey = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}`;
	const workflowRequire = createRequire(join(projectDirectory, "package.json"));
	const imported: Array<ImportedWorkflowModule> = [];

	for (const file of files) {
		try {
			if (isCommonJsWorkflow(file.path)) {
				delete workflowRequire.cache[file.path];
				const namespace = commonJsNamespace(workflowRequire(file.path));
				imported.push({ file: file.relativePath, namespace });
				continue;
			}

			const url = pathToFileURL(file.path);
			url.searchParams.set("pi-workflow-reload", reloadKey);
			const namespace = await import(url.href);
			imported.push({ file: file.relativePath, namespace });
		} catch (error) {
			imported.push({
				file: file.relativePath,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return imported;
}
