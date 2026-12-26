import { randomUUID } from "node:crypto";
import { Value } from "typebox/value";
import type { Static, TObject, TSchema } from "typebox";
import { unsupportedSubmissionKeyword } from "./submission-schema.ts";
import type { WorkflowAgentOptions, WorkflowBackend, WorkflowBackendActivity, WorkflowBackendRun, WorkflowContext, WorkflowDefinition, WorkflowRunEvent, WorkflowRunObserver, WorkflowStructuredAgentCall, WorkflowStructuredOutcome } from "./workflows.ts";
import { WORKFLOW_PROGRESS_TEXT_MAX_LENGTH } from "./workflows.ts";

export interface WorkflowJsonObject { [key: string]: WorkflowJsonValue }

export type WorkflowJsonValue = null | boolean | number | string | Array<WorkflowJsonValue> | WorkflowJsonObject;

type CancellableRun = Pick<WorkflowBackendRun, "cancel">;

export interface WorkflowRunOutcome {
	workflowName: string;
	result: WorkflowJsonValue | undefined;
}

type WorkflowRunEventPayload = WorkflowRunEvent extends infer Event
	? Event extends WorkflowRunEvent ? Omit<Event, "runId" | "seq"> : never
	: never;

interface ValidatedAgentCall {
	prompt: string;
	options: WorkflowAgentOptions;
}

interface AgentEventOptions {
	presetId?: string;
	label?: string;
}

/** Create the AbortError exposed when the workflow's signal has been aborted. */
function abortError(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;

	const message = hasMessage(reason) ? reason.message : "The workflow run was cancelled.";

	return new DOMException(message, "AbortError");
}

/** Create a TypeError carrying a stable workflow-specific failure code. */
function codedError(message: string, code: string): Error {
	return Object.assign(new TypeError(message), { code });
}

/** Return whether a JSON value is a plain object rather than an array or primitive. */
function isJsonObject(value: WorkflowJsonValue): value is { [key: string]: WorkflowJsonValue } {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {return false;}

	return Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
}

/** Narrow an unknown value to an object with a string `message` property. */
function hasMessage(value: unknown): value is { message: string } {
	return value !== null && typeof value === "object" && "message" in value && typeof value.message === "string";
}

/** Bound and sanitize display-only text without exposing control characters to observers. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Workflow modules are dynamically loaded and may violate the declared string API.
function progressText(value: unknown, label: string): string {
	if (!isString(value) || !/\S/.test(value)) {throw new TypeError(`${label} must contain non-whitespace text.`);}

	const sanitized = Array.from(value, (character) => {
		const codePoint = character.codePointAt(0) ?? 0;

		return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) ? " " : character;
	}).join("").trim();

	if (sanitized === "") {throw new TypeError(`${label} must contain displayable text.`);}

	return truncateProgressText(sanitized);
}

/** Sanitize backend-supplied metadata without letting it change workflow execution. */
function displayText(value: string): string {
	const sanitized = Array.from(value, (character) => {
		const codePoint = character.codePointAt(0) ?? 0;

		return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) ? " " : character;
	}).join("").trim();

	return sanitized === "" ? "[unavailable]" : truncateProgressText(sanitized);
}

function truncateProgressText(value: string): string {
	return Array.from(value).slice(0, WORKFLOW_PROGRESS_TEXT_MAX_LENGTH).join("");
}

/** Classify unknown thrown values from workflow or backend execution. */
function hasAbortName(value: unknown): value is { name: "AbortError" } {
	return value !== null && typeof value === "object" && "name" in value && value.name === "AbortError";
}

/** Narrow an unknown value to an object with a string workflow failure code. */
function hasFailureCode(value: unknown): value is { code: string } {
	return value !== null && typeof value === "object" && "code" in value && typeof value.code === "string";
}

/** Type guard for untrusted values expected to be strings. */
function isString(value: unknown): value is string {
	return typeof value === "string";
}

/** Validate the report values accepted from a workflow backend. */
function isReport(value: unknown): value is string | null {
	return value === null || isString(value);
}

