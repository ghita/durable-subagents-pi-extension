import { AssistantEntry, ToolResultEntry, UserEntry, defineExtension, defineTask } from '@earendil-works/pi-durable';
import type { ConversationId, ContextView, EntryId, SettledSubmissionRecord, TaskId } from '@earendil-works/pi-durable';
import { lastSubmissionDiagnostic, missingSubmissionRegistration, WorkflowSubmissionDoc } from "./submissions.ts";
import { ManagedAgentsDoc } from "./state.ts";
import { withTelemetry } from "@earendil-works/chord/context";
import type { AssistantMessage, JsonValue, Message, ToolCall } from "@earendil-works/pi-ai";
import type { SpanAttributes, TelemetrySpan } from "@earendil-works/pi-telemetry";
import { cappedContentAttributes, injectTelemetryContext, inTelemetrySpan, safeAddEvent } from "./telemetry.ts";

/** Durable input payload for a background task that runs one managed-agent request. */
export interface ReporterInput {
	/** Name of the managed agent receiving the request. */
	agentName: string;
	/** Durable child conversation in which the request runs. */
	conversationId: ConversationId;
	/** Full instruction submitted to the child conversation. */
	message: string;
	/** Original task text, used for reporting and telemetry when supplied. */
	taskText?: string;
	/** Stable identifier associated with the Durable submission. */
	requestId: string;
	/** Stable identifier for the report produced by this request. */
	reportId: string;
	/** Request ownership controls whether a report is delivered to ordinary host chat. */
	requestOwner?: "workflow";
	/** Request-specific registration required before a structured child may run. */
	submissionRegistration?: string;
}

/** Persisted phase state for {@link AgentReporter}. */
export interface ReporterState {
	/** The reporter task is waiting to submit work, collect its answer, and persist the report. */
	phase: "deliver";
}

function assistantText(message: AssistantMessage | undefined): string {
	return (message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("").trim();
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function isNumber(value: unknown): value is number {
	return typeof value === "number";
}

function isBoolean(value: unknown): value is boolean {
	return typeof value === "boolean";
}

function isBigInt(value: unknown): value is bigint {
	return typeof value === "bigint";
}

function isSymbol(value: unknown): value is symbol {
	return typeof value === "symbol";
}

function isFunction(value: unknown): value is (...args: Array<unknown>) => void {
	return typeof value === "function";
}

const PRIVATE_ARGUMENT_KEY = /authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|credential|headers?/i;

function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function redactArguments(value: JsonValue): JsonValue {
	if (Array.isArray(value)) {return value.map(redactArguments);}

	if (isJsonObject(value)) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [
			key,
			PRIVATE_ARGUMENT_KEY.test(key) ? "[REDACTED]" : redactArguments(item),
		]));
	}

	return value;
}

function isTextContentPart(part: unknown): part is { type: "text"; text: string } {
	return part !== null && typeof part === "object" && "type" in part && part.type === "text"
		&& "text" in part && typeof part.text === "string";
}

function textContent(value: Message | undefined): string {
	if (value === undefined) {return "";}

	const content = value.content;

	if (isString(content)) {return content;}

	if (!Array.isArray(content)) {return "";}

	const text: Array<string> = [];

	for (const part of content) {
		if (isTextContentPart(part)) {text.push(part.text);}
	}

	return text.join("");
}

function entriesForSubmission(view: ContextView, inputEntryId: EntryId, answerEntryId?: EntryId): ContextView["entries"] {
	const entries = view.entries;
	const start = entries.findIndex((entry) => entry.id === inputEntryId);

	const answer = answerEntryId === undefined
		? entries.length - 1
		: entries.findIndex((entry) => entry.id === answerEntryId);

	if (start < 0 || answer < start) {return [];}

	// A run may answer several steered submissions together. Assign each transcript segment to the
	// input that starts it: a later user entry closes this segment, and the final answer belongs to
	// the latest input. This avoids replaying prior turns or claiming shared run activity repeatedly.
	const nextInput = entries.findIndex((entry, index) => index > start && UserEntry.is(entry));
	const end = nextInput < 0 ? answer : Math.min(answer, nextInput - 1);

	return entries.slice(start, end + 1);
}

