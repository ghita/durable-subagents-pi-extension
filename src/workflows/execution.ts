import { copyJson, isJsonValue } from '@earendil-works/chord/json';
import type { JsonValue } from '@earendil-works/chord/json';
import type { AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ManagedReportRecord, PrivateAgentRequest } from "@ghita-m/pi-durable-subagents";
import { loadTrustedProjectWorkflowDefinitions } from './project-workflows.ts';
import type { WorkflowAgentOptions, WorkflowContext } from './project-workflows.ts';

export interface WorkflowAgentRuntime {
	spawnPrivate(prompt: string, options: WorkflowAgentOptions): Promise<PrivateAgentRequest>;
	cancelPrivate(request: PrivateAgentRequest): Promise<void>;
	waitForReport(request: PrivateAgentRequest): Promise<ManagedReportRecord | undefined>;
}

export interface ProjectWorkflowHost {
	agentRuntime: WorkflowAgentRuntime;
}

export interface WorkflowRunOutcome {
	workflowName: string;
	result: JsonValue | undefined;
}

function abortError(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;

	if (Value.Check(AbortReasonSchema, reason)) {return new DOMException(reason.message, "AbortError");}

	return new DOMException("The workflow run was cancelled.", "AbortError");
}

function invalidWorkflowArgument(message: string): TypeError {
	return Object.assign(new TypeError(message), { code: "workflow_invalid_arguments" });
}

const WorkflowPromptSchema = Type.String({ pattern: String.raw`\S` });

const WorkflowAgentOptionsSchema = Type.Object({
	presetId: Type.String({ minLength: 1, pattern: String.raw`^\S(?:[\s\S]*\S)?$` }),
	label: Type.Optional(Type.String({ minLength: 1, pattern: String.raw`\S` })),
}, { additionalProperties: false });

const WorkflowRuntimeErrorSchema = Type.Object({
	name: Type.Optional(Type.String()),
	code: Type.Optional(Type.String()),
	message: Type.Optional(Type.String()),
});

const AbortReasonSchema = Type.Object({ message: Type.String() });

interface WorkflowRuntimeError { name?: string; code?: string }

function validatedOptions(prompt: string, value: WorkflowAgentOptions): WorkflowAgentOptions {
	if (!Value.Check(WorkflowPromptSchema, prompt)) {throw invalidWorkflowArgument("ctx.agent needs a non-empty prompt.");}

	if (!Value.Check(WorkflowAgentOptionsSchema, value)) {throw invalidWorkflowArgument("ctx.agent needs { presetId, label? } options.");}

	return value.label === undefined ? { presetId: value.presetId } : { presetId: value.presetId, label: value.label };
}

function isHardRuntimeFailure(error: WorkflowRuntimeError, signal: AbortSignal): boolean {
	if (signal.aborted) {return true;}

	if (["SessionFailed", "ReadAfterWrite", "ReadOnlySession", "AbortError", "ResponseError", "ConnectionError"].includes(error.name ?? "")) {return true;}

	return ["workflow_limit_reached", "workflow_invalid_arguments", "workflow_agent_spawn_failure", "managed_agent_runtime_failure"].includes(error.code ?? "");
}

function privateSpawnFailure(detail: string | undefined): Error {
	const message = detail === undefined
		? "Private workflow subagent spawn failed before request acceptance."
		: `Private workflow subagent spawn failed before request acceptance: ${detail}`;

	return Object.assign(new Error(message), { code: "workflow_agent_spawn_failure" });
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {return Promise.reject(abortError(signal));}

	return new Promise<T>((resolve, reject) => {
		const cleanup = (): void => signal.removeEventListener("abort", onAbort);
		const onAbort = (): void => { cleanup(); reject(abortError(signal)); };

		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => { cleanup(); resolve(value); },
			// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Forward the untrusted promise rejection unchanged.
			(error: unknown) => { cleanup(); reject(error); },
		);
	});
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Workflow arguments and results are untrusted boundary values validated by isJsonValue.
function validateJsonInput(value: unknown, label: string): JsonValue {
	if (!isJsonValue(value)) {throw new TypeError(`${label} must be a JSON-compatible value.`);}

	return copyJson(value);
}

