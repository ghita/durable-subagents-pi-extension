import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson, isJsonValue } from "@earendil-works/chord/json";
import type { JsonValue } from "@earendil-works/chord/json";
import { AgentDoc, defineDoc, defineExtension, defineTool, section, ToolResultEntry } from "@earendil-works/pi-durable";
import type { AgentChange, ContextView, ConversationId, Extension, Harness, JsonObject, Registry, TaskId, Tx } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";

/** Snapshot caller-owned schema metadata before persisting it and registering any executable tool. */
export function copySubmissionSchema<T extends object>(schema: T): JsonObject {
	// TypeBox attaches non-enumerable metadata that is not part of its JSON Schema.
	const value = structuredClone(schema);

	if (!isJsonValue(value) || !isJsonObject(value) || value.type !== "object") {
		throw new TypeError('Structured workflow output schemas must have type "object" at the root.');
	}

	return value;
}

export type PrivateSubmissionOutcome =
	| { kind: "submitted"; value: JsonObject }
	| { kind: "no_submission"; diagnostic?: { code: string; message: string } };

interface WorkflowSubmissionState extends JsonObject {
	registration: string | null;
	parameters: JsonObject | null;
	result: PrivateSubmissionOutcome | null;
}

export const WorkflowSubmissionDoc = defineDoc<WorkflowSubmissionState>({
	kind: "app.durable-subagents.workflow-submission",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => false,
	initial: () => ({ registration: null, parameters: null, result: null }),
});

export const WORKFLOW_SUBMISSION_PREFIX = "durable-subagents-submit-";
const SUBMIT_RESULT = "submit_result";

export function missingSubmissionRegistration(registration: string): Error {
	return Object.assign(new Error(`Missing structured workflow submission registration: ${registration}.`), { code: "managed_agent_runtime_failure" });
}

function isJsonObject(value: JsonValue): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Identify a persisted structured reporter (text reporters carry no registration). */
export function hasSubmissionRegistration(input: JsonValue): input is { conversationId: ConversationId; submissionRegistration: string } {
	return isJsonObject(input) && input.requestOwner === "workflow" && typeof input.submissionRegistration === "string"
		&& Number.isSafeInteger(input.conversationId);
}

/** Durable copies agent configuration into new conversations; private registrations must not follow that copy. */
export async function stripInheritedSubmissionExtensions(tx: Tx, conversationId: ConversationId): Promise<void> {
	const agent = await tx.doc(AgentDoc, conversationId);
	const extensions = agent.extensions;

	if (Array.isArray(extensions)) {
		agent.extensions = extensions.filter((name) => !name.startsWith(WORKFLOW_SUBMISSION_PREFIX));
	} else if (extensions?.add !== undefined) {
		extensions.add = extensions.add.filter((name) => !name.startsWith(WORKFLOW_SUBMISSION_PREFIX));
	}
}

/** Rebuild the executable definition from the same schema and identity that were committed with the request. */
export function createSubmissionExtension(conversationId: ConversationId, registration: string, parameters: JsonObject) {
	const tool = defineTool({
		name: SUBMIT_RESULT,
		description: "Submit the result for this structured workflow subagent call.",
		parameters,
		callers: ["model"],
		replay: "safe",
		executionMode: "sequential",
		async execute(args, api, context) {
			if (api.conversationId !== conversationId) {throw missingSubmissionRegistration(registration);}

			// Durable has validated the schema; enforce its JSON-object storage boundary before committing.
			const value = copyJson(args);

			if (!isJsonObject(value)) {throw new TypeError("Structured workflow submissions must be JSON objects.");}

			const accepted = await api.commit(async (tx) => {
				const state = await tx.doc(WorkflowSubmissionDoc, conversationId);

				if (state.registration !== registration) {throw missingSubmissionRegistration(registration);}

				if (state.result !== null) {return false;}

				state.result = { kind: "submitted", value };

				return true;
			}, context);

			return {
				output: [{ type: "text", text: accepted ? "Result accepted." : "A result has already been accepted for this request." }],
				control: { terminate: true },
			};
		},
	});

	const extension = defineExtension({
		name: registration,
		tools: [tool],
		sections: [section("workflow_submission", ({ conversationId: target }) => target !== conversationId ? undefined
			: "Submit your final result by calling submit_result with the tool's arguments. Final assistant text is not a submission. If the tool reports invalid arguments, correct them and call it again. Once accepted, do not submit another result.")],
	});

	return extension;
}

function isList<T, TOther>(value: ReadonlyArray<T> | TOther): value is ReadonlyArray<T> {
	return Array.isArray(value);
}

/** Select the private extension without changing the preset's other extensions. */
export function withSubmissionExtension(config: AgentChange, extension: Extension): AgentChange {
	const extensions = config.extensions ?? [CodingTools];

	const selected = isList(extensions) ? extensions
		: [CodingTools, ...extensions.add ?? []].filter(({ name }) => !extensions.remove?.some((removed) => removed.name === name));

	if (selected.some((provider) => provider.tools?.some(({ name }) => name === SUBMIT_RESULT))) {
		throw new Error(`The tool name ${SUBMIT_RESULT} is reserved for structured workflow submissions.`);
	}

	return { ...config, extensions: [...selected, extension] };
}

/** Modify the child's stored filters after configure applies preset overrides to the inherited AgentDoc. */
export async function offerSubmissionTool(tx: Tx, conversationId: ConversationId): Promise<void> {
	const agent = await tx.doc(AgentDoc, conversationId);
	const { tools, modelTools } = agent;

	if (Array.isArray(tools)) {
		if (!tools.includes(SUBMIT_RESULT)) {agent.tools = [...tools, SUBMIT_RESULT];}
	} else if (tools?.remove.includes(SUBMIT_RESULT)) {
		agent.tools = { remove: tools.remove.filter((name) => name !== SUBMIT_RESULT) };
	}

	if (Array.isArray(modelTools)) {
		if (!modelTools.includes(SUBMIT_RESULT)) {agent.modelTools = [...modelTools, SUBMIT_RESULT];}
	} else if (modelTools?.remove?.includes(SUBMIT_RESULT)) {
		agent.modelTools = { ...modelTools, remove: modelTools.remove.filter((name) => name !== SUBMIT_RESULT) };
	}
}

/** Keep registrations installed until the reporter and its child have settled. */
export function releaseSubmissionRegistration(harness: Harness, registry: Registry, extension: Extension, taskId: TaskId): void {
	void harness.waitForTask(taskId, BACKGROUND_CONTEXT).then(() => registry.uninstall(extension), () => {
		// The runtime may close with this work still in flight; reopening rebuilds its registration.
	});
}

/** Return the latest model-facing submission diagnostic still present in the child context. */
export function lastSubmissionDiagnostic(view: ContextView): { code: string; message: string } | undefined {
	for (let index = view.entries.length - 1; index >= 0; index--) {
		const entry = view.entries[index];

		if (!ToolResultEntry.is(entry)) {continue;}

		const result = entry.model?.[0];

		if (result?.role !== "toolResult" || result.toolName !== SUBMIT_RESULT) {continue;}

		const diagnostic = entry.data.diagnostics.find(({ severity, code }) => severity === "error" && code !== undefined);

		if (diagnostic?.code !== undefined) {return { code: diagnostic.code, message: diagnostic.message };}
	}

	return undefined;
}