function captureConversationContent(
	span: TelemetrySpan | undefined,
	view: ContextView,
	inputEntryId: EntryId,
	answerEntryId?: EntryId,
): void {
	if (span === undefined) {return;}

	const calls = new Map<string, ToolCall>();

	for (const entry of entriesForSubmission(view, inputEntryId, answerEntryId)) {
		if (AssistantEntry.is(entry)) {
			const message = entry.model?.[0];

			if (message?.role !== "assistant") {continue;}

			const response = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");

			if (response.trim() !== "") {safeAddEvent(span, "managed_agent.assistant_response", cappedContentAttributes("content", response));}

			for (const part of message.content) {
				if (part.type !== "toolCall") {continue;}

				calls.set(part.id, part);
				const argumentsText = JSON.stringify(redactArguments(part.arguments));
				safeAddEvent(span, "managed_agent.tool_call", {
					"tool.name": part.name,
					"tool.call_id": part.id,
					...cappedContentAttributes("tool.arguments", argumentsText),
				});
			}

			continue;
		}

		if (UserEntry.is(entry)) {
			const text = textContent(entry.model?.[0]);

			if (text.trim() !== "") {safeAddEvent(span, "managed_agent.user_message", cappedContentAttributes("content", text));}

			continue;
		}

		if (ToolResultEntry.is(entry)) {
			const result = entry.model?.[0];

			if (result?.role !== "toolResult") {continue;}

			const call = calls.get(result.toolCallId);
			const output = textContent(result);
			safeAddEvent(span, "managed_agent.tool_result", {
				"tool.name": call?.name ?? result.toolName,
				"tool.call_id": result.toolCallId,
				"tool.error": result.isError,
				...cappedContentAttributes("tool.output", output),
			});

			for (const nested of result.nestedCalls?.calls ?? []) {
				const attributes: SpanAttributes = {
					"tool.name": nested.name,
					"tool.call_id": nested.id,
					"tool.status": nested.status,
				};

				if (nested.arguments !== undefined) {
					Object.assign(attributes, cappedContentAttributes("tool.arguments", JSON.stringify(redactArguments(nested.arguments))));
				}

				if (nested.argumentsBytes !== undefined) {
					attributes["tool.arguments.truncated"] = true;
					attributes["tool.arguments.original_size_bytes"] = nested.argumentsBytes;
				}

				safeAddEvent(span, "managed_agent.nested_tool_call", attributes);
			}
		}
	}
}

async function captureSubmissionContentBestEffort(
	span: TelemetrySpan | undefined,
	inputEntryId: EntryId | undefined,
	answerEntryId: EntryId | undefined,
	readView: () => Promise<ContextView>,
): Promise<void> {
	if (span === undefined || inputEntryId === undefined) {return;}

	try {
		captureConversationContent(span, await readView(), inputEntryId, answerEntryId);
	} catch {
		// Transcript inspection is diagnostic-only; it must not change agent or report behavior.
	}
}

