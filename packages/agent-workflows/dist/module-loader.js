var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
const WORKFLOW_FILE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);
const SNAPSHOT_QUERY = "pi-workflow-snapshot";
const CONTENT_QUERY = "pi-workflow-sha256";
let persistentLoaderState;
function isObject(value) {
    return value !== null && typeof value === "object";
}
function isNodeError(error) {
    return isObject(error) && "code" in error && typeof error.code === "string";
}
function loaderState() {
    if (persistentLoaderState === undefined) {
        persistentLoaderState = { hooksRegistered: false, snapshots: new Map(), snapshotContext: new AsyncLocalStorage() };
    }
    return persistentLoaderState;
}
/** Run workflow code with an async context that pins CJS deferred imports to its source snapshot. */
export function runInWorkflowSnapshot(snapshotId, operation) {
    return loaderState().snapshotContext.run(snapshotId, operation);
}
function isInside(parent, child) {
    const path = relative(parent, child);
    return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}
function normalizedPath(path) {
    const absolutePath = resolve(path);
    return process.platform === "win32" ? absolutePath.toLowerCase() : absolutePath;
}
function isWorkflowScript(path) {
    return WORKFLOW_FILE_EXTENSIONS.has(extname(path).toLowerCase()) && !/\.d\.(?:ts|mts|cts)$/i.test(path);
}
function assertWorkflowPath(path, projectDirectory, requireFile) {
    const workflowDirectory = join(projectDirectory, ".agents", "workflows");
    if (!isInside(workflowDirectory, resolve(path))) {
        throw new Error(`Workflow path escaped its project directory: ${path}`);
    }
    const components = relative(projectDirectory, resolve(path)).split(sep).filter(Boolean);
    let current = projectDirectory;
    for (let index = 0; index < components.length; index++) {
        current = join(current, components[index]);
        const stat = lstatSync(current);
        if (stat.isSymbolicLink()) {
            throw new Error(`Refusing symlinked workflow path: ${current}`);
        }
        const isLast = index === components.length - 1;
        if (isLast && requireFile && !stat.isFile()) {
            throw new Error(`Workflow path is no longer a regular file: ${current}`);
        }
        if (!isLast && !stat.isDirectory()) {
            throw new Error(`Workflow path is no longer a directory: ${current}`);
        }
    }
}
function assertNoSymlinkAncestors(path, projectDirectory) {
    const components = relative(projectDirectory, resolve(path)).split(sep).filter(Boolean);
    let current = projectDirectory;
    for (const component of components) {
        current = join(current, component);
        let stat;
        try {
            stat = lstatSync(current);
        }
        catch (error) {
            if (isNodeError(error) && error.code === "ENOENT") {
                return;
            }
            throw error;
        }
        if (stat.isSymbolicLink()) {
            throw new Error(`Refusing symlinked workflow path: ${current}`);
        }
    }
}
function workflowCandidate(specifier, parentURL) {
    try {
        if (specifier.startsWith("file:")) {
            return fileURLToPath(new URL(specifier));
        }
        if (specifier.startsWith("./") || specifier.startsWith("../")) {
            if (parentURL === undefined || !parentURL.startsWith("file:")) {
                return undefined;
            }
            return fileURLToPath(new URL(specifier, parentURL));
        }
    }
    catch {
        return undefined;
    }
    return undefined;
}
function snapshotIdFromUrl(url) {
    if (url === undefined || !url.startsWith("file:")) {
        return undefined;
    }
    try {
        return new URL(url).searchParams.get(SNAPSHOT_QUERY) ?? undefined;
    }
    catch {
        return undefined;
    }
}
function knownWorkflowPath(state, path) {
    const absolutePath = resolve(path);
    const pathRoot = parse(absolutePath).root;
    const components = relative(pathRoot, absolutePath).split(sep).filter(Boolean);
    for (let index = 0; index + 1 < components.length; index++) {
        const agentsName = process.platform === "win32" ? components[index].toLowerCase() : components[index];
        const workflowsName = process.platform === "win32" ? components[index + 1].toLowerCase() : components[index + 1];
        if (agentsName === ".agents" && workflowsName === "workflows") {
            return true;
        }
    }
    for (const snapshot of state.snapshots.values()) {
        if (isInside(snapshot.workflowDirectory, absolutePath)) {
            return true;
        }
    }
    return false;
}
function snapshotForParent(state, parentURL) {
    if (parentURL === undefined || !parentURL.startsWith("file:")) {
        return undefined;
    }
    const id = snapshotIdFromUrl(parentURL);
    if (id !== undefined) {
        return state.snapshots.get(id);
    }
    const inheritedId = state.snapshotContext.getStore();
    const inheritedSnapshot = inheritedId === undefined ? undefined : state.snapshots.get(inheritedId);
    if (inheritedSnapshot !== undefined) {
        try {
            const parentPath = normalizedPath(fileURLToPath(new URL(parentURL)));
            if (inheritedSnapshot.byPath.has(parentPath)) {
                return inheritedSnapshot;
            }
        }
        catch {
            return undefined;
        }
    }
    try {
        const parentPath = normalizedPath(fileURLToPath(new URL(parentURL)));
        const snapshots = [...state.snapshots.values()].filter((snapshot) => snapshot.byPath.has(parentPath));
        const importing = snapshots.filter((snapshot) => snapshot.initialImporting);
        // CommonJS parent URLs omit the query that identifies their source snapshot. Prefer the
        // snapshot currently being imported, otherwise bind only a uniquely owned parent path.
        if (importing.length === 1) {
            return importing[0];
        }
        if (importing.length > 1) {
            return undefined;
        }
        return snapshots.length === 1 ? snapshots[0] : undefined;
    }
    catch {
        return undefined;
    }
}
function contentAddressedUrl(path, baseUrl, snapshot, source) {
    const url = new URL(baseUrl || pathToFileURL(path).href);
    url.searchParams.set(SNAPSHOT_QUERY, snapshot.id);
    url.searchParams.set(CONTENT_QUERY, source.sha256);
    return url.href;
}
/** Validate that a deferred import still points to the exact bytes captured for this run. */
function assertCurrentSnapshotSource(path, snapshot, source) {
    assertWorkflowPath(path, snapshot.projectDirectory, true);
    if (snapshot.initialImporting) {
        return;
    }
    const current = readFileSync(path);
    if (createHash("sha256").update(current).digest("hex") !== source.sha256) {
        throw new Error(`Workflow contents changed after this run's source snapshot was captured; start a new run to load the updated file: ${path}`);
    }
    assertWorkflowPath(path, snapshot.projectDirectory, true);
}
function snapshotSourceUrl(path, baseUrl, snapshot, source) {
    assertCurrentSnapshotSource(path, snapshot, source);
    return contentAddressedUrl(path, baseUrl, snapshot, source);
}
function registerPersistentHooks(state) {
    if (state.hooksRegistered) {
        return;
    }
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
                        assertNoSymlinkAncestors(candidatePath, relevantSnapshot.projectDirectory);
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
                if (!resolved.url.startsWith("file:")) {
                    return resolved;
                }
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
                let path;
                try {
                    const parsed = new URL(url);
                    if (parsed.protocol !== "file:") {
                        return nextLoad(url, context);
                    }
                    path = fileURLToPath(parsed);
                }
                catch {
                    return nextLoad(url, context);
                }
                const explicitId = snapshotIdFromUrl(url);
                const snapshot = explicitId === undefined ? undefined : state.snapshots.get(explicitId);
                if (snapshot !== undefined && isInside(snapshot.workflowDirectory, resolve(path))) {
                    const source = snapshot.byPath.get(normalizedPath(path));
                    if (source === undefined) {
                        if (isWorkflowScript(path)) {
                            throw new Error(`Workflow module is not part of this run's source snapshot: ${path}`);
                        }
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
    }
    catch (error) {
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
 * @param projectDirectory Root directory that owns the `.agents/workflows` tree.
 * @returns One imported-module result per input file, including its namespace or import error.
 * @throws {Error} If the persistent Node loader hook cannot be registered.
 */
export async function importWorkflowModuleSnapshots(files, projectDirectory) {
    if (files.length === 0) {
        return [];
    }
    const directory = resolve(projectDirectory);
    const workflowDirectory = join(directory, ".agents", "workflows");
    const byPath = new Map(files.map((file) => [normalizedPath(file.path), file]));
    const fileSet = files
        .map((file) => `${file.relativePath}\0${file.sha256}`)
        .sort()
        .join("\n");
    const id = createHash("sha256").update(directory).update("\0").update(fileSet).digest("hex");
    const snapshot = { id, projectDirectory: directory, workflowDirectory, byPath, initialImporting: true };
    const state = loaderState();
    state.snapshots.set(id, snapshot);
    registerPersistentHooks(state);
    const imported = [];
    try {
        // Node's CommonJS cache keys by resolved filename, not the content-addressed file URL query.
        const workflowRequire = createRequire(join(directory, "package.json"));
        for (const file of files) {
            assertWorkflowPath(file.path, directory, true);
            delete workflowRequire.cache[resolve(file.path)];
            delete workflowRequire.cache[realpathSync(file.path)];
        }
        for (const file of files) {
            try {
                assertWorkflowPath(file.path, directory, true);
                const url = contentAddressedUrl(file.path, pathToFileURL(file.path).href, snapshot, file);
                const namespaceValue = await state.snapshotContext.run(snapshot.id, () => import(__rewriteRelativeImportExtension(url)));
                if (!isObject(namespaceValue)) {
                    throw new Error(`Workflow module returned an invalid namespace: ${file.relativePath}`);
                }
                imported.push({ file: file.relativePath, snapshotId: snapshot.id, namespace: namespaceValue });
            }
            catch (error) {
                imported.push({ file: file.relativePath, snapshotId: snapshot.id, error: error instanceof Error ? error.message : String(error) });
            }
        }
        return imported;
    }
    finally {
        snapshot.initialImporting = false;
    }
}
//# sourceMappingURL=module-loader.js.map