/** Recursively check JSON compatibility, rejecting cycles and non-finite numbers. */
function isJsonValue<T>(value: T, seen = new Set<object>()): value is T & WorkflowJsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") {return true;}

	if (typeof value === "number") {return Number.isFinite(value);}

	if (typeof value !== "object" || seen.has(value)) {return false;}

	seen.add(value);

	let valid: boolean;

	if (Array.isArray(value)) {
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Array contents are untrusted JSON candidates recursively validated below.
		valid = value.every((item: unknown) => isJsonValue(item, seen));
	} else if (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) {
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Object values are untrusted JSON candidates recursively validated below.
		valid = Object.values(value).every((item: unknown) => isJsonValue(item, seen));
	} else {
		valid = false;
	}

	seen.delete(value);

	return valid;
}

/** Deep-copy a validated JSON value into arrays and plain objects. */
function copyJson(value: WorkflowJsonValue): WorkflowJsonValue {
	if (Array.isArray(value)) {return value.map((item) => copyJson(item));}

	if (isJsonObject(value)) {
		const copied: Record<string, WorkflowJsonValue> = {};

		for (const key of Object.keys(value)) {
			Object.defineProperty(copied, key, { value: copyJson(value[key]), enumerable: true, writable: true, configurable: true });
		}

		return copied;
	}

	return value;
}

/** Check the public schema contract at the dynamically loaded workflow boundary. */
function isObjectOutputSchema<T>(value: T): value is T & WorkflowJsonObject & { readonly type: "object" } {
	return isJsonValue(value) && isJsonObject(value) && value.type === "object";
}

/** Backend registration and the workflow's result check must see the same schema throughout the request. */
function freezeSchema(value: WorkflowJsonValue): void {
	if (Array.isArray(value) || isJsonObject(value)) {
		for (const child of Object.values(value)) {freezeSchema(child);}

		Object.freeze(value);
	}
}