/** Durable task that owns a child conversation for its lifetime. */
export const AgentAnchor = defineTask<null, { phase: "done" }, null>({
	name: "app.durable-subagents.anchor",
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/**
 * Root-owned background task that submits work to a child conversation and waits for that submission to settle.
 * It persists a report with trace context; delivering that report to the host is the host adapter's responsibility.
 */
export const AgentReporter = defineTask<ReporterInput, ReporterState, null>({
	name: "app.durable-subagents.reporter",
	version: 1,
	initial: () => ({ phase: "deliver" }),
	phases: {
		deliver: async (task, runtime, context) => {
			const { agentName, conversationId, message, taskText, requestId, reportId, requestOwner, submissionRegistration } = task.input;
			await inTelemetrySpan(
				context.telemetry,
				{
					name: "durable_subagents.execution",
					attributes: {
						"managed_agent.name": agentName,
						"managed_agent.request_id": requestId,
						...cappedContentAttributes("managed_agent.task.text", taskText ?? message),
					},
				},
				async (span) => {
					const executionContext = span === undefined ? context : withTelemetry(span, context);
					const child = await runtime.conversation(conversationId, executionContext);

					if (child === undefined) {throw new Error(`Managed agent "${agentName}" has no durable conversation.`);}

					if (submissionRegistration !== undefined && runtime.registry.extension(submissionRegistration) === undefined) {
						await child.abort(executionContext);
						throw missingSubmissionRegistration(submissionRegistration);
					}

					const submission = await child.submit(
						{ type: "input", content: message, whenBusy: "steer", requestId },
						executionContext,
					);

					let settled: SettledSubmissionRecord;

					try {
						settled = await submission.wait(executionContext);
					} catch (error) {
						// A failed wait can still leave useful, committed transcript activity behind.
						// Capture it best-effort, without replacing the original failure.
						try {
							const status = await submission.status(executionContext);

							if (status.type === "input") {
								const answerEntryId = status.status === "done" ? status.answer : undefined;
								await captureSubmissionContentBestEffort(
									span,
									status.entry,
									answerEntryId,
									() => runtime.context(
										conversationId,
										executionContext,
										answerEntryId === undefined ? {} : { at: answerEntryId },
									),
								);
							}
						} catch {
							// A failed status read must not replace the original submission failure.
						}

						let errorKind = "object";

						if (error instanceof Error) {errorKind = error.name;}
						else if (error === undefined) {errorKind = "undefined";}
						else if (isString(error)) {errorKind = "string";}
						else if (isNumber(error)) {errorKind = "number";}
						else if (isBoolean(error)) {errorKind = "boolean";}
						else if (isBigInt(error)) {errorKind = "bigint";}
						else if (isSymbol(error)) {errorKind = "symbol";}
						else if (isFunction(error)) {errorKind = "function";}

						safeAddEvent(span, "managed_agent.execution_failed", { "error.type": errorKind });
						throw error;
					}

					if (submissionRegistration !== undefined) {
						await child.waitForIdle(executionContext);

						if (settled.status === "unanswered" && settled.reason === "aborted") {
							await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), executionContext);

							return;
						}

						if (settled.status === "unanswered" && settled.reason !== "turn_limit") {
							const detail = isString(settled.detail) ? `: ${settled.detail}` : "";
							throw new Error(`Structured workflow subagent failed (${settled.reason})${detail}`);
						}

						const view = await runtime.context(conversationId, executionContext);
						await captureSubmissionContentBestEffort(span, settled.entry, undefined, async () => view);

						const diagnostic = lastSubmissionDiagnostic(view) ?? (settled.status === "unanswered" && isString(settled.detail)
							? { code: settled.reason, message: settled.detail } : undefined);

						await runtime.commit(async (tx) => {
							const state = await tx.doc(WorkflowSubmissionDoc, conversationId);

							if (state.registration !== submissionRegistration) {throw missingSubmissionRegistration(submissionRegistration);}

							state.result ??= diagnostic === undefined ? { kind: "no_submission" } : { kind: "no_submission", diagnostic };

							return { status: "terminal", outcome: { status: "completed", result: null } };
						}, executionContext);

						return;
					}

					let reportText: string | undefined;

					if (settled.status === "unanswered") {
						if (settled.type === "input") {
							await captureSubmissionContentBestEffort(
								span,
								settled.entry,
								undefined,
								() => runtime.context(conversationId, executionContext),
							);
						}

						safeAddEvent(span, "managed_agent.execution_unanswered", {
							"managed_agent.execution.reason": settled.reason,
						});

						// Stop removes the current request without creating an outgoing report.
						if (settled.reason !== "aborted") {reportText = `The request ended without an answer (${settled.reason}).`;}
					} else if (settled.type === "input") {
						// Read the child's context at the settled answer so later turns or compaction cannot change the lookup.
						const answerContext = await runtime.context(conversationId, executionContext, { at: settled.answer });

						const answerEntry = answerContext.entries.find((entry) =>
							entry.id === settled.answer && AssistantEntry.is(entry),
						);

						const answer = answerEntry?.model?.[0];
						const assistantAnswer = answer?.role === "assistant" ? answer : undefined;
						reportText = assistantText(assistantAnswer) || "The agent finished without a text response.";
						await captureSubmissionContentBestEffort(span, settled.entry, settled.answer, async () => answerContext);
					}

					if (reportText !== undefined) {
						safeAddEvent(span, "managed_agent.report_created", cappedContentAttributes("managed_agent.report.text", reportText));
					}

					const traceContext = injectTelemetryContext(span);
					await runtime.commit(async (tx) => {
						if (reportText !== undefined) {
							const state = await tx.doc(ManagedAgentsDoc, runtime.conversationId);

							if (!Object.hasOwn(state.reports, reportId)) {
								state.reports[reportId] = {
									id: reportId,
									agentName,
									text: reportText,
									requestOwner: requestOwner ?? null,
									delivered: false,
									traceContext: traceContext ?? null,
								};
							}
						}

						return { status: "terminal", outcome: { status: "completed", result: null } };
					}, executionContext);
				},
			);
		},
	},
	abort: async (task, runtime, context) => {
		// Stopping an outstanding reporter also closes the race where it has not yet submitted into the child.
		const child = await runtime.conversation(task.input.conversationId, context);
		await child?.abort(context);
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
	},
});

/** Durable extension definition registering the anchor and reporter task types. */
export const SubagentTasksExtension = defineExtension({
	name: "durable-subagents-tasks",
	tasks: [AgentAnchor, AgentReporter],
});

/** Durable task ID returned for a managed-agent reporter task. */
export type ReporterTaskId = TaskId<null>;
