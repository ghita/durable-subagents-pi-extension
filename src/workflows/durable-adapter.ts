import type { JsonValue } from "@earendil-works/chord/json";
import type { ManagedReportRecord, PrivateAgentRequest } from "@ghita-m/pi-durable-subagents";
import type { WorkflowAgentOptions, WorkflowBackend, WorkflowBackendRun } from "@ghita-m/agent-workflows";

export interface DurableWorkflowAgentService {
	spawnPrivate?: (presetId: string, prompt: string) => Promise<PrivateAgentRequest>;
	cancelPrivate?: (request: PrivateAgentRequest) => Promise<void>;
	waitForPrivateReport?: (request: PrivateAgentRequest) => Promise<ManagedReportRecord | undefined>;
	privateWebSearchResults?: (request: PrivateAgentRequest) => Promise<Array<JsonValue>>;
}

function isObject(value: unknown): value is { name?: unknown; code?: unknown; message?: unknown } {
	return value !== null && typeof value === "object";
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Translate unknown Durable rejections at this adapter boundary.
function isFatalDurableError(error: unknown): boolean {
	if (!isObject(error)) {return false;}

	const name = isString(error.name) ? error.name : "";
	const code = isString(error.code) ? error.code : "";

	return ["SessionFailed", "ReadAfterWrite", "ReadOnlySession", "AbortError", "ResponseError", "ConnectionError"].includes(name) ||
		["workflow_limit_reached", "workflow_invalid_arguments", "workflow_agent_spawn_failure", "managed_agent_runtime_failure"].includes(code);
}

/** Adapt request-scoped Durable reports to the backend-neutral workflow run handle. */
export function createDurableWorkflowBackend(service: DurableWorkflowAgentService): WorkflowBackend {
	const spawnPrivate = service.spawnPrivate?.bind(service);
	const cancelPrivate = service.cancelPrivate?.bind(service);
	const waitForPrivateReport = service.waitForPrivateReport?.bind(service);
	const privateWebSearchResults = service.privateWebSearchResults?.bind(service);

	if (spawnPrivate === undefined || cancelPrivate === undefined || waitForPrivateReport === undefined) {
		throw new Error("Private workflow subagents are unavailable in this runtime.");
	}

	return {
		async start(prompt: string, options: WorkflowAgentOptions, _signal: AbortSignal): Promise<WorkflowBackendRun> {
			let request: PrivateAgentRequest;

			try {request = await spawnPrivate(options.presetId, prompt);}
			catch (error) {
				const detail = isObject(error) && isString(error.message) ? error.message : undefined;

				const message = detail === undefined
					? "Private workflow subagent spawn failed before request acceptance."
					: `Private workflow subagent spawn failed before request acceptance: ${detail}`;

				throw Object.assign(new Error(message, { cause: error }), { code: "workflow_agent_spawn_failure" });
			}

			let cancellation: Promise<void> | undefined;

			const cancel = (): Promise<void> => {
				cancellation ??= Promise.resolve().then(() => cancelPrivate(request));

				return cancellation;
			};

			return {
				async waitForReport() {
					try {
						const report = await waitForPrivateReport(request);

						return report?.text ?? null;
					} catch (error) {
						if (isFatalDurableError(error)) {throw error;}

						return null;
					}
				},
				async resultData() {return await privateWebSearchResults?.(request);},
				cancel,
			};
		},
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Classify Durable-specific errors before generic workflow handling.
		isFatalError(error: unknown) {
			return isFatalDurableError(error);
		},
	} satisfies WorkflowBackend;
}
