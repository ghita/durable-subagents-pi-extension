import { copyJson, isJsonValue } from "@earendil-works/chord/json";
import type { JsonValue } from "@earendil-works/chord/json";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { findTrustedProjectWorkflowDefinition, getProjectWorkflowTrustState, loadWorkflowDefinitionsFromDirectory, runWorkflowDefinition } from "@ghita-m/agent-workflows";
import type { WorkflowBackend, WorkflowRunEvent, WorkflowRunObserver, WorkflowRunOutcome } from "@ghita-m/agent-workflows";
import type { AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";

export interface ProjectWorkflowHost {
	backend: WorkflowBackend;
}

export { type WorkflowRunOutcome };

function hasMessage(value: unknown): value is { message: string } {
	return value !== null && typeof value === "object" && "message" in value && typeof value.message === "string";
}

function workflowAbortError(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;
	const message = hasMessage(reason) ? reason.message : "The workflow run was cancelled.";

	return new DOMException(message, "AbortError");
}

/** Resolve approved project workflows before user-global packaged definitions. */
export async function runAvailableWorkflow(options: {
	cwd: string;
	agentDirectory: string;
	globalWorkflowDirectory: string;
	host: ProjectWorkflowHost;
	workflowName: string;
	args?: unknown;
	signal?: AbortSignal;
	observer?: WorkflowRunObserver;
}): Promise<WorkflowRunOutcome> {
	const signal = options.signal ?? new AbortController().signal;

	if (signal.aborted) {throw workflowAbortError(signal);}

	const projectDirectory = resolve(options.cwd);
	const trust = await getProjectWorkflowTrustState(options.agentDirectory, projectDirectory);

	const localDefinition = trust === "trusted"
		? await findTrustedProjectWorkflowDefinition(projectDirectory, options.agentDirectory, options.workflowName)
		: undefined;

	const global = localDefinition === undefined
		? await loadWorkflowDefinitionsFromDirectory(options.globalWorkflowDirectory)
		: [];

	const definition = localDefinition ?? global.find((candidate) => candidate.name === options.workflowName);

	if (definition === undefined) {
		throw new Error(`No available workflow named "${options.workflowName}" was found. List /agents workflows to inspect available workflows.`);
	}

	return runWorkflowDefinition({
		backend: options.host.backend,
		definition,
		args: options.args,
		signal,
		observer: options.observer,
	});
}

export interface ParsedWorkflowRun {
	workflowName: string;
	args: JsonValue;
}

/** Resolve the installed extension's workflow authoring guide file. */
export function getWorkflowGuidePath(): string {
	return fileURLToPath(new URL("../../docs/workflows.md", import.meta.url));
}

/** Return concise instructions and the guide path for workflow-tool callers. */
export function getWorkflowHelp(): string {
	return `Project workflow authoring guide: ${getWorkflowGuidePath()}\nRead this file for workflow scripts, run arguments/results, context APIs, trust, and invocation.`;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Validate tool and command arguments before passing them to a workflow.
function validatedJson(value: unknown, label: string): JsonValue {
	if (!isJsonValue(value)) {throw new TypeError(`${label} must be a JSON-compatible value.`);}

	return copyJson(value);
}

/** Parse the workflow name and optional JSON arguments following `/agents workflows run`. */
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

			if (character === "\\" && index + 1 < input.length) {name += input[index + 1]; index += 2; continue;}

			if (character === quote) {index += 1; closed = true; break;}

			name += character;
			index += 1;
		}

		if (!closed) {throw new Error("Unclosed quote in workflow name.");}

		if (index < input.length && !/\s/.test(input[index])) {throw new Error("Separate the workflow name from its JSON arguments with whitespace.");}
	} else {
		while (index < input.length && !/\s/.test(input[index])) {name += input[index]; index += 1;}
	}

	if (name.trim() === "") {throw new Error("A workflow name is required.");}

	const json = input.slice(index).trim();

	if (json === "") {return { workflowName: name, args: {} };}

	let parsed: unknown;

	try {parsed = JSON.parse(json);}
	catch (error) {throw new Error(`Workflow arguments must be valid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });}

	return { workflowName: name, args: validatedJson(parsed, "Workflow arguments") };
}

/** Format a completed workflow result for a command or tool response. */
export function formatWorkflowResult(outcome: WorkflowRunOutcome): string {
	if (outcome.result === undefined) {return `Workflow "${outcome.workflowName}" completed without a result.`;}

	return `Workflow "${outcome.workflowName}" completed:\n${JSON.stringify(outcome.result)}`;
}

/** Parse and run `/agents workflows run`, returning the formatted result. */
export async function runWorkflowCommand(
	rawArguments: string,
	context: { cwd: string; signal?: AbortSignal; observer?: WorkflowRunObserver },
	agentDirectory: string,
	host: ProjectWorkflowHost,
): Promise<string> {
	const { workflowName, args } = parseWorkflowRunArguments(rawArguments);

	const outcome = await runAvailableWorkflow({
		cwd: context.cwd,
		agentDirectory,
		globalWorkflowDirectory: join(agentDirectory, "workflows"),
		host,
		workflowName,
		args,
		signal: context.signal,
		observer: context.observer,
	});

	return formatWorkflowResult(outcome);
}

type ProjectWorkflowToolArguments = { action: "run"; name: string; args?: unknown } | { action: "help" };

type ProjectWorkflowToolContext = { cwd: string };

type ProjectWorkflowToolResult = { content?: Array<{ type: "text"; text: string }>; details?: unknown; isError?: boolean };

const ProjectWorkflowToolParameters = Type.Union([
	Type.Object({
		action: Type.Literal("run"),
		name: Type.String({ description: "The exact name of an approved project-local or user-global workflow to run." }),
		args: Type.Optional(Type.Any({ description: "JSON-compatible workflow arguments passed as the workflow input; defaults to an empty object." })),
	}),
	Type.Object({
		action: Type.Literal("help"),
	}),
]);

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
	observer?: WorkflowRunObserver,
) => Promise<WorkflowRunOutcome>;

function formatWorkflowEventUpdate(event: WorkflowRunEvent, agentLabels: Map<string, string>): string {
	let message: string;

	if (event.type === "run.started") {message = `Workflow ${event.workflowName} started`;}
	else if (event.type === "phase") {message = `Workflow phase: ${event.title}`;}
	else if (event.type === "log") {message = `Workflow note: ${event.message}`;}
	else if (event.type === "agent.status") {
		const label = event.label ?? event.presetId ?? "Workflow agent";
		agentLabels.set(event.agentId, label);
		message = `${label}: ${event.status}`;
	} else if (event.type === "agent.activity") {message = `${agentLabels.get(event.agentId) ?? "Workflow agent"}: ${event.message}`;}
	else {message = `Workflow ${event.status}`;}

	const safeMessage = Array.from(message, (character) => {
		const code = character.codePointAt(0) ?? 0;

		return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? " " : character;
	}).join("").replaceAll(/\s+/g, " ").trim();

	return safeMessage.slice(0, 300);
}

/** Register the Pi adapter's blocking `agent_workflow` tool. */
export function registerProjectWorkflowTool<TContext extends ProjectWorkflowToolContext>(
	pi: ProjectWorkflowToolRegistrar<TContext>,
	runner: ProjectWorkflowToolRunner<TContext>,
): void {
	pi.registerTool({
		name: "agent_workflow",
		label: "Agent Workflow",
		promptSnippet: "Run an approved project-local or user-global workflow, or use action=help to find the workflow authoring guide.",
		description: "Run one approved project-local or user-global JavaScript/TypeScript workflow, or use action=help to get the extension's workflow authoring guide path. For action=run, provide the exact workflow name and optional JSON arguments. Project-local modules require /agents workflows approve; installed user-global workflows do not require project approval.",
		parameters: ProjectWorkflowToolParameters,
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		execute: async (_toolCallId, rawArguments, signal, onUpdate, context) => {
			try {
				const args = Value.Parse(ProjectWorkflowToolParameters, rawArguments);

				if (args.action === "help") {
					return {
						content: [{ type: "text" as const, text: getWorkflowHelp() }],
						details: { helpPath: getWorkflowGuidePath() },
					};
				}

				const workflowArguments = args.args === undefined ? {} : validatedJson(args.args, "Workflow arguments");
				let progressReportingFailed = false;
				const agentLabels = new Map<string, string>();

				const observer: WorkflowRunObserver = (event) => {
					if (onUpdate === undefined || progressReportingFailed) {return;}

					try {
						onUpdate({
							content: [{ type: "text", text: formatWorkflowEventUpdate(event, agentLabels) }],
							details: { workflowName: args.name, completed: false, hasResult: false },
						});
					} catch {
						// Event projection is best-effort; do not fail the workflow if the UI update fails.
						progressReportingFailed = true;
					}
				};

				const result = await runner(args.name, workflowArguments, signal, context, observer);

				return {
					content: [{ type: "text" as const, text: formatWorkflowResult(result) }],
					details: result.result === undefined
						? { workflowName: result.workflowName, completed: true, hasResult: false }
						: { workflowName: result.workflowName, completed: true, hasResult: true, result: result.result },
				};
			} catch (error) {
				return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], details: {}, isError: true };
			}
		},
	});
}
