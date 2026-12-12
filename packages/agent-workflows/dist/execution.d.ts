import type { WorkflowBackend } from "./project-workflows.ts";
export type WorkflowJsonValue = null | boolean | number | string | Array<WorkflowJsonValue> | {
    [key: string]: WorkflowJsonValue;
};
export interface WorkflowRunOutcome {
    workflowName: string;
    result: WorkflowJsonValue | undefined;
}
/**
 * Load and run one trusted project workflow using the host-provided backend.
 *
 * Validates JSON arguments and results, exposes agent/parallel helpers to the workflow,
 * and cancels outstanding backend runs when execution finishes or the signal aborts.
 *
 * @param options Project and approval directories, backend, workflow name, optional JSON arguments, and optional cancellation signal.
 * @returns The selected workflow name and its JSON-compatible result (or `undefined`).
 * @throws If the workflow is missing/untrusted, inputs or outputs are invalid, execution fails, or the signal aborts.
 */
export declare function runProjectWorkflow(options: {
    projectDirectory: string;
    approvalDirectory: string;
    backend: WorkflowBackend;
    workflowName: string;
    args?: unknown;
    signal?: AbortSignal;
}): Promise<WorkflowRunOutcome>;
//# sourceMappingURL=execution.d.ts.map