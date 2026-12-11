import type { WorkflowRunOutcome } from "./execution.ts";
export interface WorkflowAgentOptions {
    presetId: string;
    label?: string;
}
export interface WorkflowContext {
    /** The signal for the current workflow invocation. */
    signal: AbortSignal;
    /** Start one backend run and return its text report, or null when no usable report exists. */
    agent(prompt: string, options: WorkflowAgentOptions): Promise<string | null>;
    /** Run calls concurrently; ordinary per-call failures are returned as null. */
    parallel<T>(calls: ReadonlyArray<() => T | Promise<T>>): Promise<Array<T | null>>;
}
export interface WorkflowDefinition<TInput = unknown, TResult = unknown> {
    name: string;
    description: string;
    run: (input: TInput | undefined, context: WorkflowContext) => TResult | Promise<TResult>;
}
/** Validate and freeze a workflow definition for a project-local workflow module. */
export declare function defineWorkflow<TInput = unknown, TResult = unknown>(definition: WorkflowDefinition<TInput, TResult>): WorkflowDefinition<TInput, TResult>;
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
/** Discover supported project workflow source snapshots without evaluating any modules. */
export declare function discoverProjectWorkflowFiles(cwd: string): Promise<Array<WorkflowFileInfo>>;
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
export interface WorkflowBackendRun {
    /** Resolve to a text report, null when no usable report exists, or reject on failure. */
    waitForReport(): Promise<string | null>;
    /** Idempotently cancel only this handle's run. */
    cancel(): Promise<void>;
}
/** The host supplies its agent implementation; the workflows package knows no Pi or Durable types. */
export interface WorkflowBackend {
    start(prompt: string, options: WorkflowAgentOptions, signal: AbortSignal): Promise<WorkflowBackendRun>;
    /** Classify host-specific fatal failures; unclassified failures become null only when handled by `ctx.parallel()`. */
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
    run(workflowName: string, args?: unknown, signal?: AbortSignal): Promise<WorkflowRunOutcome>;
}
export declare function getProjectWorkflowTrustState(approvalDirectory: string, projectDirectory: string): Promise<WorkflowTrustState>;
export declare function setProjectWorkflowTrustState(approvalDirectory: string, projectDirectory: string, state: "trusted" | "blocked" | "untrusted"): Promise<void>;
export declare function listProjectWorkflows(projectDirectoryInput: string, approvalDirectory: string): Promise<ProjectWorkflowListing>;
export declare function loadTrustedProjectWorkflowDefinitions(projectDirectoryInput: string, approvalDirectory: string): Promise<Array<WorkflowDefinition>>;
export declare function createWorkflowManager(options: WorkflowManagerOptions): WorkflowManager;
export {};
//# sourceMappingURL=project-workflows.d.ts.map