/** Validate and copy an untrusted workflow argument or result, throwing with its label if invalid. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Validate workflow inputs and returns before crossing the JSON boundary.
function validateJson(value: unknown, label: string): WorkflowJsonValue {
	if (!isJsonValue(value)) {throw new TypeError(`${label} must be a JSON-compatible value.`);}

	return copyJson(value);
}

/** Validate optional `{ presetId?, label? }` options accepted by `ctx.agent`. */
function isAgentOptions(value: unknown): value is WorkflowAgentOptions {
	if (value === undefined) {return true;}

	if (value === null || typeof value !== "object" || Array.isArray(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {return false;}

	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: Property keys are dynamically supplied option names.
	if (Reflect.ownKeys(value).some((key) => typeof key !== "string" || (key !== "presetId" && key !== "label"))) {return false;}

	const presetId: unknown = Object.getOwnPropertyDescriptor(value, "presetId")?.value;
	const label: unknown = Object.getOwnPropertyDescriptor(value, "label")?.value;

	if (presetId !== undefined && (!isString(presetId) || !/^\S(?:[\s\S]*\S)?$/.test(presetId))) {return false;}

	if (label !== undefined && (!isString(label) || !/\S/.test(label))) {return false;}

	return true;
}

/** Validate an untrusted `ctx.agent` call and normalize omitted options and fields. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Dynamically loaded workflow JavaScript can violate TypeScript declarations.
function validateAgent(prompt: unknown, value: unknown): ValidatedAgentCall {
	if (!isString(prompt) || !/\S/.test(prompt)) {throw codedError("ctx.agent needs a non-empty prompt.", "workflow_invalid_arguments");}

	if (!isAgentOptions(value)) {throw codedError("ctx.agent options may contain only a non-empty presetId and/or label.", "workflow_invalid_arguments");}

	const options: WorkflowAgentOptions = {};

	if (value?.presetId !== undefined) {options.presetId = value.presetId;}

	if (value?.label !== undefined) {options.label = value.label;}

	return { prompt, options };
}

/** Decide whether a failure must escape `ctx.parallel` instead of becoming a null result. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Backend rejections are untrusted host errors classified by the backend.
function isFatalFailure(error: unknown, backend: WorkflowBackend, signal: AbortSignal): boolean {
	if (signal.aborted) {return true;}

	if (hasFailureCode(error) && (error.code === "workflow_invalid_arguments" || error.code === "workflow_backend_start_failure" || error.code === "workflow_structured_unsupported" || error.code === "workflow_invalid_submission")) {return true;}

	return backend.isFatalError?.(error) ?? false;
}

/**
 * Mirror a promise while also rejecting promptly if the signal aborts.
 *
 * The original promise is not cancelled; its eventual settlement is ignored if abort wins.
 * The abort listener is removed when either outcome settles the wrapper.
 */
function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {return Promise.reject(abortError(signal));}

	return new Promise<T>((resolve, reject) => {
		/** Detach the abort listener after either outcome settles the wrapper. */
		const cleanup = (): void => signal.removeEventListener("abort", onAbort);
		/** Reject the wrapper if cancellation wins the race against the original promise. */
		const onAbort = (): void => { cleanup(); reject(abortError(signal)); };

		signal.addEventListener("abort", onAbort, { once: true });
		/** Forward a fulfilled value to the wrapper and detach the abort listener. */
		const resolveValue = (value: T): void => { cleanup(); resolve(value); };

		/** Forward the original rejection reason to the wrapper unchanged. */
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Forward the rejected backend promise unchanged.
		const rejectReason = (error: unknown): void => { cleanup(); reject(error); };

		promise.then(resolveValue, rejectReason);
	});
}

/** Wrap a backend start failure with a stable code while preserving the original cause. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Preserve the original backend rejection as the failure cause.
function failedStart(error: unknown): Error {
	return Object.assign(new Error(`Workflow backend failed to start a run: ${error instanceof Error ? error.message : String(error)}`, { cause: error }), {
		code: "workflow_backend_start_failure",
	});
}

/** Run a previously loaded trusted definition with the supplied host backend. */
export async function runWorkflowDefinition<TInput, TResult>(options: {
	backend: WorkflowBackend;
	definition: WorkflowDefinition<TInput, TResult>;
	workflowName?: string;
	args?: unknown;
	signal?: AbortSignal;
	observer?: WorkflowRunObserver;
}): Promise<WorkflowRunOutcome> {
	const { backend, definition } = options;
	const workflowName = options.workflowName ?? definition.name;

	if (workflowName.trim() === "") {throw new Error("A workflow name is required.");}

	const signal = options.signal ?? new AbortController().signal;

	if (signal.aborted) {throw abortError(signal);}

	const args = validateJson(options.args === undefined ? {} : options.args, "Workflow arguments");

	if (definition.argsSchema !== undefined && !Value.Check(definition.argsSchema, args)) {
		throw codedError("Workflow arguments do not match the workflow's argsSchema.", "workflow_invalid_arguments");
	}

	const runId = randomUUID();
	let seq = 0;

	/** Assign sequence numbers centrally and isolate observer failures from workflow execution. */
	const emit = (event: WorkflowRunEventPayload): void => {
		if (options.observer === undefined) {return;}

		try {options.observer({ ...event, runId, seq: ++seq });}
		catch { /* Observers are best-effort and must not affect execution. */ }
	};

	const outcomes = new Map<string, Promise<string | null>>();
	const outstanding = new Set<CancellableRun>();
	const pendingStarts = new Set<Promise<CancellableRun>>();
	const cancellations = new WeakMap<CancellableRun, Promise<void>>();
	const activeAttemptCancellations = new Set<() => void>();
	let acceptingStarts = true;
	// Only cancellations from structured waits affect status without an invocation abort.
	const structuredCancellations = new WeakSet<object>();
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Rejections may escape a workflow or parallel thunk unchanged.
	const isStructuredCancellation = (error: unknown): boolean => hasAbortName(error) && structuredCancellations.has(error);

	/** Cancel a backend handle at most once and suppress unobserved cancellation rejections. */
	const cancelRun = (handle: CancellableRun): Promise<void> => {
		const existing = cancellations.get(handle);

		if (existing !== undefined) {return existing;}

		const cancellation = Promise.resolve().then(() => handle.cancel());
		cancellations.set(handle, cancellation);
		void cancellation.catch(() => undefined);

		return cancellation;
	};

	/** Cancel accepted and still-starting runs, then surface a cancellation failure if any occurred. */
	const cancelOutstanding = async (): Promise<void> => {
		for (const cancelAttempt of activeAttemptCancellations) {cancelAttempt();}

		const accepted = [...outstanding].map(async (handle) => {
			try {await cancelRun(handle);}
			finally {outstanding.delete(handle);}
		});

		const starting = [...pendingStarts].map(async (start) => {
			let handle: CancellableRun;

			try {handle = await start;}
			catch {return;}

			outstanding.add(handle);

			try {await cancelRun(handle);}
			finally {outstanding.delete(handle);}
		});

		const results = await Promise.allSettled([...accepted, ...starting]);
		const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");

		if (failure !== undefined) {throw failure.reason;}
	};

	/** Track one real backend attempt, emitting exactly one lifecycle terminal status. */
	const executeAgent = async <TRun extends CancellableRun, TResult>(
		kind: "text" | "structured",
		agentOptions: WorkflowAgentOptions,
		startAgent: (onActivity: (activity: WorkflowBackendActivity) => void) => Promise<TRun>,
		wait: (handle: TRun) => Promise<{ result: TResult; status: "no_report" | "completed" }>,
	): Promise<TResult> => {
		if (signal.aborted) {throw abortError(signal);}

		if (!acceptingStarts) {throw new DOMException("The workflow invocation is no longer accepting agent starts.", "AbortError");}

		const agentId = randomUUID();
		const eventOptions: AgentEventOptions = {};

		if (agentOptions.presetId !== undefined) {eventOptions.presetId = displayText(agentOptions.presetId);}

		if (agentOptions.label !== undefined) {eventOptions.label = displayText(agentOptions.label);}

		let terminal = false;
		let startPending = true;
		let cleanupCancellationRequested = false;

		const status = (value: "starting" | "running" | "completed" | "no_report" | "failed" | "cancelled"): void => {
			if (terminal) {return;}

			if (value === "completed" || value === "no_report" || value === "failed" || value === "cancelled") {
				terminal = true;
				activeAttemptCancellations.delete(cancelAttempt);
			}

			emit({ type: "agent.status", agentId, ...eventOptions, status: value });
		};

		const cancelAttempt = (): void => {
			if (startPending) {
				cleanupCancellationRequested = true;

				return;
			}

			status("cancelled");
		};

		activeAttemptCancellations.add(cancelAttempt);

		const onActivity = (activity: { message: string }): void => {
			if (terminal) {return;}

			try {emit({ type: "agent.activity", agentId, message: progressText(activity.message, "Backend activity") });}
			catch { /* Malformed activity is ignored; activity delivery is never workflow-critical. */ }
		};

		status("starting");
		let start: Promise<TRun>;

		try {start = Promise.resolve(startAgent(onActivity));}
		catch (error) {start = Promise.reject(error);}

		pendingStarts.add(start);
		let handle: TRun | undefined;

		try {
			try {handle = await start;}
			catch (error) {
				if (signal.aborted) {
					status("cancelled");
					throw abortError(signal);
				}

				status("failed");
				throw failedStart(error);
			} finally {
				startPending = false;
				pendingStarts.delete(start);
			}

			outstanding.add(handle);
			status("running");

			if (cleanupCancellationRequested) {status("cancelled");}

			if (signal.aborted) {throw abortError(signal);}

			const settled = await withAbort(wait(handle), signal);

			if (signal.aborted) {throw abortError(signal);}

			outstanding.delete(handle);
			status(settled.status);

			return settled.result;
		} catch (error) {
			if (signal.aborted) {
				status("cancelled");
				throw abortError(signal);
			}

			const structuredCancellation = kind === "structured" && hasAbortName(error);

			if (structuredCancellation) {
				structuredCancellations.add(error);
				status("cancelled");
			} else {status("failed");}

			if (handle !== undefined) {
				try {await cancelRun(handle);}
				catch (cleanupError) {
					if (!structuredCancellation) {throw cleanupError;}

					// Once the invocation closes, outstanding-run cleanup reports this failure instead.
					if (acceptingStarts) {emit({ type: "log", message: "Cleanup failed for a cancelled structured workflow subagent." });}
				}

				outstanding.delete(handle);
			}

			throw error;
		}
	};

	/** Validate and deduplicate one agent call, sharing identical in-flight or successful outcomes in this invocation. */
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Dynamically loaded workflow JS can violate the declared context types.
	const agentText = (prompt: unknown, rawOptions?: unknown): Promise<string | null> => {
		const validated = validateAgent(prompt, rawOptions);
		const agentOptions = validated.options;
		const key = JSON.stringify([validated.prompt, agentOptions.presetId ?? null, agentOptions.label ?? null]);
		const existing = outcomes.get(key);

		if (existing !== undefined) {return existing;}

		const outcome = executeAgent("text", agentOptions, (onActivity) => backend.start(validated.prompt, agentOptions, signal, onActivity), async (handle) => {
			const report = await handle.waitForReport();

			if (!isReport(report)) {throw new TypeError("Workflow backend reports must be text or null.");}

			return { result: report, status: report === null ? "no_report" : "completed" };
		});

		outcomes.set(key, outcome);
		void outcome.catch(() => {if (outcomes.get(key) === outcome) {outcomes.delete(key);}});

		return outcome;
	};

	/** Structured calls are independent requests, even when their prompts and labels match. */
	const agentStructured = async <TOutput extends TObject, TInput extends TSchema>(
		call: WorkflowStructuredAgentCall<TOutput, TInput>,
	): Promise<WorkflowStructuredOutcome<Static<TOutput>>> => {
		// oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: Structured calls may originate in dynamically loaded JavaScript.
		if (call === null || typeof call !== "object" || Array.isArray(call) || (Object.getPrototypeOf(call) !== Object.prototype && Object.getPrototypeOf(call) !== null)) {
			throw codedError("Structured ctx.agent calls require a plain options object.", "workflow_invalid_arguments");
		}

		const allowed = new Set(["prompt", "inputSchema", "input", "outputSchema", "presetId", "label"]);

		// oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: Property keys are dynamically supplied call arguments.
		if (Reflect.ownKeys(call).some((key) => typeof key !== "string" || !allowed.has(key))) {
			throw codedError("Structured ctx.agent calls contain an unsupported option.", "workflow_invalid_arguments");
		}

		const startStructured = backend.startStructured?.bind(backend);

		if (startStructured === undefined) {
			throw codedError("This workflow backend does not support structured submissions.", "workflow_structured_unsupported");
		}

		const { inputSchema, input, outputSchema, prompt: source, presetId, label } = call;

		if (!isObjectOutputSchema(outputSchema)) {
			throw codedError('Structured workflow output schemas must have type "object" at the root.', "workflow_invalid_arguments");
		}

		const unsupported = unsupportedSubmissionKeyword(outputSchema);

		if (unsupported !== undefined) {
			throw codedError(`Unsupported structured workflow output schema at ${unsupported}. Use JSON Schema constraints supported by structured calls.`, "workflow_invalid_arguments");
		}

		// Cloning retains JSON Schema but discards TypeBox's non-enumerable builder metadata.
		const parameters = structuredClone(outputSchema);
		freezeSchema(parameters);
		let prompt: string;

		// oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: Validate the prompt/builder choice for dynamically loaded JS workflows.
		if (typeof source === "function") {
			if (inputSchema === undefined) {throw codedError("A prompt builder requires an input schema.", "workflow_invalid_arguments");}

			if (!Value.Check(inputSchema, input)) {
				const error = Value.Errors(inputSchema, input)[0];
				throw codedError(`Invalid structured workflow input at ${error?.instancePath || "/"}: ${error?.message ?? "does not match the schema"}.`, "workflow_invalid_arguments");
			}

			prompt = source(input);
		} else {
			if (inputSchema !== undefined) {throw codedError("An input schema requires a prompt builder.", "workflow_invalid_arguments");}

			prompt = source;
		}

		const validated = validateAgent(prompt, { presetId, label });

		return executeAgent("structured", validated.options,
			(onActivity) => startStructured(validated.prompt, validated.options, parameters, signal, onActivity),
			async (handle): Promise<{ result: WorkflowStructuredOutcome<Static<TOutput>>; status: "no_report" | "completed" }> => {
				const result = await handle.waitForSubmission();

				if (result.kind === "no_submission") {return { result, status: "no_report" };}

				const value = result.value;

				if (!isJsonValue(value) || !Value.Check(parameters, value)) {throw codedError("Workflow backend submission does not match the output schema.", "workflow_invalid_submission");}

				return { result: { kind: "submitted", value }, status: "completed" };
			},
		);
	};

	/** Run workflow thunks concurrently and return results in input order, nulling ordinary failures and propagating fatal ones. */
	const parallel = async <T>(calls: ReadonlyArray<() => T | Promise<T>>): Promise<Array<T | null>> => {
		const values = await withAbort(Promise.all(calls.map(async (call): Promise<{ value: T | null; error?: unknown }> => {
			try {return { value: await call() };}
			catch (error) {
				// A request-scoped structured cancellation settles only this call; it does not cancel siblings.
				if (isStructuredCancellation(error)) {return { value: null };}

				if (signal.aborted || isFatalFailure(error, backend, signal)) {return { value: null, error };}

				return { value: null };
			}
		})), signal);

		const fatal = values.find((value) => value.error !== undefined);

		if (fatal !== undefined) {throw fatal.error;}

		if (signal.aborted) {throw abortError(signal);}

		return values.map(({ value }) => value);
	};

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Runtime dispatch below verifies the string or structured-call branch before use.
	const agent: WorkflowContext["agent"] = ((promptOrCall: string | WorkflowStructuredAgentCall<TObject, TSchema>, rawOptions?: WorkflowAgentOptions) => {
		// oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: Distinguish the two declared public invocation forms.
		if (typeof promptOrCall === "string") {return agentText(promptOrCall, rawOptions);}

		if (rawOptions !== undefined) {
			throw codedError("Structured ctx.agent calls accept options in their call object.", "workflow_invalid_arguments");
		}

		return agentStructured(promptOrCall);
	}) as WorkflowContext["agent"];

	const context: WorkflowContext = {
		signal,
		phase(title) { emit({ type: "phase", title: progressText(title, "Workflow phase") }); },
		log(message) { emit({ type: "log", message: progressText(message, "Workflow log") }); },
		agent,
		parallel,
	};

	let outcome: WorkflowRunOutcome | undefined;
	let failure: unknown;
	let failed = false;
	let finalStatus: "completed" | "failed" | "cancelled";

	emit({ type: "run.started", workflowName: displayText(workflowName) });

	try {
		// SAFETY: Schema-backed definitions receive only args checked against argsSchema above; the cast bridges that runtime validation to the generic input type. Untyped definitions retain their legacy optional-input contract and JSON-only trust boundary.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Dynamic workflow input is checked against argsSchema when declared; otherwise the untyped workflow accepts optional JSON-compatible input.
		const returned: unknown = await withAbort(Promise.resolve(definition.run(args as TInput, context)), signal);
		outcome = returned === undefined
			? { workflowName, result: undefined }
			: { workflowName, result: validateJson(returned, `Result from workflow "${workflowName}"`) };
		finalStatus = "completed";
	} catch (error) {
		failed = true;
		failure = error;
		finalStatus = isStructuredCancellation(error) || (signal.aborted && hasAbortName(error)) ? "cancelled" : "failed";
	}

	// Parallel siblings may resume after cleanup takes its snapshot, even with no signal abort.
	acceptingStarts = false;

	try {await cancelOutstanding();}
	catch (error) {
		if (isStructuredCancellation(failure)) {
			emit({ type: "log", message: "Cleanup failed while cancelling outstanding workflow subagents." });
		} else {
			failed = true;
			failure = error;
			finalStatus = "failed";
		}
	}

	emit({ type: "run.settled", status: finalStatus });

	if (failed) {throw failure;}

	if (outcome === undefined) {throw new Error("Workflow execution ended without an outcome.");}

	return outcome;
}
