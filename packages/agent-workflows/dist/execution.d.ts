import type { WorkflowBackend } from "./project-workflows.ts";
export type WorkflowJsonValue = null | boolean | number | string | Array<WorkflowJsonValue> | {
    [key: string]: WorkflowJsonValue;
};
export interface WorkflowRunOutcome {
    workflowName: string;
    result: WorkflowJsonValue | undefined;
}
export declare function runProjectWorkflow(options: {
    projectDirectory: string;
    approvalDirectory: string;
    backend: WorkflowBackend;
    workflowName: string;
    args?: unknown;
    signal?: AbortSignal;
}): Promise<WorkflowRunOutcome>;
//# sourceMappingURL=execution.d.ts.map