/**
 * Run one named project workflow after verifying that its project folder is trusted.
 *
 * Workflow inputs and returned values must be JSON-compatible. The execution context exposes cancellation-aware private-agent
 * and parallel-call helpers; outstanding private agents are cancelled when the workflow ends or fails.
 *
 * @param options Project location, workflow name and arguments, agent runtime host, and optional abort signal.
 * @returns The workflow name and its JSON result, or `undefined` when the workflow returns no value.
 * @throws {Error} If the workflow name is missing, folder trust fails, the workflow is unknown, or execution fails/cancels.
 */
export async function runProjectWorkflow(
	options: {
		cwd: string;
		agentDirectory: string;
		host: ProjectWorkflowHost;
		workflowName: string;
		args?: unknown;
		signal?: AbortSignal;
	},
): Promise<WorkflowRunOutcome> {
	const { cwd, agentDirectory, host, workflowName } = options;

	if (workflowName.trim() === "") {throw new Error("A workflow name is required.");}

	const signal = options.signal ?? new AbortController().signal;

	if (signal.aborted) {throw abortError(signal);}

	const args = validateJsonInput(options.args === undefined ? {} : options.args, "Workflow arguments");
	const workflows = await loadTrustedProjectWorkflowDefinitions(cwd, agentDirectory);

	if (signal.aborted) {throw abortError(signal);}

	const definition = workflows.find((candidate) => candidate.name === workflowName);

	if (definition === undefined) {
		throw new Error(`No trusted project workflow named "${workflowName}" was found. Run /agents workflows list to inspect available workflows.`);
	}

	const outcomes = new Map<string, Promise<string | null>>();
	const outstanding = new Set<PrivateAgentRequest>();
	const pendingSpawns = new Set<Promise<PrivateAgentRequest>>();
	const cancellations = new Map<PrivateAgentRequest, Promise<void>>();

	const cancelRequest = (request: PrivateAgentRequest): Promise<void> => {
		const existing = cancellations.get(request);

		if (existing !== undefined) {return existing;}

		const pending = Promise.resolve().then(() => host.agentRuntime.cancelPrivate(request)).finally(() => {
			if (cancellations.get(request) === pending) {cancellations.delete(request);}
		});

		cancellations.set(request, pending);
		void pending.then(() => undefined, () => undefined);

		return pending;
	};

	const cancelOutstanding = async (): Promise<void> => {
		const accepted = [...outstanding].map(async (request) => {
			try {await cancelRequest(request);}
			finally {outstanding.delete(request);}
		});

		const spawning = [...pendingSpawns].map(async (spawn) => {
			let request: PrivateAgentRequest;

			try {request = await spawn;}
			catch {return;}

			outstanding.add(request);

			try {await cancelRequest(request);}
			finally {outstanding.delete(request);}
		});

		const results = await Promise.allSettled([...accepted, ...spawning]);
		const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");

		if (failed !== undefined) {throw failed.reason;}
	};

	const executeAgent = async (prompt: string, agentOptions: WorkflowAgentOptions): Promise<string | null> => {
		if (signal.aborted) {throw abortError(signal);}

		const spawn = Promise.resolve().then(() => host.agentRuntime.spawnPrivate(prompt, agentOptions));
		pendingSpawns.add(spawn);
		let request: PrivateAgentRequest | undefined;

		try {
			try {request = await spawn;}
			finally {pendingSpawns.delete(spawn);}

			outstanding.add(request);

			if (signal.aborted) {throw abortError(signal);}

			const report = await withAbort(host.agentRuntime.waitForReport(request), signal);

			if (signal.aborted) {throw abortError(signal);}

			outstanding.delete(request);

			return report === undefined ? null : report.text;
		} catch (error) {
			if (signal.aborted || (Value.Check(WorkflowRuntimeErrorSchema, error) && isHardRuntimeFailure(error, signal))) {throw error;}

			if (request === undefined) {
				const details = Value.Check(WorkflowRuntimeErrorSchema, error) ? error.message : undefined;

				throw privateSpawnFailure(details);
			}

			if (request !== undefined) {
				await cancelRequest(request);
				outstanding.delete(request);
			}

			return null;
		}
	};

	const agent = (prompt: string, rawOptions: WorkflowAgentOptions): Promise<string | null> => {
		const agentOptions = validatedOptions(prompt, rawOptions);
		const key = JSON.stringify([prompt, agentOptions.presetId, agentOptions.label ?? null]);
		const existing = outcomes.get(key);

		if (existing !== undefined) {return existing;}

		const outcome = executeAgent(prompt, agentOptions);
		outcomes.set(key, outcome);
		void outcome.catch(() => {
			if (outcomes.get(key) === outcome) {outcomes.delete(key);}
		});

		return outcome;
	};

	const parallel = async <T>(calls: ReadonlyArray<() => T | Promise<T>>): Promise<Array<T | null>> => {
		const outcomes = await withAbort(Promise.all(calls.map(async (call): Promise<{ value: T | null; error?: unknown }> => {
			try {
				return { value: await call() };
			} catch (error) {
				if (signal.aborted || (Value.Check(WorkflowRuntimeErrorSchema, error) && isHardRuntimeFailure(error, signal))) {return { value: null, error };}

				return { value: null };
			}
		})), signal);

		const hardFailure = outcomes.find((outcome) => outcome.error !== undefined);

		if (hardFailure !== undefined) {throw hardFailure.error;}

		if (signal.aborted) {throw abortError(signal);}

		return outcomes.map(({ value }) => value);
	};

	const context: WorkflowContext = { signal, agent, parallel };

	try {
		const returned: unknown = await withAbort(Promise.resolve(definition.run(args, context)), signal);

		if (returned === undefined) {return { workflowName, result: undefined };}

		return { workflowName, result: validateJsonInput(returned, `Result from workflow "${workflowName}"`) };
	} finally {
		await cancelOutstanding();
	}
}

