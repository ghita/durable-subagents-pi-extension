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
/** Run workflow code with an async context that pins CJS deferred imports to its source snapshot. */
export declare function runInWorkflowSnapshot<T>(snapshotId: string, operation: () => T): T;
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
export declare function importWorkflowModuleSnapshots(files: ReadonlyArray<WorkflowSourceFile>, projectDirectory: string): Promise<Array<ImportedWorkflowModule>>;
//# sourceMappingURL=module-loader.d.ts.map