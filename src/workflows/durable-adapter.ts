import type { PrivateAgentRequest, PrivateAgentWaitOutcome } from "@ghita-m/pi-durable-subagents";
import type { WorkflowAgentOptions, WorkflowBackend, WorkflowBackendActivity, WorkflowBackendRun, WorkflowJsonObject } from "@ghita-m/agent-workflows";

export interface DurableWorkflowAgentService {
	spawnPrivate?: (presetId: string | undefined, prompt: string, outputSchema?: WorkflowJsonObject & { readonly type: "object" }) => Promise<PrivateAgentRequest>;
	cancelPrivate?: (request: PrivateAgentRequest) => Promise<void>;
	waitForReport?: (request: PrivateAgentRequest) => Promise<PrivateAgentWaitOutcome>;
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
	const waitForReport = service.waitForReport?.bind(service);

	if (spawnPrivate === undefined || cancelPrivate === undefined || waitForReport === undefined) {
		throw new Error("Private workflow subagents are unavailable in this runtime.");
	}

	// The private-agent service has no trustworthy, request-scoped safe activity source. Keep lifecycle-only progress.
	const startPrivate = async (prompt: string, options: WorkflowAgentOptions, outputSchema?: WorkflowJsonObject & { readonly type: "object" }) => {
		let request: PrivateAgentRequest;

		try {request = await spawnPrivate(options.presetId, prompt, outputSchema);}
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

		return { request, cancel };
	};

	const backend: WorkflowBackend = {
		async start(prompt: string, options: WorkflowAgentOptions, _signal: AbortSignal, _onActivity: (activity: WorkflowBackendActivity) => void): Promise<WorkflowBackendRun> {
			const { request, cancel } = await startPrivate(prompt, options);

			return {
				async waitForReport() {
					try {
						const result = await waitForReport(request);

						return result.kind === "report" ? result.report.text : null;
					} catch (error) {
						if (isFatalDurableError(error)) {throw error;}

						return null;
					}
				},
				cancel,
			};
		},
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Classify Durable-specific errors before generic workflow handling.
		isFatalError(error: unknown) {
			return isFatalDurableError(error);
		},
	};

	if (waitForReport !== undefined) {
		backend.startStructured = async (prompt, options, outputSchema) => {
			const { request, cancel } = await startPrivate(prompt, options, outputSchema);

			return {
				cancel,
				async waitForSubmission() {
					try {
						const result = await waitForReport(request);

						if (result.kind !== "submission") {
							throw Object.assign(new Error("Private workflow request did not produce a structured submission."), { code: "managed_agent_runtime_failure" });
						}

						return result.outcome;
					} catch (error) {
						if (isFatalDurableError(error)) {throw error;}

						throw Object.assign(new Error("Private workflow submission failed.", { cause: error }), { code: "managed_agent_runtime_failure" });
					}
				},
			};
		};
	}

	return backend;
}