export interface ParsedWorkflowRun {
	workflowName: string;
	args: JsonValue;
}

/**
 * Parse the name and optional JSON arguments following `/agents workflows run`.
 *
 * Workflow names may be unquoted single tokens or single-/double-quoted strings. Omitting JSON arguments defaults them to `{}`.
 *
 * @param source Text following the `run` subcommand.
 * @returns The parsed workflow name and JSON-compatible arguments.
 * @throws {Error} If the name is missing, quoting is malformed, or the arguments are invalid JSON.
 */
export function parseWorkflowRunArguments(source: string): ParsedWorkflowRun {
	const input = source.trimStart();

	if (input === "") {throw new Error("Usage: /agents workflows run <name> [JSON arguments]");}

	let index = 0;
	let name = "";
	const quote = input[0] === "'" || input[0] === '"' ? input[0] : undefined;

	if (quote !== undefined) {
		index = 1;
		let closed = false;

		while (index < input.length) {
			const character = input[index];

			if (character === "\\" && index + 1 < input.length) {
				name += input[index + 1];
				index += 2;
				continue;
			}

			if (character === quote) {
				index += 1;
				closed = true;
				break;
			}

			name += character;
			index += 1;
		}

		if (!closed) {throw new Error("Unclosed quote in workflow name.");}

		if (index < input.length && !/\s/.test(input[index])) {throw new Error("Separate the workflow name from its JSON arguments with whitespace.");}
	} else {
		while (index < input.length && !/\s/.test(input[index])) {
			name += input[index];
			index += 1;
		}
	}

	if (name.trim() === "") {throw new Error("A workflow name is required.");}

	const json = input.slice(index).trim();

	if (json === "") {return { workflowName: name, args: {} };}

	let parsed: unknown;

	try { parsed = JSON.parse(json); }
	catch (error) { throw new Error(`Workflow arguments must be valid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }

	return { workflowName: name, args: validateJsonInput(parsed, "Workflow arguments") };
}

/**
 * Format a completed workflow outcome for display in a command or tool response.
 *
 * @param outcome Workflow name and optional JSON result.
 * @returns A completion message, including serialized JSON when a result is present.
 */
export function formatWorkflowResult(outcome: WorkflowRunOutcome): string {
	if (outcome.result === undefined) {return `Workflow "${outcome.workflowName}" completed without a result.`;}

	return `Workflow "${outcome.workflowName}" completed:\n${JSON.stringify(outcome.result)}`;
}

/**
 * Parse and execute `/agents workflows run`, returning its formatted completion message.
 *
 * @param rawArguments Workflow name followed by optional JSON arguments.
 * @param context Current project directory and optional cancellation signal.
 * @param agentDirectory User agent directory containing workflow trust state.
 * @param host Private-agent runtime used by the workflow execution context.
 * @returns A user-facing message describing the completed workflow result.
 * @throws {Error} If parsing, folder trust, lookup, or workflow execution fails.
 */
export async function runWorkflowCommand(
	rawArguments: string,
	context: { cwd: string; signal?: AbortSignal },
	agentDirectory: string,
	host: ProjectWorkflowHost,
): Promise<string> {
	const { workflowName, args } = parseWorkflowRunArguments(rawArguments);

	const outcome = await runProjectWorkflow({
		cwd: context.cwd,
		agentDirectory,
		host,
		workflowName,
		args,
		signal: context.signal,
	});

	return formatWorkflowResult(outcome);
}

type ProjectWorkflowToolArguments = {
	action: string;
	name?: string;
	presetId?: string;
	message?: string;
	args?: unknown;
};

type ProjectWorkflowToolContext = { cwd: string };

type ProjectWorkflowToolResult = {
	content?: Array<{ type: "text"; text: string }>;
	details?: unknown;
	isError?: boolean;
};

const ProjectWorkflowToolParameters = Type.Object({
	action: Type.Literal("run"),
	name: Type.String({ description: "The exact name of a workflow in the trusted project folder to run." }),
	args: Type.Optional(Type.Any({ description: "JSON-compatible workflow arguments; defaults to an empty object." })),
});

interface ProjectWorkflowToolRegistrar<TContext extends ProjectWorkflowToolContext> {
	registerTool(tool: {
		name: string;
		label: string;
		promptSnippet: string;
		description: string;
		parameters: typeof ProjectWorkflowToolParameters;
		annotations: { readOnlyHint: false; destructiveHint: false; idempotentHint: false; openWorldHint: false };
		execute(
			toolCallId: string,
			args: ProjectWorkflowToolArguments,
			signal: AbortSignal | undefined,
			onUpdate: AgentToolUpdateCallback | undefined,
			context: TContext,
		): Promise<ProjectWorkflowToolResult>;
	}): void;
}

export type ProjectWorkflowToolRunner<TContext extends ProjectWorkflowToolContext> = (
	workflowName: string,
	args: JsonValue,
	signal: AbortSignal | undefined,
	context: TContext,
) => Promise<WorkflowRunOutcome>;

/**
 * Register the `agent_workflow` tool for running a trusted project-local workflow to completion.
 *
 * The tool validates its arguments, delegates execution to `runner`, and converts failures into tool error results rather than
 * throwing them through the Pi tool boundary.
 *
 * @param pi Tool registrar supplied by the Pi extension host.
 * @param runner Callback that executes the selected workflow in the current project context.
 */
export function registerProjectWorkflowTool<TContext extends ProjectWorkflowToolContext>(
	pi: ProjectWorkflowToolRegistrar<TContext>,
	runner: ProjectWorkflowToolRunner<TContext>,
): void {
	pi.registerTool({
		name: "agent_workflow",
		label: "Agent Workflow",
		promptSnippet: "Run a project-local workflow from a trusted folder synchronously and return its completed JSON result.",
		description: "Run one project-local JavaScript/TypeScript workflow from a trusted folder and wait for its completed result. Use action=run with the workflow name and optional JSON arguments. Workflow modules are trusted executable project code; trust the folder with /agents workflows approve first.",
		parameters: ProjectWorkflowToolParameters,
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		execute: async (_toolCallId, rawArguments, signal, _onUpdate, context) => {
			try {
				const args = Value.Parse(ProjectWorkflowToolParameters, rawArguments);
				const workflowArguments = args.args === undefined ? {} : validateJsonInput(args.args, "Workflow arguments");
				const result = await runner(args.name, workflowArguments, signal, context);

				return {
					content: [{ type: "text" as const, text: formatWorkflowResult(result) }],
					details: result.result === undefined
						? { workflowName: result.workflowName, completed: true, hasResult: false }
						: { workflowName: result.workflowName, completed: true, hasResult: true, result: result.result },
				};
			} catch (error) {
				return {
					content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
					details: {},
					isError: true,
				};
			}
		},
	});
}
